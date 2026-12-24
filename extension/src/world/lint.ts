// What is likely wrong in a world that still passes checkWorld: objects inside each other or a wall, a robot spawning
// inside something, a floor object floating or sunk, flat ground pieces at the same height (they flicker). The editor
// marks them, `fw-sim world check` lists them (src/cli/worldc.ts). Nothing here imports vscode.
//
// Positions: a primitive's is its centre; an asset's is its base: imported assets (fw-sim asset import) are centred
// in x/y with their base at z = 0, so their box is [-x/2, x/2] x [-y/2, y/2] x [0, z] about it (spec/conventions.md).

import { type Vec3, type World, type WorldObject } from "../shared/types";

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  severity: Severity;
  code:
    | "overlap"
    | "in_wall"
    | "spawn_blocked"
    | "floating"
    | "sunk"
    | "z_fighting"
    | "unknown_size"
    // from the world check (src/world/check.ts)
    | "schema"
    | "layout"
    | "missing_asset"
    | "backend_model"
    | "missing_file"
    | "missing_robot";
  message: string;
  objects: string[]; // object paths (group children as a/b), robot instances
}

/** What lint needs of an asset: its size and how it stands. */
export interface AssetInfo {
  bbox?: Vec3;
  placement?: string;
  surfaceHeight?: number;
  collision?: unknown;
  layer?: number;
}

export interface Box {
  name: string; // a/b for a group's child
  top: string; // its top-level object
  c: Vec3; // centre (m)
  h: Vec3; // half sizes in its own frame (m)
  yaw: number; // radians
  collides: boolean;
  wall: boolean; // a thin, tall box: walls and partitions
  floorAsset: boolean; // an asset placed on the floor (placement floor or unset)
  approx: boolean; // a size guessed (file: or an asset without bbox) or a tilt ignored
}

export interface LintOptions {
  robotRadius?: number; // m, a robot's footprint (0.35)
  robotHeight?: number; // m (0.6)
  tolerance?: number; // m of overlap tolerated (0.02)
  rows?: Set<string>; // layout entries (rows, grids, roads): their items are separate objects, not one object's parts
}

const WALL_THIN = 0.3;
const WALL_TALL = 1.0;

function collides(o: WorldObject, a: AssetInfo | undefined): boolean {
  const c = o.collision ?? a?.collision;
  return !(c === false || c === "none");
}

/** The world's objects as yawed boxes in the world frame (groups flattened). */
export function worldBoxes(objects: Record<string, WorldObject>, assets: Map<string, AssetInfo>): Box[] {
  const out: Box[] = [];
  const walk = (
    map: Record<string, WorldObject>,
    prefix: string,
    top: string | undefined,
    origin: Vec3,
    pyaw: number,
    approxParent: boolean,
  ) => {
    for (const [n, o] of Object.entries(map)) {
      const name = prefix ? `${prefix}/${n}` : n;
      const t = top ?? n;
      const cy = Math.cos(pyaw);
      const sy = Math.sin(pyaw);
      const p: Vec3 = [
        origin[0] + cy * o.position[0] - sy * o.position[1],
        origin[1] + sy * o.position[0] + cy * o.position[1],
        origin[2] + o.position[2],
      ];
      const tilted = !!o.rotation && (Math.abs(o.rotation[0]) > 1 || Math.abs(o.rotation[1]) > 1);
      const yaw = pyaw + ((o.rotation ? o.rotation[2] : (o.yaw ?? 0)) * Math.PI) / 180;
      const approx = approxParent || tilted;
      if (o.group) {
        walk(o.group, name, t, p, yaw, approx);
        continue;
      }
      const s = o.scale ?? [1, 1, 1];
      const a = o.asset ? assets.get(o.asset) : undefined;
      let size: Vec3;
      let c: Vec3 = p;
      let guessed = approx;
      if (o.box) size = [o.box[0] * s[0], o.box[1] * s[1], o.box[2] * s[2]];
      else if (o.cylinder) {
        const d = 2 * o.cylinder.radius * Math.max(s[0], s[1]);
        size = [d, d, o.cylinder.height * s[2]];
      } else if (o.sphere) {
        const d = 2 * o.sphere.radius * Math.max(...s);
        size = [d, d, d];
      } else if (o.plane) size = [o.plane[0] * s[0], o.plane[1] * s[1], 0.001];
      else {
        const b = a?.bbox;
        guessed = guessed || !b;
        const bb = b ?? [0.5, 0.5, 0.5];
        size = [bb[0] * s[0], bb[1] * s[1], bb[2] * s[2]];
        c = [p[0], p[1], p[2] + size[2] / 2]; // an asset's position is its base
      }
      const thin = Math.min(size[0], size[1]);
      out.push({
        name,
        top: t,
        c,
        h: [size[0] / 2, size[1] / 2, size[2] / 2],
        yaw,
        collides: collides(o, a),
        wall: !!o.box && !o.joint && thin < WALL_THIN && size[2] >= WALL_TALL && Math.max(size[0], size[1]) > 3 * thin,
        floorAsset: !!o.asset && (a?.placement ?? "floor") === "floor",
        approx: guessed,
      });
    }
  };
  walk(objects, "", undefined, [0, 0, 0], 0, false);
  return out;
}

