// What a group and its joints look like: where each part of an object stands with every joint at its start, as the
// world puts it (world/fw_world/core/bodies.py). No vscode, no Node: the World Editor's page draws from this.

import { piecesOf, voidOf } from "./openings";
import { about, add, compose, HERE, type Pose, poseOf, relative, rotate, type Turn } from "./pose";
import type { Vec2, Vec3, WorldJoint, WorldObject } from "./types";

/** An object that is no group, or, of a box with openings, one of the boxes that are left of it. */
export interface AssemblyPart {
  /** as the world calls it: "door/leaf"; of an object that is no group, its own name */
  name: string;
  pose: Pose;
  size: Vec3;
  /** what its own numbers are multiplied by: its scale and those of the groups it is in */
  scale: Vec3;
  /** its origin is the middle of its base (a model), not its centre (a primitive) */
  base: boolean;
  spec: WorldObject;
}

/** A joint, by the name set_object_joint takes: that of the object or group it moves. */
export interface AssemblyJoint {
  name: string;
  spec: WorldJoint;
  /** where it is at the start, in degrees or m */
  start: number;
  /** a point it turns about, or slides through, in the world */
  at: Vec3;
}

export interface Assembly {
  parts: AssemblyPart[];
  joints: AssemblyJoint[];
  /** the openings in it ("wall/door"), as the boxes that they take out */
  openings: AssemblyPart[];
  /** where the object is, and each thing in it, the groups and the openings too, by the same names */
  frames: Record<string, Pose>;
}

const mul = (a: Vec3, b: Vec3): Vec3 => [a[0] * b[0], a[1] * b[1], a[2] * b[2]];

/** Where a joint is at the start: what it says, or 0, or the end of its range next to that. */
export function jointStart(j: WorldJoint): number {
  if (j.start !== undefined) return j.start;
  return j.range ? Math.min(Math.max(0, j.range[0]), j.range[1]) : 0;
}

/** Where a joint can go; one without a range goes on, a hinge all the way round. */
export function jointEnds(j: WorldJoint): [number, number] {
  return j.range ?? (j.type === "hinge" ? [-180, 180] : [-Infinity, Infinity]);
}

/** Its pose in the frame of what it moves, away from where it is at 0. */
function motion(j: WorldJoint, at: Vec3, value: number): Pose {
  const axis = j.axis ?? [0, 0, 1];
  if (j.type === "slide") {
    const k = value / (Math.hypot(...axis) || 1);
    return { p: [axis[0] * k, axis[1] * k, axis[2] * k], q: [0, 0, 0, 1] };
  }
  const q = about(axis, value);
  const moved = rotate(q, at);
  return { p: [at[0] - moved[0], at[1] - moved[1], at[2] - moved[2]], q };
}

/** The size of an object that is no group; `model`: that of a model, which is its asset's to say. */
export function sizeOf(o: WorldObject, model: (o: WorldObject) => Vec3): Vec3 {
  const [x, y, z] = o.scale ?? [1, 1, 1];
  const wide = Math.max(x, y); // round things stay round
  if (o.cylinder) return [2 * o.cylinder.radius * wide, 2 * o.cylinder.radius * wide, o.cylinder.height * z];
  if (o.sphere) {
    const d = 2 * o.sphere.radius * Math.max(wide, z);
    return [d, d, d];
  }
  return mul(o.box ?? (o.plane ? [...o.plane, 0] : model(o)), [x, y, z]);
}

/** Of a top-level object that is given in `frame`; `sizeOf`: the size of an object that is no group. The scale of a group is
 * for all that is in it, one with that of its own: what is round stays round. */
