// Saves things of a world as an asset of a library: its asset.yaml says what it is made of (object), and the models of
// that are copied into its folder (parts/), so that it needs nothing else that is installed. Zero vscode dependencies.

import * as fs from "node:fs";
import * as path from "node:path";
import { Document, isCollection, isMap, visit, type YAMLMap } from "yaml";
import { asOne } from "../editor/as_one";
import { sceneOf } from "../editor/editor_model";
import { nextUniqueName, SceneTree } from "../editor/scene_tree";
import { WorldError } from "../shared/errors";
import type { World, WorldObject, WrittenObject } from "../shared/types";
import type { ThingRef } from "../shared/webview_protocol";
import { handwritten } from "../world/io";
import { assetProblems } from "../world/made_of";
import { forYaml } from "../world/written";
import { ensureLibraryYaml, NAMES_OTHER_FILES, writeModelAsset } from "./installer";
import { assetsByRef, infosOf, libraryName, listLibraries, loadAsset, sanitizeId } from "./store";
import type { AssetManifest, InstalledAsset } from "./types";

/** What asset.yaml says of an asset for those who look for one, whatever it is made of. */
type About = Partial<
  Pick<AssetManifest, "name" | "category" | "tags" | "front" | "placement" | "clearance" | "surface_height" | "layer">
>;

export interface SaveAs {
  /** The folder of the library, which need not be there yet. */
  library: string;
  id: string;
  /** In the place of the asset of this id. */
  replace?: boolean;
  /** Where it says nothing: what the asset says that the one thing was, if it was one. */
  about?: About;
}

export interface SavedAsset {
  ref: string;
  dir: string;
  /** What went with the things and can be no part of an asset: robots and views. */
  left: ThingRef[];
}

const PARTS = "parts"; // the folder of an asset with those that it is made of
const HEAD = ` fw_sim asset (fw_asset: 2, spec/asset.schema.json), saved from a world. It is made of what object says, as
 world.yaml writes an object; its models are the assets in ${PARTS}/.`;

/** Its folder in a library. */
export const assetFolder = (library: string, id: string): string => path.join(library, "assets", id);

const titled = (id: string): string => id.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

/** The models that an object is made of, each copied into the folder of the asset it is to be: the object with these. */
class Copies {
  private readonly names = new Map<string, string>(); // by the folder or the file each was

  constructor(
    private readonly folder: string,
    private readonly world: World,
    private readonly assets: Map<string, InstalledAsset>,
  ) {}

  /** An object with the copies in the place of what it is made of. */
  of(o: WorldObject): WorldObject {
    const { asset, file, ...rest } = o;
    if (o.group) {
      return { ...o, group: Object.fromEntries(Object.entries(o.group).map(([name, part]) => [name, this.of(part)])) };
    }
    if (asset !== undefined) return { asset: this.copied(this.installed(asset)), ...rest };
    if (file !== undefined) return { asset: this.imported(path.resolve(this.world.folder, file), file), ...rest };
    return o;
  }

  private installed(ref: string): InstalledAsset {
    const asset = this.assets.get(ref);
    if (!asset) throw new WorldError(`asset ${ref} is not installed: there is nothing to copy`);
    return asset;
  }

  private copied({ assetDir, manifest: { id } }: InstalledAsset): string {
    return this.once(assetDir, path.basename(id), (to) =>
      fs.cpSync(assetDir, to, { recursive: true, dereference: true }),
    );
  }

  private imported(file: string, said: string): string {
    const suffix = path.extname(file).toLowerCase();
    if (NAMES_OTHER_FILES.includes(suffix)) {
      throw new WorldError(`${said}: a ${suffix} file can be made of others: import it as an asset first`);
    }
    const name = path.basename(file, path.extname(file));
    return this.once(file, name, (to) => writeModelAsset(file, to, { name: titled(sanitizeId(name)) }));
  }

  private once(from: string, base: string, copy: (to: string) => void): string {
    let name = this.names.get(from);
    if (!name) {
      name = nextUniqueName(base, Object.fromEntries([...this.names.values()].map((it) => [it, true])));
      this.names.set(from, name);
      copy(path.join(this.folder, PARTS, name));
    }
    return `./${PARTS}/${name}`;
  }
}

/** What a hand would leave out: that a part is in the middle of what it is in. */
function brief({ position, group, ...o }: WrittenObject): WrittenObject {
  const parts = Object.entries(group ?? {}).map(([name, part]) => [name, brief(part)]);
  return {
    ...o,
    ...(position?.length === 3 && !position.some(Boolean) ? {} : { position }),
    ...(group ? { group: Object.fromEntries(parts) } : {}),
  };
}