/** How deep two boxes' footprints (yawed rectangles) overlap, m: 0 when they do not (separating axes). */
export function footprintOverlap(a: Pick<Box, "c" | "h" | "yaw">, b: Pick<Box, "c" | "h" | "yaw">): number {
  const axes = [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2].map((t) => [Math.cos(t), Math.sin(t)]);
  const radius = (bx: Pick<Box, "h" | "yaw">, ax: number[]) =>
    bx.h[0] * Math.abs(Math.cos(bx.yaw) * ax[0] + Math.sin(bx.yaw) * ax[1]) +
    bx.h[1] * Math.abs(-Math.sin(bx.yaw) * ax[0] + Math.cos(bx.yaw) * ax[1]);
  let depth = Infinity;
  for (const ax of axes) {
    const d = Math.abs((b.c[0] - a.c[0]) * ax[0] + (b.c[1] - a.c[1]) * ax[1]);
    const o = radius(a, ax) + radius(b, ax) - d;
    if (o <= 0) return 0;
    depth = Math.min(depth, o);
  }
  return depth;
}

function zOverlap(a: Box, b: Box): number {
  return Math.min(a.c[2] + a.h[2], b.c[2] + b.h[2]) - Math.max(a.c[2] - a.h[2], b.c[2] - b.h[2]);
}

const fmt = (x: number) => (Math.round(x * 1000) / 1000).toString();

function checkUnknownSizes(
  boxes: Box[],
  objects: Record<string, WorldObject>,
  assets: Map<string, AssetInfo>,
  out: Diagnostic[],
): void {
  for (const b of boxes) {
    if (!b.approx || b.wall || b.name.split("/").length !== 1 || b.c[2] < 0) continue;
    const o = objects[b.name];
    if (o?.file || (o?.asset && !assets.get(o.asset)?.bbox)) {
      out.push({
        severity: "info",
        code: "unknown_size",
        message: `${b.name}: its size is unknown (${o.file ? "a file:" : "an asset without bbox"}), so it is checked as 0.5 m: import it with fw-sim asset import to know it`,
        objects: [b.name],
      });
    }
  }
}

