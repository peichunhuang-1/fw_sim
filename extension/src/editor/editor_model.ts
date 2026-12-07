// Pure World Editor state model, bounding-box estimation, Undo/Redo history, and lossless YAML sync.
// Zero vscode dependencies so every operation can be unit-tested in plain Node.

import * as fs from "node:fs";
import { isMap, parseDocument, YAMLMap } from "yaml";
import { listLibraries } from "../assets/store";
import { WorldError } from "../shared/errors";
import { BackendCapabilities, Vec3, World, WorldObject, WorldRobot } from "../shared/types";
import { checkWorld } from "../world_file";

export interface EditorAssetSummary {
  ref: string;
  library: string;
  id: string;
  name: string;
  category: string;
  scope: "project" | "global";
  bbox: Vec3;
  static: boolean;
}

export interface EditorSceneState {
  objects: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
}

export interface EditorSnapshot {
  worldFile: string;
  worldName: string;
  version: number;
  ground: boolean;
  objects: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
  objectBboxes: Record<string, Vec3>;
  assets: EditorAssetSummary[];
  canUndo: boolean;
  canRedo: boolean;
  runtime: {
    running: boolean;
    paused: boolean;
    backend: string;
    hotEditPose: boolean;
    hotEditTopology: BackendCapabilities["hot_edit_topology"];
  };
}

export function roundNum(n: number, decimals = 3): number {
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function snapValue(v: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return roundNum(v);
  return roundNum(Math.round(v / step) * step);
}

/** Generates a valid unique object name like `box_1`, `chair_2`, etc. */
export function nextUniqueName(base: string, existing: Record<string, unknown>): string {
  const clean =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^[^a-z]+/, "")
      .replace(/_+$/g, "") || "obj";
  if (!(clean in existing)) return clean;
  for (let i = 1; ; i++) {
    const candidate = `${clean}_${i}`;
    if (!(candidate in existing)) return candidate;
  }
}

/** Estimates the local axis-aligned bounding box [sx, sy, sz] (m) of any v1/v2 WorldObject. */
export function estimateObjectBBox(obj: WorldObject, assetBboxes: Map<string, Vec3> = new Map()): Vec3 {
  const s = obj.scale ?? [1, 1, 1];
  if (obj.box) return [obj.box[0] * s[0], obj.box[1] * s[1], obj.box[2] * s[2]];
  if (obj.cylinder) {
    const d = obj.cylinder.radius * 2 * Math.max(s[0], s[1]);
    return [d, d, obj.cylinder.height * s[2]];
  }
  if (obj.sphere) {
    const d = obj.sphere.radius * 2 * Math.max(s[0], s[1], s[2]);
    return [d, d, d];
  }
  if (obj.plane) return [obj.plane[0] * s[0], obj.plane[1] * s[1], 0.05];
  if (obj.asset) {
    const b = assetBboxes.get(obj.asset) ?? [0.8, 0.8, 0.8];
    return [b[0] * s[0], b[1] * s[1], b[2] * s[2]];
  }
  if (obj.group) {
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const child of Object.values(obj.group)) {
      const cb = estimateObjectBBox(child, assetBboxes);
      const [cx, cy, cz] = child.position;
      minX = Math.min(minX, cx - cb[0] / 2);
      maxX = Math.max(maxX, cx + cb[0] / 2);
      minY = Math.min(minY, cy - cb[1] / 2);
      maxY = Math.max(maxY, cy + cb[1] / 2);
      minZ = Math.min(minZ, cz - cb[2] / 2);
      maxZ = Math.max(maxZ, cz + cb[2] / 2);
    }
    if (Number.isFinite(minX)) {
      return [
        Math.max(0.2, (maxX - minX) * s[0]),
        Math.max(0.2, (maxY - minY) * s[1]),
        Math.max(0.2, (maxZ - minZ) * s[2]),
      ];
    }
  }
  return [0.8 * s[0], 0.8 * s[1], 0.8 * s[2]];
}

export type PrimitivePaletteKind = "box" | "cylinder" | "sphere" | "plane";

