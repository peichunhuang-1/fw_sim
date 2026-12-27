// Pure geometry of the World Editor: what its palette places, backing a thing against another, and rows. Zero vscode
// dependencies, so every helper can be unit-tested in plain Node.

import { type AssemblyPart, corners, extentOf, outline } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { VIEW_FOV } from "../shared/constants";
import { roundNum } from "../shared/format";
import { type Pose } from "../shared/pose";
import { type LayoutEntry, type RoomSpec, type Vec2, type Vec3, type WorldObject } from "../shared/types";
import { type PaletteKind, type ThingKind, type Written } from "../shared/webview_protocol";
import { type SceneTree } from "./scene_tree";

/** What the palette places at a point of the floor. */
export function paletteEntry(
  piece: PaletteKind,
  x: number,
  y: number,
  asset?: string,
): { kind: ThingKind; entry: Written } {
  const at = (z: number): Vec3 => [roundNum(x), roundNum(y), z];
  switch (piece) {
    case "asset":
      // [x, y]: its height comes from its placement (the floor; a road or rug just above it)
      return { kind: "object", entry: { asset, position: at(0), yaw: 0, autoZ: true } };
    case "box":
      return { kind: "object", entry: { box: [1, 1, 1], position: at(0.5), yaw: 0, color: [0.3, 0.62, 0.82] } };
    case "cylinder": {
      const cylinder = { radius: 0.3, height: 1 };
      return { kind: "object", entry: { cylinder, position: at(0.5), color: [0.35, 0.72, 0.58] } };
    }
    case "sphere":
      return { kind: "object", entry: { sphere: { radius: 0.35 }, position: at(0.35), color: [0.86, 0.45, 0.32] } };
    case "plane":
      return { kind: "object", entry: { plane: [2, 2], position: at(0.02), color: [0.55, 0.58, 0.65] } };
    case "room": {
      const room: RoomSpec = { size: [4, 3], height: 2.5, wall: 0.1, at: [0, 0], yaw: 0, doors: [] };
      return { kind: "layout", entry: { room, position: at(0) } };
    }
    case "walls": {
      const path: Vec2[] = [
        [-2, -1.5],
        [2, -1.5],
        [2, 1.5],
        [-2, 1.5],
      ];
      const object: WorldObject = { box: [1, 0.1, 2.5], position: [0, 0, 0], autoZ: true, color: [0.92, 0.9, 0.86] };
      return { kind: "layout", entry: { along: { object, path, closed: true, stretch: true }, position: at(0) } };
    }
    case "view":
      // as somebody who stands there sees it
      return {
        kind: "view",
        entry: { position: at(1.6), look_at: [roundNum(x + 3), roundNum(y), 0.8], fov: VIEW_FOV },
      };
  }
}

const TOUCH = 0.02; // m: two things that share less height than that pass each other
const GAP = 0.01; // m, from what a thing is put against

const heights = (part: AssemblyPart): [number, number] => {
  const zs = corners(part).map((c) => c[2]);
  return [Math.min(...zs), Math.max(...zs)];
};

/** Where a thing goes with its back (its front is -Y) against the nearest side of all that is as high up as it is;
 * undefined: there is no such thing. `parts`: its own, `others`: theirs, all in the world, as `pose` is. */
