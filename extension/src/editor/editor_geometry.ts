// Pure geometry of the World Editor: what its palette places, sizes pulled on the canvas, backing a thing against
// another, and rows. Zero vscode dependencies, so every helper can be unit-tested in plain Node.

import { type AssemblyPart, corners, extentOf, outline } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { roundNum } from "../shared/format";
import { type Pose } from "../shared/pose";
import { type LayoutEntry, type Vec3, type WorldObject } from "../shared/types";
import { type Placement, type PrimitivePaletteKind } from "../shared/webview_protocol";
import { type SceneTree } from "./scene_tree";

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

/** Makes an object `size` wide and deep (m, along its own x and y); `was`: how large it is. What is round stays round,
 * and a model or a group keeps its proportions; a joint stays where it is in it. */
export function resizeObject(o: WorldObject, size: [number, number], was: [number, number]): void {
  const [fx, fy] = size.map((v, i) => v / (was[i] || 1));
  if (!(fx > 0) || !(fy > 0)) throw new WorldError("a size must be above 0");
  const mm = (v: number) => Math.max(roundNum(v), 0.001);
  const sized = o.box ?? o.plane ?? o.cylinder ?? o.sphere; // else it is scaled, and the joint with it
  if (sized && o.joint?.at) o.joint.at = [roundNum(o.joint.at[0] * fx), roundNum(o.joint.at[1] * fy), o.joint.at[2]];
  if (o.box) o.box = [mm(o.box[0] * fx), mm(o.box[1] * fy), o.box[2]];
  else if (o.plane) o.plane = [mm(o.plane[0] * fx), mm(o.plane[1] * fy)];
  else if (o.cylinder) o.cylinder = { ...o.cylinder, radius: mm(o.cylinder.radius * fx) };
  else if (o.sphere) o.sphere = { radius: mm(o.sphere.radius * fx) };
  else o.scale = (o.scale ?? [1, 1, 1]).map((v) => Math.max(roundNum(v * fx), 0.001)) as Vec3;
}

/** Pulls an object to a size, its origin then at `place`. It is a side of it that moves: what stands in its frame stays
 * where it is, and it stands as high as it did (a sphere grows downwards too). */
export function pullObject(tree: SceneTree, place: Placement, size: [number, number]): void {
  const { name, position } = place;
  const foot = () => {
    const { parts } = tree.frames().assembly(name);
    return Math.min(...parts.flatMap((part) => corners(part).map((c) => c[2])));
  };
  const was = foot();
  const { xs, ys } = tree.frames().extent(name);
  tree.change([place], true, () => {
    resizeObject(tree.scene.objects[name], size, [xs[1] - xs[0], ys[1] - ys[0]]);
    tree.move([place], true);
    const up = was - foot();
    if (Math.abs(up) > 1e-6) tree.move([{ ...place, position: [position[0], position[1], position[2] + up] }], true);
  });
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
  if (!(every > 0)) throw new WorldError("give the step between copies");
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
  const entry: LayoutEntry = {
    along: {
      ...item,
      path: [
        [0, 0],
        [roundNum(step[0] * (count - 0.5)), roundNum(step[1] * (count - 0.5))],
      ],
      every: roundNum(every),
      start: 0,
      count,
      ...(turned ? { yaw: turned } : {}),
    },
    position,
    ...height,
    ...(parent ? { parent } : {}),
    ...(locked ? { locked } : {}),
  };
  tree.change([{ kind: "object", name }], true, () => {
    scene.layout[name] = entry;
    delete scene.objects[name];
  });
}