export function createPaletteObject(
  kind: PrimitivePaletteKind | "asset",
  x: number,
  y: number,
  assetRef?: string,
): WorldObject {
  const rx = roundNum(x);
  const ry = roundNum(y);
  if (kind === "asset" && assetRef) {
    return { asset: assetRef, position: [rx, ry, 0], yaw: 0 };
  }
  if (kind === "cylinder") {
    return { cylinder: { radius: 0.3, height: 1.0 }, position: [rx, ry, 0.5], color: [0.35, 0.72, 0.58] };
  }
  if (kind === "sphere") {
    return { sphere: { radius: 0.35 }, position: [rx, ry, 0.35], color: [0.86, 0.45, 0.32] };
  }
  if (kind === "plane") {
    return { plane: [2.0, 2.0], position: [rx, ry, 0.02], color: [0.55, 0.58, 0.65] };
  }
  return { box: [1.0, 1.0, 1.0], position: [rx, ry, 0.5], yaw: 0, color: [0.3, 0.62, 0.82] };
}

function cloneScene(s: EditorSceneState): EditorSceneState {
  return JSON.parse(JSON.stringify(s)) as EditorSceneState;
}

/** Bounded Undo/Redo history stack for World Editor scene mutations. */
export class EditorHistory {
  private readonly past: EditorSceneState[] = [];
  private readonly future: EditorSceneState[] = [];

  constructor(private readonly maxEntries = 50) {}

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Records the state BEFORE a mutation occurs and clears the redo stack. */
  record(before: EditorSceneState): void {
    this.past.push(cloneScene(before));
    if (this.past.length > this.maxEntries) this.past.shift();
    this.future.length = 0;
  }

  undo(current: EditorSceneState): EditorSceneState | undefined {
    const prev = this.past.pop();
    if (!prev) return undefined;
    this.future.push(cloneScene(current));
    return cloneScene(prev);
  }

  redo(current: EditorSceneState): EditorSceneState | undefined {
    const next = this.future.pop();
    if (!next) return undefined;
    this.past.push(cloneScene(current));
    return cloneScene(next);
  }

  clear(): void {
    this.past.length = 0;
    this.future.length = 0;
  }
}

/** Builds a serializable snapshot for the World Editor webview from World + installed libraries. */
export function buildEditorSnapshot(
  world: World,
  globalAssetsRoot: string,
  runtime: EditorSnapshot["runtime"],
  history: { canUndo: boolean; canRedo: boolean },
): EditorSnapshot {
  const libs = listLibraries(world.folder, globalAssetsRoot);
  const seenRefs = new Set<string>();
  const assets: EditorAssetSummary[] = [];
  const assetBboxes = new Map<string, Vec3>();
  for (const lib of libs) {
    for (const a of lib.assets) {
      if (seenRefs.has(a.ref)) continue; // project scope precedes global scope in listLibraries
      seenRefs.add(a.ref);
      const bbox: Vec3 = a.manifest.bbox ?? [0.8, 0.8, 0.8];
      assetBboxes.set(a.ref, bbox);
      assets.push({
        ref: a.ref,
        library: lib.name,
        id: a.manifest.id,
        name: a.manifest.name,
        category: a.manifest.category,
        scope: lib.scope,
        bbox,
        static: a.manifest.static ?? true,
      });
    }
  }
  const objectBboxes: Record<string, Vec3> = {};
  for (const [name, obj] of Object.entries(world.objects)) {
    objectBboxes[name] = estimateObjectBBox(obj, assetBboxes);
  }
  return {
    worldFile: world.file,
    worldName: world.name,
    version: world.version,
    ground: world.ground,
    objects: world.objects,
    robots: world.robots,
    objectBboxes,
    assets,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    runtime,
  };
}

/**
 * Atomically updates `objects` and `robots` in world.yaml while preserving comments and other keys.
 * Validates the resulting YAML with `checkWorld` before touching disk.
 */
export function applySceneStateToWorldFile(file: string, next: EditorSceneState): World {
  const doc = parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);

  const syncMap = (key: "objects" | "robots", entries: Record<string, WorldObject | WorldRobot>) => {
    let m = doc.get(key);
    if (!isMap(m)) {
      m = new YAMLMap();
      doc.set(key, m);
    }
    const map = m as YAMLMap;
    // Remove deleted keys
    for (const item of [...map.items]) {
      const k = String(item.key);
      if (!(k in entries)) map.delete(k);
    }
    // Upsert remaining/new keys as flow maps (matching setEntry style)
    for (const [k, val] of Object.entries(entries)) {
      const node = doc.createNode(val);
      node.flow = true;
      map.set(k, node);
    }
  };

  syncMap("objects", next.objects);
  syncMap("robots", next.robots);

  const validated = checkWorld(doc.toJS(), file);
  fs.writeFileSync(file, doc.toString({ lineWidth: 0 }));
  return validated;
}