export function backAgainst(
  pose: Pose,
  parts: AssemblyPart[],
  others: AssemblyPart[],
): { position: Vec3; yaw: number } | undefined {
  const { xs, ys } = extentOf(parts, pose);
  const low = Math.min(...parts.map((part) => heights(part)[0]));
  const high = Math.max(...parts.map((part) => heights(part)[1]));
  const [x, y] = pose.p;
  let best: { d: number; at: [number, number]; n: [number, number] } | undefined;
  for (const other of others) {
    const [from, to] = heights(other);
    if (Math.min(high, to) - Math.max(low, from) <= TOUCH) continue;
    const shape = outline(other);
    shape.forEach((a, i) => {
      const b = shape[(i + 1) % shape.length];
      const [ux, uy] = [b[0] - a[0], b[1] - a[1]];
      const length = Math.hypot(ux, uy);
      if (length < 1e-6) return;
      const t = Math.max(0, Math.min(1, ((x - a[0]) * ux + (y - a[1]) * uy) / (length * length)));
      const at: [number, number] = [a[0] + t * ux, a[1] + t * uy];
      const d = Math.hypot(x - at[0], y - at[1]);
      // two sides meet in a corner: the one that is looked at more squarely
      const n: [number, number] = [uy / length, -ux / length];
      const facing = (n[0] * (x - at[0]) + n[1] * (y - at[1])) / (d || 1);
      const was = best ? (best.n[0] * (x - best.at[0]) + best.n[1] * (y - best.at[1])) / (best.d || 1) : -Infinity;
      if (!best || d < best.d - 1e-9 || (d < best.d + 1e-9 && facing > was)) best = { d, at, n };
    });
  }
  if (!best) return undefined;
  const { at, n } = best;
  // its front (-Y at yaw 0) is (sin yaw, -cos yaw): along the side's normal, away from it
  const yaw = roundNum((Math.atan2(n[0], -n[1]) * 180) / Math.PI, 1);
  const middle = (xs[0] + xs[1]) / 2; // of its back, along its x: (cos yaw, sin yaw) is (-n[1], n[0])
  const off = ys[1] + GAP;
  return {
    position: [roundNum(at[0] + n[0] * off + n[1] * middle), roundNum(at[1] + n[1] * off - n[0] * middle), pose.p[2]],
    yaw: yaw === -180 ? 180 : yaw,
  };
}

/** Turns an object into a row of count copies, step [dx, dy] apart in its parent's frame: a layout `along:` entry of the
 * same name, which starts where the object was and has its parent and all that stands in its frame. */
export function arrayObject(tree: SceneTree, name: string, count: number, step: [number, number]): void {
  const { scene } = tree;
  const o = scene.objects[name];
  if (!o) throw new WorldError(`no object ${name}`);
  if (!(count >= 2) || !Number.isInteger(count)) throw new WorldError("a row needs 2 or more copies");
  const every = Math.hypot(step[0], step[1]);
  if (!(every >= 0.01)) throw new WorldError("step between copies must be at least 0.01 m");
  const user = Object.entries(scene.objects).find(([, x]) => x.on === name);
  if (user) throw new WorldError(`${user[0]} stands on ${name} (on: ${name}): move it first`);
  if (o.on) throw new WorldError(`${name} stands on ${o.on}: rows of things standing on others are not supported`);
  const heading = (Math.atan2(step[1], step[0]) * 180) / Math.PI;
  const { position, yaw = 0, autoZ, parent, locked, ...rest } = o;
  const height = autoZ ? { autoZ } : {}; // that of what is below, for the row as for the object
  const item =
    o.asset && autoZ && Object.keys(rest).length === 1
      ? { asset: o.asset }
      : { object: { ...rest, position: [0, 0, 0] as Vec3, ...height } };
  const turned = roundNum(yaw - heading, 2);
  const end: Vec2 = [roundNum(step[0] * (count - 1)), roundNum(step[1] * (count - 1))];
  const span = Math.hypot(end[0], end[1]);
  const everyRounded = Math.min(roundNum(every), roundNum(span / (count - 1), 6));
  const entry: LayoutEntry = {
    along: {
      ...item,
      path: [[0, 0], end],
      every: everyRounded,
      start: 0,
      count,
      ...(turned ? { yaw: turned } : {}),
    },
    position,
    ...height,
    ...(parent ? { parent } : {}),
    ...(locked ? { locked } : {}),
  };
  tree.change([{ kind: "object", name }], "all", () => {
    scene.layout[name] = entry;
    delete scene.objects[name];
  });
}