export function assemble(
  name: string,
  object: WorldObject,
  sizeOf: (o: WorldObject) => Vec3,
  frame: Pose = HERE,
): Assembly {
  const out: Assembly = { parts: [], joints: [], openings: [], frames: {} };
  const walk = (path: string, o: WorldObject, frame: Pose, scale: Vec3): void => {
    let pose = compose(frame, poseOf({ ...o, position: mul(o.position, scale) }));
    if (o.joint) {
      const at = mul(o.joint.at ?? [0, 0, 0], mul(scale, o.scale ?? [1, 1, 1]));
      const start = jointStart(o.joint);
      pose = compose(pose, motion(o.joint, at, start));
      out.joints.push({ name: path, spec: o.joint, start, at: add(pose.p, rotate(pose.q, at)) });
    }
    out.frames[path] = pose;
    const inside = mul(scale, o.scale ?? [1, 1, 1]);
    /** A box in it, given without its scale. */
    const box = (name: string, at: Turn & { position: Vec3 }, size: Vec3): AssemblyPart => {
      const there = compose(pose, poseOf({ ...at, position: mul(at.position, inside) }));
      return { name, pose: there, size: mul(size, inside), scale: inside, base: false, spec: o };
    };
    const open = (name: string, at: Turn & { position: Vec3 }, size: Vec3): void => {
      const opening = box(`${path}/${name}`, at, size);
      out.openings.push(opening);
      out.frames[opening.name] = opening.pose;
    };
    if (o.group) {
      for (const [child, spec] of Object.entries(o.group)) walk(`${path}/${child}`, spec, pose, inside);
      for (const [name, gap] of Object.entries(o.gaps ?? {})) open(name, gap, gap.size);
      return;
    }
    if (o.box && o.openings) {
      for (const { at, size } of piecesOf(o.box, o.openings)) out.parts.push(box(path, { position: at }, size));
      for (const [name, opening] of Object.entries(o.openings)) {
        const { at, size } = voidOf(o.box, opening);
        open(name, { position: at }, size);
      }
      return;
    }
    const base = o.asset !== undefined || o.file !== undefined;
    out.parts.push({ name: path, pose, size: sizeOf({ ...o, scale: inside }), scale: inside, base, spec: o });
  };
  walk(name, object, frame, [1, 1, 1]);
  return out;
}

/** The openings as they are to be seen: box openings clipped to their boxes, plus group gaps not already represented
 * by a child box opening of the same name within that group (as stretched `along:` layouts emit). */
export function gapsOf({ openings, frames }: Assembly): AssemblyPart[] {
  const boxOpenings = openings.filter(({ spec }) => spec.box);
  const clipped = boxOpenings.flatMap((gap): AssemblyPart[] => {
    const { box = gap.size } = gap.spec;
    const around = frames[gap.name.slice(0, gap.name.lastIndexOf("/"))];
    const { p, q } = relative(around, gap.pose);
    const ends = p.map((v, i): Vec2 => {
      const [half, side] = [gap.size[i] / 2, (box[i] * gap.scale[i]) / 2];
      return [Math.max(v - half, -side), Math.min(v + half, side)];
    });
    if (ends.some(([from, to]) => to - from < 1e-6)) return []; // beside the box
    const middle = ends.map(([from, to]) => (from + to) / 2) as Vec3;
    const size = ends.map(([from, to]) => to - from) as Vec3;
    return [{ ...gap, pose: compose(around, { p: middle, q }), size }];
  });
  const groupGaps = openings.filter((gap) => {
    if (gap.spec.box) return false;
    const slash = gap.name.lastIndexOf("/");
    const groupPath = gap.name.slice(0, slash);
    const gapName = gap.name.slice(slash + 1);
    // Drop only if a box inside this same group already declares the same opening name (e.g. stretched along:)
    return !boxOpenings.some(
      (b) => b.name.startsWith(`${groupPath}/`) && b.name.endsWith(`/${gapName}`) && b.name !== gap.name,
    );
  });
  return [...clipped, ...groupGaps];
}

/** The corners of a part's box in the world: four below, then the four above them. */
export function corners(part: AssemblyPart): Vec3[] {
  const [x, y, z] = part.size.map((s) => s / 2);
  const up = part.base ? z : 0;
  return [-z, z].flatMap((dz) =>
    (
      [
        [-x, -y],
        [x, -y],
        [x, y],
        [-x, y],
      ] as const
    ).map(([dx, dy]) => add(part.pose.p, rotate(part.pose.q, [dx, dy, dz + up]))),
  );
}