/** asset.yaml as it is written by hand: a group over several lines, each of its parts that is none on one. */
function textOf(manifest: object): string {
  const doc = new Document(manifest);
  doc.commentBefore = HEAD;
  const isGroup = (key: unknown, map: YAMLMap): boolean =>
    ["object", "group"].includes(String(key)) || map.items.some((pair) => String(pair.key) === "group");
  visit(doc, {
    Pair: (_, { key, value }) => {
      if (isCollection(value)) value.flow = !(isMap(value) && isGroup(key, value));
    },
  });
  return handwritten(doc);
}

/** What the asset says of itself that the one thing is, if it is one. */
function aboutOf(things: ThingRef[], world: World, assets: Map<string, InstalledAsset>): About {
  const [{ kind, name }, ...others] = things;
  const ref = kind === "object" && !others.length ? world.objects[name].asset : undefined;
  const { category, tags, front, placement, clearance, surface_height, layer, bbox } =
    assets.get(ref ?? "")?.manifest ?? {};
  // Preserving placement: ground requires its surface_height & layer so tall children don't sink the assembly.
  const effectiveSurface = placement === "ground" && surface_height === undefined ? bbox?.[2] : surface_height;
  return { category, tags, front, placement, clearance, surface_height: effectiveSurface, layer };
}

/** Things of a world, with all that stands in their frames, as one asset of a library. The world stays as it is. */
export function saveAsset(world: World, refs: ThingRef[], to: SaveAs, assetsRoot: string): SavedAsset {
  const id = sanitizeId(to.id);
  const library = libraryName(to.library);
  const ref = `${library}/${id}`;
  const dir = assetFolder(to.library, id);
  if (fs.existsSync(dir) && !to.replace) throw new WorldError(`there is an asset ${ref} already`);

  const assets = assetsByRef(listLibraries(world.folder, assetsRoot));
  const infos = infosOf(assets);
  const tree = new SceneTree(sceneOf(world), infos);
  const { object, left } = asOne(tree, refs, infos);
  const about = { ...aboutOf(tree.outermost(refs), world, assets), ...to.about };
  const {
    name = titled(id),
    category = "general",
    tags = [],
    front = "-Y",
    placement = "floor",
    clearance,
    surface_height,
    layer,
  } = about;

  const beside = path.join(path.dirname(dir), `.${id}.${process.pid}`); // in a library it is no asset
  fs.rmSync(beside, { recursive: true, force: true });
  const made = fs.mkdirSync(beside, { recursive: true }) ?? beside; // the library too, where it is new
  try {
    const { position: _position, ...is } = brief(forYaml(new Copies(beside, world, assets).of(object)));
    const manifest = {
      fw_asset: 2,
      name,
      category,
      tags,
      front,
      placement,
      ...(surface_height !== undefined ? { surface_height } : {}),
      ...(layer !== undefined ? { layer } : {}),
      clearance,
      object: is,
    };
    fs.writeFileSync(path.join(beside, "asset.yaml"), textOf(manifest));
    checkSaved(ref, beside);
    putInPlace(beside, dir);
  } catch (e) {
    fs.rmSync(made, { recursive: true, force: true });
    throw e;
  }
  ensureLibraryYaml(to.library, library, { description: "Assets saved from worlds" });
  return { ref, dir, left };
}

/** Whether what was written is an asset, read as any other. */
function checkSaved(ref: string, folder: string): void {
  const [library, id] = ref.split("/");
  const asset = loadAsset(library, "global", id, folder);
  if (!asset) throw new WorldError(`${ref} could not be read again`);
  const infos = infosOf(new Map([asset, ...asset.parts].map((it) => [it.ref, it])));
  const it: WorldObject = { asset: ref, position: [0, 0, 0] };
  const [wrong] = assetProblems({ file: "asset.yaml", objects: { [id]: it }, layout: {} }, infos);
  if (wrong) throw new WorldError(wrong.message);
}

/** A folder in the place of another, which is there until this one is. */
function putInPlace(from: string, to: string): void {
  const old = `${from}.old`;
  const was = fs.existsSync(to);
  if (was) fs.renameSync(to, old);
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (was) fs.renameSync(old, to);
    throw e;
  }
  fs.rmSync(old, { recursive: true, force: true });
}