function checkPairwiseBoxes(boxes: Box[], tol: number, rows: Set<string>, out: Diagnostic[]): void {
  const parent = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));
  // the parts of one object (a group's children: a rack's posts and shelves) are meant to touch
  const parts = (a: Box, b: Box) =>
    parent(a.name) !== "" && parent(a.name) === parent(b.name) && !rows.has(parent(a.name));

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const maxReach = a.h[0] + a.h[1] + b.h[0] + b.h[1];
      if (Math.abs(a.c[0] - b.c[0]) > maxReach || Math.abs(a.c[1] - b.c[1]) > maxReach) continue;
      const xy = footprintOverlap(a, b);
      if (xy <= 0) continue;
      const z = zOverlap(a, b);
      if (!a.collides && !b.collides) {
        const flat = a.h[2] < 0.03 && b.h[2] < 0.03;
        const ta = a.c[2] + a.h[2];
        const tb = b.c[2] + b.h[2];
        if (flat && Math.abs(ta - tb) < 0.001 && xy > tol) {
          out.push({
            severity: "warning",
            code: "z_fighting",
            message: `${a.name} and ${b.name}: flat, overlapping and their tops at the same height (${fmt(ta)} m): they flicker; raise one by a few mm (or give ground assets a layer)`,
            objects: [a.name, b.name],
          });
        }
        continue;
      }
      if (!a.collides || !b.collides || z <= tol || xy <= tol || parts(a, b)) continue;
      if (a.wall && b.wall) continue;
      const wall = a.wall ? a : b.wall ? b : undefined;
      if (wall) {
        const other = wall === a ? b : a;
        out.push({
          severity: "error",
          code: "in_wall",
          message: `${other.name} goes ${fmt(xy)} m into the wall ${wall.name}: move it ${fmt(xy + 0.01)} m away from the wall (or turn it)`,
          objects: [other.name, wall.name],
        });
      } else {
        out.push({
          severity: "warning",
          code: "overlap",
          message: `${a.name} and ${b.name} overlap by ${fmt(xy)} m across and ${fmt(z)} m in height (their bounding boxes${a.approx || b.approx ? "; a size is estimated" : ""})`,
          objects: [a.name, b.name],
        });
      }
    }
  }
}

function checkFloorHeights(boxes: Box[], tol: number, out: Diagnostic[]): void {
  for (const b of boxes) {
    if (!b.floorAsset || b.approx) continue;
    const base = b.c[2] - b.h[2];
    const flatGround = !b.collides && b.c[2] + b.h[2] >= -tol && b.h[2] < 0.25; // a road tile sunk to its top
    if (base < -tol && !flatGround) {
      out.push({
        severity: "warning",
        code: "sunk",
        message: `${b.name}: its base is at z ${fmt(base)}, below the floor: set z to 0 (or placement: ground in its asset.yaml if it is flat ground)`,
        objects: [b.name],
      });
    } else if (base > tol) {
      const support = boxes.find(
        (s) => s !== b && Math.abs(s.c[2] + s.h[2] - base) <= Math.max(tol, 0.03) && footprintOverlap(s, b) > 0,
      );
      if (!support) {
        out.push({
          severity: "warning",
          code: "floating",
          message: `${b.name}: its base is at z ${fmt(base)} with nothing under it: set z to 0, or to the top of what it stands on`,
          objects: [b.name],
        });
      }
    }
  }
}

function checkRobotSpawns(
  robots: World["robots"],
  boxes: Box[],
  tol: number,
  robotRadius: number,
  robotHeight: number,
  out: Diagnostic[],
): void {
  for (const [ns, r] of Object.entries(robots)) {
    const disc: Box = {
      name: ns,
      top: ns,
      c: [r.position[0], r.position[1], r.position[2] + 0.05 + robotHeight / 2],
      h: [robotRadius, robotRadius, robotHeight / 2],
      yaw: 0,
      collides: true,
      wall: false,
      floorAsset: false,
      approx: false,
    };
    for (const b of boxes) {
      if (!b.collides) continue;
      const xy = footprintOverlap(disc, b);
      if (xy > tol && zOverlap(disc, b) > tol) {
        out.push({
          severity: "error",
          code: "spawn_blocked",
          message: `robot ${ns} starts inside ${b.name} (at ${r.position.map(fmt).join(", ")}): move it ${fmt(xy + 0.05)} m clear`,
          objects: [ns, b.name],
        });
      }
    }
  }
}

/** Everything likely wrong with a world's layout, most serious first. */
export function lintWorld(w: Pick<World, "objects" | "robots">, assets: Map<string, AssetInfo>, opt: LintOptions = {}) {
  const tol = opt.tolerance ?? 0.02;
  const rr = opt.robotRadius ?? 0.35;
  const rh = opt.robotHeight ?? 0.6;
  const boxes = worldBoxes(w.objects, assets);
  const out: Diagnostic[] = [];
  const rows = opt.rows ?? new Set<string>();

  checkUnknownSizes(boxes, w.objects, assets, out);
  checkPairwiseBoxes(boxes, tol, rows, out);
  checkFloorHeights(boxes, tol, out);
  checkRobotSpawns(w.robots, boxes, tol, rr, rh, out);

  const rank: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  return out.sort((x, y) => rank[x.severity] - rank[y.severity]);
}
