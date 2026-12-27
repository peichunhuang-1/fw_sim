// Dual-scope Asset Library discovery and resolution (Project scope overrides Global scope).
// Zero vscode dependencies.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";
import { ASSET_MODEL_SUFFIXES } from "../shared/constants";
import { WorldError } from "../shared/errors";
import { count, roundNum } from "../shared/format";
import {
  type AssetInfo,
  type AssetScope,
  type CollisionMode,
  type Vec3,
  type World,
  type WorldLibraryDecl,
  type WorldObject,
  type WrittenObject,
} from "../shared/types";
import { isFiniteNumber, isPlainObject } from "../shared/validation";
import { reachOf } from "../world/layout_expand";
import { atSpots, itemOf } from "../world/made_of";
import { checkObject } from "../world/object_schema";
import { forYaml } from "../world/written";
import {
  ASSET_MODEL_KEYS,
  ASSET_PLACEMENTS,
  type AssetFront,
  type AssetManifest,
  type AssetModelKey,
  type AssetPlacement,
  type InstalledAsset,
  type InstalledLibrary,
  type LibraryManifest,
  type ResolvedAsset,
} from "./types";

export function defaultAssetsRoot(home = os.homedir()): string {
  return process.env.FW_SIM_ASSETS_ROOT || path.join(home, ".local", "share", "fw_sim", "libraries");
}

export function effectiveAssetsRoot(configuredRoot: string, home = os.homedir()): string {
  return configuredRoot.trim() ? configuredRoot : defaultAssetsRoot(home);
}

export function projectLibrariesDir(worldFolder: string): string {
  return path.join(worldFolder, "libraries");
}

export function scopeRootDir(scope: AssetScope, worldFolder: string | undefined, globalRoot: string): string {
  if (scope === "project") {
    if (!worldFolder) throw new Error("a world folder must be open to use project-scope libraries");
    return projectLibrariesDir(worldFolder);
  }
  return effectiveAssetsRoot(globalRoot);
}

const LIBRARY_FOLDER = /^[a-z0-9_-]+$/;
const VALID_COLLISIONS = new Set<unknown>([
  true,
  false,
  "none",
  "box",
  "convex_hull",
  "pieces",
  "coacd",
  "trimesh",
  "convex_decomposition",
]);
const MAX_PARSED_CACHE = 512;

/** A name of a file or a library as an id that references can have in them. */
export function sanitizeId(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/\.git$/i, "")
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "asset"
  );
}

type Doc = Record<string, unknown> | undefined;
interface YamlRead {
  exists: boolean;
  doc?: Record<string, unknown>;
  error?: string;
}

// The library.yaml and asset.yaml files as last read: the sidebar, the editor and the checks each list every library
// anew, and parsing takes most of that time
const parsed = new Map<string, { changed: number; size: number; result: YamlRead }>();

function readYamlFile(file: string): YamlRead {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return { exists: false };
  const last = parsed.get(file);
  if (last?.changed === stat.mtimeMs && last.size === stat.size) return last.result;
  let result: YamlRead;
  try {
    const read: unknown = parse(fs.readFileSync(file, "utf8"));
    result = isPlainObject(read)
      ? { exists: true, doc: read }
      : { exists: true, error: `${path.basename(file)} must be a YAML mapping` };
  } catch (e) {
    result = { exists: true, error: `${path.basename(file)}: ${e instanceof Error ? e.message : String(e)}` };
  }
  // One written a moment ago may be written again within the same tick of the file system's clock
  if (Date.now() - stat.mtimeMs > 1000) {
    if (parsed.size >= MAX_PARSED_CACHE) {
      const oldest = parsed.keys().next().value;
      if (oldest !== undefined) parsed.delete(oldest);
    }
    parsed.set(file, { changed: stat.mtimeMs, size: stat.size, result });
  }
  return result;
}

/** A YAML file's map, not to be changed; undefined: there is none, or it is no map. */
function readYamlSafe(file: string): Doc {
  return readYamlFile(file).doc;
}

function findFirstModel(dir: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (ASSET_MODEL_SUFFIXES.some((s) => lower.endsWith(s))) {
      return entry.name;
    }
  }
  return undefined;
}

