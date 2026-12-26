// Dual-scope Asset Library discovery and resolution (Project scope overrides Global scope).
// Zero vscode dependencies.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";
import { ASSET_MODEL_SUFFIXES } from "../shared/constants";
import {
  type AssetInfo,
  type AssetScope,
  type CollisionMode,
  type Vec3,
  type World,
  type WorldLibraryDecl,
  type WorldObject,
} from "../shared/types";
import { isFiniteNumber, isPlainObject } from "../shared/validation";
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

const LIBRARY_FOLDER = /^[A-Za-z0-9_-]+$/;

type Doc = Record<string, unknown> | undefined;

// The library.yaml and asset.yaml files as last read: the sidebar, the editor and the checks each list every library
// anew, and parsing takes most of that time
const parsed = new Map<string, { changed: number; size: number; doc: Doc }>();

/** A YAML file's map, not to be changed; undefined: there is none, or it is no map. */
function readYamlSafe(file: string): Doc {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const last = parsed.get(file);
  if (last?.changed === stat.mtimeMs && last.size === stat.size) return last.doc;
  let doc: Doc;
  try {
    const read: unknown = parse(fs.readFileSync(file, "utf8"));
    doc = isPlainObject(read) ? read : undefined;
  } catch {
    doc = undefined;
  }
  // One written a moment ago may be written again within the same tick of the file system's clock
  if (Date.now() - stat.mtimeMs > 1000) parsed.set(file, { changed: stat.mtimeMs, size: stat.size, doc });
  return doc;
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

function loadAsset(libName: string, scope: AssetScope, assetId: string, assetDir: string): InstalledAsset | undefined {
  const raw = readYamlSafe(path.join(assetDir, "asset.yaml"));
  let models = parseModels(raw?.model);
  if (!Object.keys(models).length) {
    const first = findFirstModel(assetDir);
    if (first) models = { default: first };
  }
  for (const [k, rel] of Object.entries(models)) {
    if (!fs.existsSync(path.resolve(assetDir, rel))) delete models[k as AssetModelKey];
  }
  const relModel = modelFor(models);
  if (!relModel) return undefined;
  const modelPath = path.resolve(assetDir, relModel);
  const thumb = path.join(assetDir, "thumbnail.png");
  const views = path.join(assetDir, "views.png");
  const rawBbox = raw?.bbox;
  const bbox: Vec3 | undefined =
    Array.isArray(rawBbox) && rawBbox.length === 3 && rawBbox.every(isFiniteNumber)
      ? [rawBbox[0], rawBbox[1], rawBbox[2]]
      : undefined;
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
  const manifest: AssetManifest = {
    id: assetId,
    version: raw?.fw_asset === 2 ? 2 : 1,
    name: typeof raw?.name === "string" && raw.name ? raw.name : assetId,
    category: typeof raw?.category === "string" && raw.category ? raw.category : "general",
    tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    model: relModel,
    models,
    ...(bbox ? { bbox } : {}),
    up_axis: raw?.up_axis === "Y" ? "Y" : "Z",
    front,
    placement,
    ...(isFiniteNumber(raw?.surface_height) && raw.surface_height >= 0 ? { surface_height: raw.surface_height } : {}),
    ...(clearance ? { clearance } : {}),
    ...(isFiniteNumber(raw?.layer) ? { layer: raw.layer } : {}),
    static: typeof raw?.static === "boolean" ? raw.static : true,
    ...(isFiniteNumber(raw?.mass) && raw.mass > 0 ? { mass: raw.mass } : {}),
    ...(raw?.collision !== undefined ? { collision: raw.collision as CollisionMode } : {}),
    ...(typeof raw?.license === "string" ? { license: raw.license } : {}),
    ...(isPlainObject(raw?.source)
      ? { source: raw.source }
      : typeof raw?.source === "string"
        ? { source: { text: raw.source } }
        : {}),
    ...(fs.existsSync(thumb) ? { thumbnail: thumb } : {}),
    ...(fs.existsSync(views) ? { views } : {}),
  };
  return {
    ref: `${libName}/${assetId}`,
    library: libName,
    scope,
    assetDir,
    modelPath,
    manifest,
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
    // Of a folder made by hand, whose name no reference could begin with, it is the library.yaml's
    const [libName, alias] = LIBRARY_FOLDER.test(entry.name) ? [entry.name, yamlName] : [yamlName, entry.name];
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

/** Every asset by each reference that resolves to it, as resolveAsset has it. */
export function assetsByRef(libs: InstalledLibrary[]): Map<string, InstalledAsset> {
  const out = new Map<string, InstalledAsset>();
  for (const scope of ["project", "global"] as const) {
    const here = libs.filter((l) => l.scope === scope);
    const note = (name: string, l: InstalledLibrary) => {
      for (const a of l.assets) {
        const ref = `${name}/${a.manifest.id}`;
        if (!out.has(ref)) out.set(ref, a);
      }
    };
    for (const l of here) note(l.name, l);
    for (const l of here) if (l.alias) note(l.alias, l);
  }
  return out;
}

/** What of assets the places of things depend on. */
export function infosOf(assets: Map<string, InstalledAsset>): Map<string, AssetInfo> {
  const infos = [...assets].map(([ref, { manifest }]): [string, AssetInfo] => {
    const { bbox, placement, surface_height: surfaceHeight, collision, layer } = manifest;
    return [ref, { bbox, placement, surfaceHeight, collision, layer, static: manifest.static }];
  });
  return new Map(infos);
}

/** The same of every installed asset (project scope wins over global). */
export const assetInfos = (worldFolder: string | undefined, assetsRoot: string): Map<string, AssetInfo> =>
  infosOf(assetsByRef(listLibraries(worldFolder, assetsRoot)));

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
      const asset = lib.assets.find((a) => a.manifest.id === assetId);
      if (!asset) continue;
      return {
        ref,
        library: lib.name,
        assetId,
        scope: lib.scope,
        libraryDir: lib.dir,
        assetDir: asset.assetDir,
        modelPath: path.resolve(asset.assetDir, modelFor(asset.manifest.models, backend) ?? asset.manifest.model),
        manifest: asset.manifest,
      };
    }
  }
  throw new Error(
    `asset '${ref}' not found in project (${worldFolder ? projectLibrariesDir(worldFolder) : "none"}) ` +
      `or global (${effectiveAssetsRoot(globalRoot)}) libraries`,
  );
}

/** Recursively collects all `asset:` references used in a World's objects (including nested groups). */
export function collectAssetRefs(objects: Record<string, WorldObject>): string[] {
  const refs = new Set<string>();
  const walk = (map: Record<string, WorldObject>) => {
    for (const o of Object.values(map)) {
      if (o.asset) refs.add(o.asset);
      if (o.group) walk(o.group);
    }
  };
  walk(objects);
  return [...refs].sort();
}

export interface MissingLibrary {
  name: string;
  decl?: WorldLibraryDecl;
}

/** Finds libraries referenced by `world.libraries` or `world.objects` that are not yet installed. */
export function findMissingLibraries(
  world: World,
  worldFolder: string | undefined,
  globalRoot: string,
): MissingLibrary[] {
  const installed = new Set(listLibraries(worldFolder, globalRoot).flatMap((l) => [l.name, l.alias]));
  const needed = new Set<string>(Object.keys(world.libraries));
  for (const ref of collectAssetRefs(world.objects)) {
    const lib = ref.split("/")[0];
    if (lib) needed.add(lib);
  }
  return [...needed]
    .filter((name) => !installed.has(name))
    .sort()
    .map((name) => ({ name, decl: world.libraries[name] }));
}