const ROUND = 36; // corners of what is drawn for a round thing

/** A part from above: the convex outline of its box, or of the round thing it is. */
export function outline(part: AssemblyPart): [number, number][] {
  const { spec, pose, size } = part;
  let points = corners(part);
  if (spec.sphere || spec.cylinder) {
    const r = size[0] / 2;
    const rings = spec.sphere ? [0] : [-size[2] / 2, size[2] / 2];
    points = rings.flatMap((dz) =>
      Array.from({ length: ROUND }, (_, i): Vec3 => {
        const turn = (2 * Math.PI * i) / ROUND;
        const [c, s] = [r * Math.cos(turn), r * Math.sin(turn)];
        return add(pose.p, spec.sphere ? [c, s, 0] : rotate(pose.q, [c, s, dz]));
      }),
    );
  }
  return hull(points.map(([x, y]) => [x, y]));
}

/** The smallest convex outline around points, counterclockwise. */
export function hull(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (all: [number, number][]): [number, number][] => {
    const line: [number, number][] = [];
    for (const c of all) {
      while (line.length > 1) {
        const [a, b] = line.slice(-2);
        if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 1e-12) break;
        line.pop();
      }
      line.push(c);
    }
    return line.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/** Whether a point is in a convex outline (counterclockwise). */
export function inside(shape: [number, number][], x: number, y: number): boolean {
  return shape.every((a, i) => {
    const b = shape[(i + 1) % shape.length];
    return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= -1e-9; // on its edge too
  });
}

/** How far parts go along the x, y and z of a frame, from its origin (m). */
export function extentOf(parts: AssemblyPart[], frame: Pose): { xs: Vec2; ys: Vec2; zs: Vec2 } {
  const own = parts.map((part) => ({ ...part, pose: relative(frame, part.pose) }));
  const span = (all: number[]): Vec2 => (all.length ? [Math.min(...all), Math.max(...all)] : [0, 0]);
  const seen = own.flatMap(outline);
  const heights = own.flatMap((part) => {
    const [z, r] = [part.pose.p[2], part.size[2] / 2];
    return part.spec.sphere ? [z - r, z + r] : corners(part).map((c) => c[2]);
  });
  return { xs: span(seen.map(([x]) => x)), ys: span(seen.map(([, y]) => y)), zs: span(heights) };
}

/** The object at a path like "door/leaf" below `objects`. */
export function objectAt(objects: Record<string, WorldObject>, path: string): WorldObject | undefined {
  const [top, ...rest] = path.split("/");
  return rest.reduce<WorldObject | undefined>((o, name) => o?.group?.[name], objects[top]);
}

/** `object` with another in the place of the one at a path like "door/leaf"; of the path's first name it is itself. */
export function withObjectAt(object: WorldObject, path: string, next: WorldObject): WorldObject {
  const put = (o: WorldObject, [name, ...rest]: string[]): WorldObject =>
    name === undefined ? next : { ...o, group: { ...o.group, [name]: put(o.group?.[name] ?? next, rest) } };
  return put(object, path.split("/").slice(1));
}

/** What an object says that holds for all that is in it too, but for what says its own. */
export const forAllIn = ({ color, collision }: WorldObject): Partial<WorldObject> => ({
  ...(color ? { color } : {}),
  ...(collision === undefined ? {} : { collision }),
});

/** What of that is said of what is at a path like "door/leaf", by the groups that it is in. */
export function saidAround(objects: Record<string, WorldObject>, path: string): Partial<WorldObject> {
  const names = path.split("/");
  const groups = names.slice(1).flatMap((_, i) => objectAt(objects, names.slice(0, i + 1).join("/")) ?? []);
  return groups.reduce<Partial<WorldObject>>((said, group) => ({ ...said, ...forAllIn(group) }), {});
}