/** asset.yaml's `model`: a file for every backend, or a map of backend to file. */
export function parseModels(raw: unknown): Partial<Record<AssetModelKey, string>> {
  if (typeof raw === "string" && raw) return { default: raw };
  if (!isPlainObject(raw)) return {};
  const out: Partial<Record<AssetModelKey, string>> = {};
  for (const k of ASSET_MODEL_KEYS) {
    const v = raw[k];
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}

/** The model file a backend loads: its own, else default, else the first listed. */
export function modelFor(models: Partial<Record<AssetModelKey, string>>, backend?: string): string | undefined {
  if (backend && backend in models) return models[backend as AssetModelKey];
  return models.default ?? Object.values(models)[0];
}

type Made = Pick<AssetManifest, "object" | "flaw">;
const madeOf = new WeakMap<object, { ref: string; made: Made }>(); // by asset.yaml as it was read last

/** What asset.yaml says an asset is made of (object), as a world writes an object: what it refers to as ./parts/door is in
 * its own folder. */
function readObject(raw: Record<string, unknown>, ref: string): Made {
  const last = madeOf.get(raw);
  if (last?.ref === ref) return last.made;
  /** The same with complete references; `where` names it. */
  const complete = (o: unknown, where: string): unknown => {
    if (!isPlainObject(o)) return o;
    if ("file" in o) throw new WorldError(`${where}.file: a model of an asset is an asset too: asset: ./parts/<name>`);
    const each = (of: unknown, at: string): unknown =>
      isPlainObject(of) ? Object.fromEntries(Object.entries(of).map(([k, v]) => [k, complete(v, `${at}.${k}`)])) : of;
    const { asset, group, parts } = o;
    let resolvedAsset: string | undefined;
    if (typeof asset === "string" && asset.startsWith(".")) {
      const joined = path.posix.join(ref, asset);
      const lib = ref.split("/")[0];
      if (!joined.startsWith(`${lib}/`) || joined === `${lib}/`) {
        throw new WorldError(
          `${where}.asset must be "<library>/<asset_id>" (relative path ${JSON.stringify(asset)} leaves ${lib})`,
        );
      }
      resolvedAsset = joined;
    }
    return {
      ...o,
      ...(resolvedAsset !== undefined ? { asset: resolvedAsset } : {}),
      ...(group === undefined ? {} : { group: each(group, `${where}.group`) }),
      ...(parts === undefined ? {} : { parts: each(parts, `${where}.parts`) }),
    };
  };
  const read = (): Made => {
    try {
      const { object } = raw;
      const placed = ["position", "yaw", "rotation", "on"].find((key) => isPlainObject(object) && key in object);
      if (placed) throw new WorldError(`object.${placed}: where all of it is, the world says`);
      const { position: _position, ...made } = forYaml(checkObject(complete(object, "object"), "object"));
      return { object: made };
    } catch (e) {
      if (!(e instanceof WorldError)) throw e;
      return { flaw: e.message };
    }
  };
  const made = read();
  madeOf.set(raw, { ref, made });
  return made;
}

/** The assets that an object is made of. */
function refsIn({ asset, group = {}, parts = {} }: Pick<WrittenObject, "asset" | "group" | "parts">): string[] {
  const own = [asset, ...Object.values(parts).map((patch) => patch?.asset)];
  return [...own.filter((ref) => typeof ref === "string"), ...Object.values(group).flatMap(refsIn)];
}

/** What the references to the assets of a library begin with, by its folder and the name in its library.yaml: that of the
 * folder; where no reference could begin with that, as with one that was made by hand, the other. */
const nameOf = (folder: string, said: string): string => (LIBRARY_FOLDER.test(folder) ? folder : said);

/** The same of a library that may not be there yet. */
export function libraryName(dir: string): string {
  const folder = path.basename(dir);
  const said = readYamlSafe(path.join(dir, "library.yaml"))?.name;
  return nameOf(folder, typeof said === "string" && said ? said : sanitizeId(folder));
}

/** The lowest and the highest corner of a box, written as one list; none: it is no such list. */
function cornersIn(box: unknown): [Vec3, Vec3][] {
  if (!Array.isArray(box) || box.length !== 6 || !box.every(isFiniteNumber)) return [];
  const [x0, y0, z0, x1, y1, z1] = box;
  return [
    [
      [x0, y0, z0],
      [x1, y1, z1],
    ],
  ];
}

/** The asset in a folder, with those in it that it is made of; undefined: it is none. */
export function loadAsset(
  libName: string,
  scope: AssetScope,
  assetId: string,
  assetDir: string,
  visited = new Set<string>(),
): InstalledAsset | undefined {
  const canonical = path.resolve(assetDir);
  if (visited.has(canonical)) return undefined;
  const nextVisited = new Set(visited);
  nextVisited.add(canonical);

  const yamlRead = readYamlFile(path.join(assetDir, "asset.yaml"));
  const raw = yamlRead.doc;
  const ref = `${libName}/${assetId}`;
  const flaws: string[] = [];
  if (yamlRead.error) flaws.push(yamlRead.error);
  const made: Made = raw && "object" in raw ? readObject(raw, ref) : {};
  if (made.flaw) flaws.push(made.flaw);
  const isModel = !made.object && !made.flaw;
  const declaredModels = isModel ? parseModels(raw?.model) : {};
  let models = { ...declaredModels };
  if (isModel && !Object.keys(models).length && !yamlRead.error) {
    const first = findFirstModel(assetDir);
    if (first) models = { default: first };
  }
  const missingModels: string[] = [];
  for (const [k, rel] of Object.entries(models)) {
    const resolved = path.resolve(assetDir, rel);
    const relFromDir = path.relative(canonical, resolved);
    const escapes = relFromDir === ".." || relFromDir.startsWith(`..${path.sep}`) || path.isAbsolute(relFromDir);
    if (escapes || !fs.existsSync(resolved)) {
      if (k in declaredModels) missingModels.push(`${k}: ${rel}`);
      delete models[k as AssetModelKey];
    }
  }
  if (missingModels.length) flaws.push(`missing model file(s): ${missingModels.join(", ")}`);
  const relModel = modelFor(models);
  if (isModel && !relModel && !yamlRead.exists) return undefined;
  const thumb = path.join(assetDir, "thumbnail.png");
  const views = path.join(assetDir, "views.png");
  const rawBbox = raw?.bbox;
  let bbox: Vec3 | undefined;
  if (rawBbox !== undefined) {
    if (Array.isArray(rawBbox) && rawBbox.length === 3 && rawBbox.every((v) => isFiniteNumber(v) && v > 0)) {
      bbox = [rawBbox[0], rawBbox[1], rawBbox[2]];
    } else {
      flaws.push(`invalid bbox ${JSON.stringify(rawBbox)}: expected [x, y, z] with positive finite numbers`);
    }
  }
  if (raw?.collision !== undefined && !VALID_COLLISIONS.has(raw.collision)) {
    flaws.push(`invalid collision mode ${JSON.stringify(raw.collision)}`);
  }
  const boxes = Array.isArray(raw?.collision_boxes) ? raw.collision_boxes.flatMap(cornersIn) : [];
  const front = (["-Y", "+X", "+Y", "-X"] as const).includes(raw?.front as AssetFront)
    ? (raw?.front as AssetFront)
    : "-Y";
  const placement = ASSET_PLACEMENTS.includes(raw?.placement as AssetPlacement)
    ? (raw?.placement as AssetPlacement)
    : "floor";
  const clearance = isPlainObject(raw?.clearance)
    ? Object.fromEntries(
        Object.entries(raw.clearance).filter(
          ([k, v]) => ["front", "back", "left", "right"].includes(k) && isFiniteNumber(v),
        ),
      )
    : undefined;
  const flaw = flaws.length ? flaws.join("; ") : undefined;
  const manifest: AssetManifest = {
    id: assetId,
    version: raw?.fw_asset === 2 || made.object ? 2 : 1,
    name: typeof raw?.name === "string" && raw.name ? raw.name : assetId,
    category: typeof raw?.category === "string" && raw.category ? raw.category : "general",
    tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    ...(relModel ? { model: relModel } : {}),
    models,
    ...(made.object ? { object: made.object } : {}),
    ...(flaw ? { flaw } : {}),
    ...(bbox ? { bbox } : {}),
    up_axis: raw?.up_axis === "Y" ? "Y" : "Z",
    front,
    placement,
    ...(isFiniteNumber(raw?.surface_height) && raw.surface_height >= 0 ? { surface_height: raw.surface_height } : {}),
    ...(clearance ? { clearance } : {}),
    ...(isFiniteNumber(raw?.layer) ? { layer: raw.layer } : {}),
    static: typeof raw?.static === "boolean" ? raw.static : true,
    ...(isFiniteNumber(raw?.mass) && raw.mass > 0 ? { mass: raw.mass } : {}),
    ...(raw?.collision !== undefined && VALID_COLLISIONS.has(raw.collision)
      ? { collision: raw.collision as CollisionMode }
      : {}),
    ...(boxes.length ? { collision_boxes: boxes } : {}),
    ...(typeof raw?.license === "string" ? { license: raw.license } : {}),
    ...(isPlainObject(raw?.source)
      ? { source: raw.source }
      : typeof raw?.source === "string"
        ? { source: { text: raw.source } }
        : {}),
    ...(fs.existsSync(thumb) ? { thumbnail: thumb } : {}),
    ...(fs.existsSync(views) ? { views } : {}),
  };
  const parts = [...new Set(refsIn(made.object ?? {}))].flatMap((it) => {
    const inside = it.startsWith(`${ref}/`) ? it.slice(ref.length + 1) : undefined;
    return inside
      ? (loadAsset(libName, scope, `${assetId}/${inside}`, path.join(assetDir, inside), nextVisited) ?? [])
      : [];
  });
  return {
    ref,
    library: libName,
    scope,
    assetDir,
    ...(relModel ? { modelPath: path.resolve(assetDir, relModel) } : {}),
    manifest,
    parts,
  };
}

function scanScope(rootDir: string, scope: AssetScope): InstalledLibrary[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: InstalledLibrary[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const libDir = path.join(rootDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(libDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const isSymlink = entry.isSymbolicLink();
    const isGit = fs.existsSync(path.join(libDir, ".git"));
    const raw = readYamlSafe(path.join(libDir, "library.yaml"));
    const yamlName = typeof raw?.name === "string" && raw.name ? raw.name : entry.name;
    const libName = nameOf(entry.name, yamlName);
    const alias = libName === entry.name ? yamlName : entry.name;
    const manifest: LibraryManifest = {
      fw_asset_lib: typeof raw?.fw_asset_lib === "number" ? raw.fw_asset_lib : 1,
      name: yamlName,
      ...(typeof raw?.version === "string" ? { version: raw.version } : {}),
      ...(typeof raw?.description === "string" ? { description: raw.description } : {}),
      ...(typeof raw?.author === "string" ? { author: raw.author } : {}),
      ...(typeof raw?.license === "string" ? { license: raw.license } : {}),
      tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    };
    const assets: InstalledAsset[] = [];
    const assetsRoot = path.join(libDir, "assets");
    if (fs.existsSync(assetsRoot) && fs.statSync(assetsRoot).isDirectory()) {
      for (const aEntry of fs
        .readdirSync(assetsRoot, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        if (aEntry.name.startsWith(".")) continue;
        const aDir = path.join(assetsRoot, aEntry.name);
        if (!fs.existsSync(aDir) || !fs.statSync(aDir).isDirectory()) continue;
        const loaded = loadAsset(libName, scope, aEntry.name, aDir);
        if (loaded) assets.push(loaded);
      }
    }
    out.push({
      name: libName,
      ...(alias !== libName ? { alias } : {}),
      scope,
      dir: libDir,
      isSymlink,
      isGit,
      manifest,
      assets,
    });
  }
  return out;
}

/** Lists all installed libraries across project scope (first) and global scope (second). */
export function listLibraries(worldFolder: string | undefined, globalRoot: string): InstalledLibrary[] {
  const project = worldFolder ? scanScope(projectLibrariesDir(worldFolder), "project") : [];
  const global = scanScope(effectiveAssetsRoot(globalRoot), "global");
  return [...project, ...global];
}

/** What an asset is, in a few words: its model's file, or what it is made of. */
export function whatIs({ manifest: { model, object, flaw } }: InstalledAsset): string {
  if (flaw) return "cannot be used";
  return model ?? (object?.group ? count(Object.keys(object.group).length, "part") : "a shape");
}

/** Every asset by each reference that resolves to it, as resolveAsset has it, and with it those that are in it. */
export function assetsByRef(libs: InstalledLibrary[]): Map<string, InstalledAsset> {
  const out = new Map<string, InstalledAsset>();
  const note = (name: string, a: InstalledAsset) => {
    const ref = `${name}/${a.manifest.id}`;
    if (out.has(ref)) return;
    out.set(ref, a);
    for (const part of a.parts) note(name, part);
  };
  for (const scope of ["project", "global"] as const) {
    const here = libs.filter((l) => l.scope === scope);
    for (const l of here) for (const a of l.assets) note(l.name, a);
    for (const { alias, assets } of here) if (alias) for (const a of assets) note(alias, a);
  }
  return out;
}

/** What of assets the places of things depend on. */
export function infosOf(assets: Map<string, InstalledAsset>): Map<string, AssetInfo> {
  const infos = new Map<string, AssetInfo>();
  for (const [ref, { manifest }] of assets) {
    const { bbox, placement, surface_height: surfaceHeight, collision, collision_boxes: collisionBoxes } = manifest;
    const { layer, object, flaw } = manifest;
    const more = {
      ...(collisionBoxes ? { collisionBoxes } : {}),
      ...(object ? { object } : {}),
      ...(flaw ? { flaw } : {}),
    };
    infos.set(ref, { bbox, placement, surfaceHeight, collision, layer, static: manifest.static, ...more });
  }
  for (const [asset, info] of infos) {
    const reach = info.object && !info.bbox ? reachOf({ asset, position: [0, 0, 0] }, infos) : undefined;
    if (reach) info.bbox = [reach.xs, reach.ys, reach.zs].map(([from, to]) => roundNum(to - from, 4)) as Vec3;
  }
  return infos;
}

/** The same of every installed asset (project scope wins over global). */
export const assetInfos = (worldFolder: string | undefined, assetsRoot: string): Map<string, AssetInfo> =>
  infosOf(assetsByRef(listLibraries(worldFolder, assetsRoot)));

/** An asset by its id, or one in the folder of another. */
function assetIn(assets: InstalledAsset[], id: string): InstalledAsset | undefined {
  const here = assets.find(({ manifest }) => id === manifest.id || id.startsWith(`${manifest.id}/`));
  return !here || here.manifest.id === id ? here : assetIn(here.parts, id);
}

/** Resolves `asset: "<library>/<asset_id>"` checking project scope first, then global scope; modelPath is the model
 * `backend` loads (asset.yaml's model for it, else its default). Pass `cachedLibs` to avoid re-scanning disk per asset. */
export function resolveAsset(
  ref: string,
  worldFolder: string | undefined,
  globalRoot: string,
  backend?: string,
  cachedLibs?: InstalledLibrary[],
): ResolvedAsset {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    throw new Error(`invalid asset reference ${JSON.stringify(ref)}: expected "<library>/<asset_id>"`);
  }
  const libName = ref.slice(0, slash);
  const assetId = ref.slice(slash + 1);
  const libs = cachedLibs ?? listLibraries(worldFolder, globalRoot);
  for (const scope of ["project", "global"] as const) {
    const here = libs.filter((l) => l.scope === scope);
    for (const lib of [...here.filter((l) => l.name === libName), ...here.filter((l) => l.alias === libName)]) {
      const asset = assetIn(lib.assets, assetId);
      if (!asset) continue;
      const { assetDir, manifest } = asset;
      const model = modelFor(manifest.models, backend);
      if (!model) throw new Error(`asset '${ref}' is no model: it is made of parts`);
      const modelPath = path.resolve(assetDir, model);
      return { ref, library: lib.name, assetId, scope, libraryDir: lib.dir, assetDir, modelPath, manifest };
    }
  }
  throw new Error(
    `asset '${ref}' not found in project (${worldFolder ? projectLibrariesDir(worldFolder) : "none"}) ` +
      `or global (${effectiveAssetsRoot(globalRoot)}) libraries`,
  );
}

/** Every `asset:` reference in a World's objects (including nested groups). */
export const collectAssetRefs = (objects: Record<string, WorldObject>): string[] =>
  [...new Set(Object.values(objects).flatMap(refsIn))].sort();

export interface MissingLibrary {
  name: string;
  decl?: WorldLibraryDecl;
}

/** Finds libraries that `world` declares, or refers to, or that what it refers to is made of, and that are not yet
 * installed. */
export function findMissingLibraries(
  world: World,
  worldFolder: string | undefined,
  globalRoot: string,
): MissingLibrary[] {
  const libs = listLibraries(worldFolder, globalRoot);
  const installed = new Set(libs.flatMap((l) => [l.name, l.alias]));
  const assets = assetsByRef(libs);
  const items = Object.values(world.layout ?? {}).flatMap((e) => atSpots(e)?.item ?? []);
  const refs = new Set([...collectAssetRefs(world.objects), ...items.flatMap((it) => refsIn(itemOf(it)))]);
  for (const ref of refs) for (const it of refsIn(assets.get(ref)?.manifest.object ?? {})) refs.add(it); // and theirs
  const needed = new Set([...Object.keys(world.libraries), ...[...refs].map((ref) => ref.split("/")[0])]);
  return [...needed]
    .filter((name) => !installed.has(name))
    .sort()
    .map((name) => ({ name, decl: world.libraries[name] }));
}
