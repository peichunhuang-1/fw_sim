// Pure geometry, bounding-box, snapping, wall-alignment, arrangement, and layout-piece helpers for World Editor.
// Zero vscode dependencies so every helper can be unit-tested in plain Node.

import { WorldError } from "../shared/errors";
import { roundNum } from "../shared/format";
import { type LayoutEntry, type Vec3, type World, type WorldObject, type WorldRobot } from "../shared/types";
import { type ArrangeOp, type LayoutPiece, type PrimitivePaletteKind } from "../shared/webview_protocol";
import { assetInfos, expandWorld } from "../world/layout_expand";

/** What the World Editor edits of a world. */
export interface EditorSceneState {
  objects: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
  /** world.yaml's layout: entries (the array tool writes one); left alone when absent. */
  layout?: Record<string, LayoutEntry>;
}

export const DEFAULT_OBJECT_BBOX: Vec3 = [0.8, 0.8, 0.8];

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
    const b = assetBboxes.get(obj.asset) ?? DEFAULT_OBJECT_BBOX;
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
  return [DEFAULT_OBJECT_BBOX[0] * s[0], DEFAULT_OBJECT_BBOX[1] * s[1], DEFAULT_OBJECT_BBOX[2] * s[2]];
}

export function createPaletteObject(
  kind: PrimitivePaletteKind | "asset",
  x: number,
  y: number,
  assetRef?: string,
): WorldObject {
  const rx = roundNum(x);
  const ry = roundNum(y);
  if (kind === "asset" && assetRef) {
    // [x, y]: its height comes from its placement (the floor; a road or rug just above it)
    return { asset: assetRef, position: [rx, ry, 0], yaw: 0, autoZ: true };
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

/** A layout group's objects as world poses (groups inside it composed), each with its footprint. */
export function flattenPieces(
  layout: string,
  group: WorldObject,
  assetBboxes: Map<string, Vec3>,
  infos: Map<string, { placement?: string }> = new Map(),
): LayoutPiece[] {
  const out: LayoutPiece[] = [];
  const walk = (prefix: string, o: WorldObject, px: number, py: number, pz: number, pyaw: number) => {
    const a = (pyaw * Math.PI) / 180;
    const x = px + Math.cos(a) * o.position[0] - Math.sin(a) * o.position[1];
    const y = py + Math.sin(a) * o.position[0] + Math.cos(a) * o.position[1];
    const z = pz + o.position[2];
    const yaw = pyaw + (o.yaw ?? 0);
    if (o.group) {
      for (const [n, c] of Object.entries(o.group)) walk(prefix ? `${prefix}/${n}` : n, c, x, y, z, yaw);
      return;
    }
    out.push({
      layout,
      name: prefix,
      position: [roundNum(x), roundNum(y), roundNum(z)],
      yaw: roundNum(yaw),
      bbox: estimateObjectBBox(o, assetBboxes),
      round: !!(o.cylinder || o.sphere),
      ...(o.color ? { color: o.color } : {}),
      ground: !!o.plane || (!!o.asset && infos.get(o.asset)?.placement === "ground"),
      base: !!(o.asset || o.file),
    });
  };
  walk("", group, 0, 0, 0, 0);
  return out;
}

/** Expands a world's layout entries into flattened world-pose pieces along with asset bboxes. */
export function expandWorldPieces(
  world: World,
  globalAssetsRoot: string,
  assetBboxes?: Map<string, Vec3>,
): { expanded?: World; pieces: LayoutPiece[]; bboxes: Map<string, Vec3> } {
  const infos = assetInfos(world.folder, globalAssetsRoot);
  const bboxes = assetBboxes ?? new Map([...infos].flatMap(([k, a]) => (a.bbox ? [[k, a.bbox] as const] : [])));
  let expanded: World | undefined;
  try {
    expanded = expandWorld(world, infos);
  } catch {
    expanded = undefined;
  }
  const pieces: LayoutPiece[] = [];
  for (const name of Object.keys(world.layout ?? {})) {
    const g = expanded?.objects[name];
    if (g) pieces.push(...flattenPieces(name, g, bboxes, infos));
  }
  return { expanded, pieces, bboxes };
}

/** A wall the snap tool backs things against: a thin, tall box, as a segment with its thickness. */
export interface WallSegment {
  a: [number, number];
  b: [number, number];
  thickness: number;
}

/** Thin tall boxes (thinner than 0.35 m, taller than 1 m), from objects and layout pieces (a room's walls). */
export function wallSegments(
  objects: Record<string, WorldObject>,
  pieces: LayoutPiece[],
  skip?: string,
): WallSegment[] {
  const boxes: Array<{ p: Vec3; yaw: number; size: Vec3 }> = [];
  for (const [n, o] of Object.entries(objects)) {
    if (n !== skip && o.box) boxes.push({ p: o.position, yaw: o.yaw ?? 0, size: o.box });
  }
  for (const pc of pieces) if (!pc.round) boxes.push({ p: pc.position, yaw: pc.yaw, size: pc.bbox });
  const out: WallSegment[] = [];
  for (const { p, yaw, size } of boxes) {
    const thin = Math.min(size[0], size[1]);
    const long = Math.max(size[0], size[1]);
    if (thin > 0.35 || size[2] < 1 || long < 0.5) continue;
    const a = ((yaw + (size[0] >= size[1] ? 0 : 90)) * Math.PI) / 180;
    const dx = (Math.cos(a) * long) / 2;
    const dy = (Math.sin(a) * long) / 2;
    out.push({ a: [p[0] - dx, p[1] - dy], b: [p[0] + dx, p[1] + dy], thickness: thin });
  }
  return out;
}

/** The pose that backs an object (footprint bbox, its front at -Y) against the nearest wall, facing away from it. */
export function snapToWall(
  position: Vec3,
  bbox: Vec3,
  walls: WallSegment[],
  gap = 0.01,
): { position: Vec3; yaw: number } | undefined {
  let best: { d: number; q: [number, number]; n: [number, number]; t: number } | undefined;
  for (const w of walls) {
    const ux = w.b[0] - w.a[0];
    const uy = w.b[1] - w.a[1];
    const len2 = ux * ux + uy * uy || 1;
    const t = Math.max(0, Math.min(1, ((position[0] - w.a[0]) * ux + (position[1] - w.a[1]) * uy) / len2));
    const q: [number, number] = [w.a[0] + t * ux, w.a[1] + t * uy];
    const d = Math.hypot(position[0] - q[0], position[1] - q[1]);
    if (best && d >= best.d) continue;
    const len = Math.sqrt(len2);
    let n: [number, number] = [-uy / len, ux / len];
    if ((position[0] - q[0]) * n[0] + (position[1] - q[1]) * n[1] < 0) n = [-n[0], -n[1]];
    best = { d, q, n, t: w.thickness };
  }
  if (!best) return undefined;
  const off = best.t / 2 + bbox[1] / 2 + gap;
  // the front (-Y at yaw 0) is (sin yaw, -cos yaw): turn it along the wall's normal, into the room
  const yaw = roundNum((Math.atan2(best.n[0], -best.n[1]) * 180) / Math.PI, 1);
  return {
    position: [roundNum(best.q[0] + best.n[0] * off), roundNum(best.q[1] + best.n[1] * off), position[2]],
    yaw: Object.is(yaw, -0) || yaw === -180 ? Math.abs(yaw) : yaw,
  };
}

/** Lines objects up on the first one's x (or y), or spaces them evenly between the outermost two. */
export function arrangeObjects(objects: Record<string, WorldObject>, names: string[], op: ArrangeOp): void {
  const objs = names.map((n) => objects[n]).filter((o): o is WorldObject => !!o);
  if (objs.length < 2) return;
  const axis = op.endsWith("X") ? 0 : 1;
  if (op.startsWith("align")) {
    for (const o of objs.slice(1)) o.position[axis] = objs[0].position[axis];
    return;
  }
  const sorted = [...objs].sort((a, b) => a.position[axis] - b.position[axis]);
  const lo = sorted[0].position[axis];
  const hi = sorted[sorted.length - 1].position[axis];
  sorted.forEach((o, i) => (o.position[axis] = roundNum(lo + ((hi - lo) * i) / (sorted.length - 1))));
}

/** Turns an object into a row of count copies, step [dx, dy] apart: a layout `along:` entry of the same name. */
export function arrayObject(scene: EditorSceneState, name: string, count: number, step: [number, number]): void {
  const o = scene.objects[name];
  if (!o) throw new WorldError(`no object ${name}`);
  if (!(count >= 2) || !Number.isInteger(count)) throw new WorldError("a row needs 2 or more copies");
  const every = Math.hypot(step[0], step[1]);
  if (!(every > 0)) throw new WorldError("give the step between copies");
  const user = Object.entries(scene.objects).find(([, x]) => x.on === name);
  if (user) throw new WorldError(`${user[0]} stands on ${name} (on: ${name}): move it first`);
  if (o.on) throw new WorldError(`${name} stands on ${o.on}: rows of things standing on others are not supported`);
  const heading = (Math.atan2(step[1], step[0]) * 180) / Math.PI;
  const [x, y] = o.position;
  const end: [number, number] = [roundNum(x + step[0] * (count - 0.5)), roundNum(y + step[1] * (count - 0.5))];
  const { position: _p, yaw: _y, autoZ: _a, ...rest } = o;
  const plainAsset = o.asset && Object.keys(rest).length === 1;
  const item = plainAsset
    ? { asset: o.asset as string }
    : { object: { ...rest, position: [0, 0, o.autoZ ? 0 : o.position[2]] as Vec3 } as WorldObject };
  const yaw = roundNum((o.yaw ?? 0) - heading, 2);
  scene.layout = {
    ...(scene.layout ?? {}),
    [name]: {
      along: {
        ...item,
        path: [
          [roundNum(x), roundNum(y)],
          [end[0], end[1]],
        ],
        every: roundNum(every),
        start: 0,
        count,
        ...(yaw ? { yaw } : {}),
      },
    } as LayoutEntry,
  };
  delete scene.objects[name];
}
