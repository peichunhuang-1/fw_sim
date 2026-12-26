// What of a thing the mouse can take hold of, worked out from what world.yaml gives it by. There are four kinds: a point;
// a side or a corner of what has a size; a piece of a face or of a path, which can be moved and made longer; an angle or
// a way that something has gone. The plan and the 3D preview have the same ones, and what one of them makes is an entry
// of world.yaml like any other. And how a thing as a whole is moved and turned: along one axis, or about one, so that one
// number of world.yaml changes. No DOM, no Node.

import { assemble, type Assembly, extentOf, jointEnds, jointStart, objectAt, withObjectAt } from "./assembly";
import { roundNum, snapValue } from "./format";
import { faceOf, type Rect, THROUGH } from "./openings";
import { about, add, compose, HERE, type Pose, poseOf, quatOf, relative, rotate, times, turnOf } from "./pose";
import { sizedBy } from "./sizes";
import type {
  AlongSpec,
  DoorSpec,
  GridSpec,
  LayoutEntry,
  Opening,
  RoadSpec,
  RoomSpec,
  Vec2,
  Vec3,
  WorldJoint,
  WorldObject,
  WorldView,
} from "./types";
import { pictureOf, pointsOf, withPoints } from "./views";
import { nearestOn, pointOn, type Stretch, stretchesOf, wayAt } from "./ways";
import type { Staying, ThingRef } from "./webview_protocol";

type Entry = WorldObject | LayoutEntry | WorldView;

/** `T`: what a pull on it makes. */
export interface Grip<T = Entry> {
  /** The same one has the same id once it was pulled. */
  id: string;
  /** What it changes, in words. */
  label: string;
  /** `more`: a point that is not there yet. An arrow, a ring and a piece of a plane move or turn all of a thing. */
  look: "side" | "corner" | "point" | "more" | "angle" | "arrow" | "plane" | "ring";
  /** Of those that are more than a mark where the grip is: what is drawn, in the world, and which axis that is of. */
  line?: Vec3[];
  axis?: Axis;
  /** Where it is, and the ways it goes (each of length 1), in the world: along the first two of them, or the one, that
   * can be told from each other from where one looks. */
  at: Vec3;
  ways: Vec3[];
  /** How large that is which it belongs to (m): seen from afar it would be in the way, and is left out. */
  room: number;
  stays: Staying;
  /** The joint whose start it sets, by its path: a paused world shows it. */
  joint?: string;
  /** That with the grip at a point of the world. `step`: of the grid (m; 0: none). `keep`: a corner keeps the
   * proportions, an angle is one in 15 degrees. */
  pull(to: Vec3, step: number, keep?: boolean): T;
  /** The same grip as it is taken along a line of sight, if that makes a difference: a ring turns by how far the pointer
   * goes round from there. */
  taken?(from: Sight): Grip<T>;
}

export interface Grips {
  /** Those that matter the most first: where two are on one another the first one is shown. */
  grips: Grip[];
  /** What they go along, to be seen: paths, how far joints go, what a view sees. */
  lines: Vec3[][];
}

/** A thing as it is in the world, with what is needed to change what world.yaml says of it. */
export interface Held {
  ref: ThingRef;
  entry: Entry;
  /** The frame it is given in, and where it is, its own joint at 0; in the world. */
  frame: Pose;
  pose: Pose;
  /** What it is made of, in the world. */
  assembly: Assembly;
  /** The size of an object that is no group. */
  sizeOf: (o: WorldObject) => Vec3;
  /** How far from each other two grips have to be to be told apart, from where the thing is seen now (m). */
  gap: number;
}

type Extent = [Vec2, Vec2, Vec2];

const SMALLEST = 0.05; // m, of what is pulled
const NEAR = 0.04; // m: a pivot goes to a side of what it is in, or its middle, when it is so near
const AXES: readonly Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const [X, Y, Z] = AXES;
const NAMES = ["x", "y", "z"] as const;

const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const each = (a: Vec3, f: (v: number, i: number) => number): Vec3 => [f(a[0], 0), f(a[1], 1), f(a[2], 2)];
const longer = (a: Vec3, by: number): Vec3 => each(a, (v) => v * by);
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vec3): Vec3 => longer(a, 1 / (Math.hypot(...a) || 1));
/** `v` without what of it goes along `way` (of length 1). */
const beside = (v: Vec3, way: Vec3): Vec3 => minus(v, longer(way, dot(v, way)));
const inWorld = (frame: Pose, p: Vec3): Vec3 => compose(frame, { p, q: HERE.q }).p;
const inFrame = (frame: Pose, p: Vec3): Vec3 => relative(frame, { p, q: HERE.q }).p;
const clamp = (v: number, [low, high]: Vec2): number => Math.max(low, Math.min(v, high));
const fine = (v: number): number => roundNum(v, 4);
/** A number that a drag did not change stays as it is written. */
const moved = (was: number, by: number): number => (Math.abs(by) < 1e-9 ? was : fine(was + by));

// ------------------------------------------------------------------------------------------ where the mouse takes one

/** A line of sight: through a point, along a way (of length 1). */
export interface Sight {
  from: Vec3;
  way: Vec3;
}

const TOLD = 0.35; // the sine of the angle by which a way must differ from the line of sight, and two from each other

/** Where a grip gets that is taken to a line of sight: of all it can reach the point next to that; undefined: from there
 * none of its ways is to be seen. */
export function reach({ at, ways }: { at: Vec3; ways: Vec3[] }, { from, way }: Sight): Vec3 | undefined {
  const seen = ways.map((own) => ({ own, flat: beside(own, way) })).filter(({ flat }) => Math.hypot(...flat) > TOLD);
  const [a] = seen;
  if (!a) return undefined;
  const b = seen.find(({ flat }) => Math.hypot(...cross(unit(a.flat), unit(flat))) > TOLD);
  const by = beside(minus(from, at), way);
  const [aa, pa] = [dot(a.flat, a.flat), dot(by, a.flat)];
  if (!b) return add(at, longer(a.own, pa / aa));
  const [ab, bb, pb] = [dot(a.flat, b.flat), dot(b.flat, b.flat), dot(by, b.flat)];
  const det = aa * bb - ab * ab;
  return add(at, add(longer(a.own, (pa * bb - pb * ab) / det), longer(b.own, (pb * aa - pa * ab) / det)));
}

// ---------------------------------------------------------------------------------------------------- the four kinds

type Named = Pick<Grip, "id" | "label"> & Partial<Pick<Grip, "look" | "room" | "stays" | "joint">>;

/** A point that a frame has as numbers, and which of them it changes. */
function point<T>(it: Named, frame: Pose, p: Vec3, axes: readonly Vec3[], set: (p: Vec3) => T): Grip<T> {
  return {
    look: "point",
    room: Infinity,
    stays: "own",
    ...it,
    at: inWorld(frame, p),
    ways: axes.map((axis) => rotate(frame.q, axis)),
    pull: (to, step) => {
      const off = minus(inFrame(frame, to), p);
      const by = axes.reduce<Vec3>((sum, axis) => add(sum, longer(axis, dot(off, axis))), [0, 0, 0]);
      return set(each(p, (v, i) => (Math.abs(by[i]) < 1e-9 ? v : snapValue(v + by[i], step))));
    },
  };
}

interface Sized {
  /** Its own frame in the world, and how far it goes along the axes of that. */
  frame: Pose;
  extent: Extent;
  /** The numbers that a pull makes larger, along each axis (m). */
  sizes: Vec3;
  /** `free`: along each axis by itself; `round`: as wide as deep; `whole`: only all of it at once, by its corners. */
  shape: "free" | "round" | "whole";
  /** The smallest that a side of it (`way`: -1 or 1) can make it along an axis (m), if that is not nothing. */
  least?: (axis: number, way: number) => number;
  /** It with other sizes. `stays`: the point of its extent that is then where it was. */
  set: (sizes: Vec3, stays: Vec3) => Entry;
}

/** A point of an extent: its low side (-1), its middle (0) or its high side (1) along each axis. */
const spotOf = (extent: Extent, signs: Vec3): Vec3 =>
  each(signs, (sign, i) => {
    const [low, high] = extent[i];
    return sign < 0 ? low : sign > 0 ? high : (low + high) / 2;
  });

/** The sides of what has a size, and its corners as seen from above. What is opposite stays where it is; a pull that is
 * not upwards leaves the foot where it is. */
function sides({ frame, extent, sizes, shape, least = () => SMALLEST, set }: Sized): Grip[] {
  const grip = (signs: Vec3): Grip => {
    const axes = [0, 1, 2].filter((i) => signs[i]);
    const corner = axes.length > 1;
    const at = inWorld(frame, spotOf(extent, signs));
    const ways = axes.map((i) => rotate(frame.q, longer(AXES[i], signs[i])));
    return {
      id: `size ${axes.map((i) => NAMES[i] + (signs[i] < 0 ? "-" : "+")).join("")}`,
      label: `Size along ${axes.map((i) => NAMES[i]).join(" and ")}`,
      look: corner ? "corner" : "side",
      at,
      ways,
      room: Math.min(...axes.map((i) => extent[i][1] - extent[i][0])),
      stays: "own",
      pull: (to, step, keep) => {
        const by = each([0, 0, 0], (_, i) => (signs[i] ? dot(minus(to, at), ways[axes.indexOf(i)]) : 0));
        const size = (i: number, more: number) =>
          Math.max(snapValue(sizes[i] + more, step), Math.min(least(i, signs[i]), sizes[i]));
        let next = each(sizes, (v, i) => (Math.abs(by[i]) < 1e-9 ? v : size(i, by[i])));
        if (corner && (keep || shape !== "free")) {
          // how much of the way to the corner it is further out
          const [i, k] = axes;
          const more = (by[i] * sizes[i] + by[k] * sizes[k]) / (sizes[i] ** 2 + sizes[k] ** 2);
          const all = size(i, more * sizes[i]) / sizes[i];
          next = each(sizes, (v, axis) => (shape === "whole" || signs[axis] ? v * all : v));
        }
        return set(next, [-signs[0], -signs[1], -signs[2] || -1]);
      },
    };
  };
  const has = extent.map(([low, high]) => high - low > 1e-6);
  // its top first: what a side does the corners beside it do too, but nothing else does that
  const all = [Z, longer(Z, -1), longer(X, -1), X, longer(Y, -1), Y];
  const single = shape === "whole" ? [] : all.filter((signs) => has[signs.findIndex(Boolean)]);
  const corners: Vec3[] = [
    [-1, -1, 0],
    [1, -1, 0],
    [1, 1, 0],
    [-1, 1, 0],
  ];
  return [...single, ...(has[0] && has[1] ? corners : [])].map(grip);
}

/** What pieces are cut out of: a side of a box, or a path with what is above it. */
interface Face {
  /** Where a point of it is in the world, and the point of it that is next to one of the world. */
  at(across: number, up: number): Vec3;
  next(p: Vec3): Vec2;
  /** Which way it goes on there, which way is up on it, and, of a path, what else it can turn to. */
  ways(across: number): { across: Vec3; up: Vec3; beside?: Vec3 };
  /** From where to where a piece can be. */
  bounds: Rect;
}

/** A piece of a face: its middle moves it, and an edge makes it longer, while the opposite one stays. `fixed`: what of its
 * height nobody changes: nothing, its foot, all of it. */
function piece(
  { id, label }: Pick<Grip, "id" | "label">,
  { at, next, ways, bounds }: Face,
  [[from, to], [low, high]]: Rect,
  fixed: "none" | "foot" | "height",
  set: (rect: Rect) => Entry,
): Grip[] {
  const [across, up] = [(from + to) / 2, (low + high) / 2];
  /** An edge goes to `v`, on the grid as seen from the other one, but not out of the bounds. */
  const edge = (v: number, was: number, other: number, step: number, limits: Vec2): number => {
    const way = Math.sign(was - other) || 1;
    const least = Math.min(SMALLEST, Math.abs(was - other));
    const size = Math.max(snapValue(way * (v - other), step), least);
    const most = way > 0 ? limits[1] - other : other - limits[0];
    return fine(other + way * Math.max(Math.min(size, most), least));
  };
  const middle = (v: number, [a, b]: Vec2, step: number, [least, most]: Vec2): Vec2 => {
    const half = (b - a) / 2;
    const m = clamp(snapValue(v, step), [least + half, Math.max(most - half, least + half)]);
    return [fine(m - half), fine(m + half)];
  };
  const grip = (
    what: string,
    says: string,
    [a, b]: Vec2,
    along: (w: ReturnType<Face["ways"]>) => (Vec3 | undefined)[],
    room: number,
    pulled: (d: number, h: number, step: number) => Rect,
  ): Grip => ({
    id: `${id} ${what}`,
    label: `${label}: ${says}`,
    look: what === "middle" ? "point" : "side",
    at: at(a, b),
    ways: along(ways(a)).filter((way) => way !== undefined),
    room,
    stays: "own",
    pull: (p, step) => set(pulled(...next(p), step)),
  });
  const [wide, tall] = [to - from, high - low];
  const all = [
    grip(
      "middle",
      "where it is",
      [across, up],
      (w) => [w.across, fixed === "none" ? w.up : undefined, w.beside],
      wide,
      (d, h, step) => [
        Math.abs(d - across) < 1e-6 ? [from, to] : middle(d, [from, to], step, bounds[0]),
        fixed !== "none" || Math.abs(h - up) < 1e-6 ? [low, high] : middle(h, [low, high], step, bounds[1]),
      ],
    ),
    grip(
      "from",
      "one end",
      [from, up],
      (w) => [w.across],
      wide,
      (d, _, step) => [
        [edge(d, from, to, step, bounds[0]), to],
        [low, high],
      ],
    ),
    grip(
      "to",
      "the other end",
      [to, up],
      (w) => [w.across],
      wide,
      (d, _, step) => [
        [from, edge(d, to, from, step, bounds[0])],
        [low, high],
      ],
    ),
  ];
  if (fixed !== "height") {
    all.push(
      grip(
        "high",
        "its top",
        [across, high],
        (w) => [w.up],
        tall,
        (_, h, step) => [
          [from, to],
          [low, edge(h, high, low, step, bounds[1])],
        ],
      ),
    );
  }
  if (fixed === "none") {
    all.push(
      grip(
        "low",
        "its foot",
        [across, low],
        (w) => [w.up],
        tall,
        (_, h, step) => [
          [from, to],
          [edge(h, low, high, step, bounds[1]), high],
        ],
      ),
    );
  }
  return all;
}

/** Something that goes round an axis, or along it: where it is for each value (degrees, m), and the other way round. */
interface Course {
  at(value: number): Vec3;
  value(p: Vec3): number;
  ways: Vec3[];
  /** degrees; else m, on the grid */
  turns: boolean;
  /** m */
  room: number;
}

/** A value of a course, between its limits. */
function along<T>(it: Named, course: Course, now: number, limits: Vec2, set: (value: number) => T): Grip<T> {
  const { turns, ways, room } = course;
  return {
    look: "angle",
    stays: "none",
    room,
    ...it,
    at: course.at(now),
    ways,
    pull: (to, step, keep) => {
      let v = course.value(to);
      // the same angle, once or twice round more or less, that is the nearest to where it can be
      const off = (value: number) => Math.abs(value - clamp(value, limits));
      const same = [0, -1, 1, -2, 2].map((n) => v + 360 * n);
      if (turns) v = same.reduce((best, other) => (off(other) < off(best) - 1e-9 ? other : best));
      const grid = turns ? (keep ? 15 : 1) : step;
      return set(clamp(snapValue(v, grid), limits));
    },
  };
}

/** Round an axis (of length 1) through `centre`: `spoke` goes to where it is at `now` degrees. */
function round(centre: Vec3, axis: Vec3, spoke: Vec3, now: number): Course {
  const flat = beside(spoke, axis);
  const middle = add(centre, minus(spoke, flat));
  return {
    turns: true,
    room: Math.hypot(...flat),
    at: (value) => add(middle, rotate(about(axis, value - now), flat)),
    value: (p) => {
      const to = minus(p, middle);
      return now + (Math.atan2(dot(axis, cross(flat, to)), dot(flat, to)) * 180) / Math.PI;
    },
    ways: [unit(flat), unit(cross(axis, flat))],
  };
}

/** Along an axis (of length 1): it is at `there` when it has gone `now` m. */
const straight = (there: Vec3, axis: Vec3, now: number, room: number): Course => ({
  turns: false,
  room,
  at: (value) => add(there, longer(axis, value - now)),
  value: (p) => now + dot(minus(p, there), axis),
  ways: [axis],
});

// ------------------------------------------------------------------------------------- an object, or a part of one

/** An object of world.yaml's, or one in the groups of that, by its path. */
class Site {
  readonly o: WorldObject;
  readonly frame: Pose;
  /** What it is given in: the frame of its group, or of its parent; and what that group's numbers are multiplied by. */
  readonly around: Pose;
  readonly groups: Vec3;
  readonly extent: Extent;

  constructor(
    readonly held: Held & { entry: WorldObject },
    readonly path: string,
    o: WorldObject,
  ) {
    const { assembly, frame } = held;
    this.o = o;
    this.frame = assembly.frames[path];
    this.around = this.up ? assembly.frames[this.up] : frame;
    this.groups = this.names.slice(1).reduce<Vec3>(
      (all, _, i) => {
        const group = objectAt(this.top(held.entry), this.names.slice(0, i + 1).join("/"));
        return each(all, (v, k) => v * (group?.scale?.[k] ?? 1));
      },
      [1, 1, 1],
    );
    this.extent = this.extentIn(assembly, o);
  }

  private get names(): string[] {
    return this.path.split("/");
  }
  private get up(): string {
    return this.names.slice(0, -1).join("/");
  }
  private readonly top = (entry: WorldObject) => ({ [this.held.ref.name]: entry });

  private extentIn({ parts, frames }: Assembly, o: WorldObject): Extent {
    if (o.group) {
      const own = parts.filter(({ name }) => name.startsWith(`${this.path}/`));
      const { xs, ys, zs } = extentOf(own, frames[this.path]);
      return [xs, ys, zs];
    }
    const size = each(this.held.sizeOf(o), (v, i) => v * this.groups[i]);
    const [x, y, z] = size.map((v) => v / 2);
    return [[-x, x], [-y, y], (o.asset ?? o.file) ? [0, 2 * z] : [-z, z]]; // a model stands on its origin
  }

  /** The thing with another object in the place of this one. */
  with(next: WorldObject): WorldObject {
    return withObjectAt(this.held.entry, this.path, next);
  }

  /** The same, put so that a point of its extent is where that is now. */
  keeping(next: WorldObject, stays: Vec3): WorldObject {
    const { held, path, groups, around } = this;
    const { frame, pose, entry, ref } = held;
    const given = (thing: WorldObject): boolean => thing.autoZ !== true && thing.on === undefined; // its height
    const z = relative(frame, pose).p[2];
    const spot = (thing: WorldObject, o: WorldObject): Vec3 => {
      const [x, y] = thing.position;
      const there = given(thing) ? thing : { ...thing, position: [x, y, z] as Vec3 };
      const made = assemble(ref.name, there, held.sizeOf, frame);
      return inWorld(made.frames[path], spotOf(this.extentIn(made, o), stays));
    };
    const by = inFrame({ p: [0, 0, 0], q: around.q }, minus(spot(entry, this.o), spot(this.with(next), next)));
    const position = each(next.position, (v, i) => (i === 2 && !given(next) ? v : moved(v, by[i] / groups[i])));
    return this.with({ ...next, position });
  }
}

const shapeOf = (o: WorldObject): Sized["shape"] =>
  o.box || o.plane ? "free" : o.cylinder || o.sphere ? "round" : "whole";

/** An object made larger; `stays`: the side of it that is where it was then. Its openings are too, and as large. */
function resized(o: WorldObject, by: Vec3, stays: Vec3): WorldObject {
  const next = sizedBy(o, by);
  const [was, is] = [o.box, next.box];
  if (!was || !is || !o.openings) return next;
  const openings = Object.entries(o.openings).map(([name, opening]): [string, Opening] => {
    const [across, up, through] = faceOf(was, opening);
    const [a, b] = opening.at ?? [0, 0];
    const at = [a, b].map((v, i) => {
      const axis = [across, up][i];
      return moved(v, (stays[axis] * (is[axis] - was[axis])) / 2);
    }) as Vec2;
    // it goes on through the same way, though the box may be thinner another way now
    const way = faceOf(is, opening)[2] === through ? {} : { through: THROUGH[through] };
    return [name, { ...opening, ...(opening.at || at.some(Boolean) ? { at } : {}), ...way }];
  });
  return { ...next, openings: Object.fromEntries(openings) };
}

const middleOf = ([a, b]: Vec2): number => fine((a + b) / 2);
const lengthOf = ([a, b]: Vec2): number => fine(b - a);

/** An opening with another place and size on its face. */
const reopened = (opening: Opening, [across, up]: Rect): Opening => ({
  ...opening,
  at: [middleOf(across), middleOf(up)],
  size: [lengthOf(across), lengthOf(up)],
});

const rectOf = ({ at = [0, 0], size }: Opening): Rect => [
  [at[0] - size[0] / 2, at[0] + size[0] / 2],
  [at[1] - size[1] / 2, at[1] + size[1] / 2],
];

function openingsOf(site: Site): Grip[] {
  const { o, frame, groups } = site;
  const { box } = o;
  if (!box) return [];
  const scale = each(groups, (v, i) => v * (o.scale?.[i] ?? 1));
  return Object.entries(o.openings ?? {}).flatMap(([name, opening]) => {
    const [across, up] = faceOf(box, opening);
    const face: Face = {
      at: (a, b) =>
        inWorld(
          frame,
          each(scale, (v, i) => v * (i === across ? a : i === up ? b : 0)),
        ),
      next: (p) => {
        const own = inFrame(frame, p);
        return [own[across] / scale[across], own[up] / scale[up]];
      },
      ways: () => ({ across: rotate(frame.q, AXES[across]), up: rotate(frame.q, AXES[up]) }),
      bounds: [
        [-box[across] / 2, box[across] / 2],
        [-box[up] / 2, box[up] / 2],
      ],
    };
    return piece({ id: `opening ${name}`, label: `Opening ${name}` }, face, rectOf(opening), "none", (rect) =>
      site.with({ ...o, openings: { ...o.openings, [name]: reopened(opening, rect) } }),
    );
  });
}

/** Where its joint starts and how far that goes, beside the side that goes the furthest; and what it turns about. */
function jointOf(site: Site): Grips {
  const { o, frame, extent, path, held } = site;
  const { gap } = held;
  const { joint } = o;
  const at = held.assembly.joints.find(({ name }) => name === path)?.at;
  if (!joint || !at) return { grips: [], lines: [] };
  const axis = unit(rotate(frame.q, joint.axis ?? Z));
  const now = jointStart(joint);
  const hinge = joint.type === "hinge";
  const spokes = AXES.flatMap((one) => [one, longer(one, -1)]).map((signs) => {
    const spoke = minus(inWorld(frame, spotOf(extent, signs)), at);
    return { spoke, far: hinge ? Math.hypot(...beside(spoke, axis)) : dot(spoke, axis) };
  });
  const { spoke, far } = spokes.reduce((best, it) => (it.far > best.far + 1e-6 ? it : best));
  if (hinge && far < 1e-3) return { grips: [], lines: [] };
  /** Outside of it, and `lane`: next to each other, so that its side, where it starts and the ends of its range can all
   * be taken. */
  const course = (lane: 1 | 2): Course => {
    if (hinge) return round(at, axis, add(spoke, longer(unit(beside(spoke, axis)), lane * gap)), now);
    // beside each other along the longest side of what slides that is not along its way
    const across = AXES.map((one, i) => beside(rotate(frame.q, longer(one, extent[i][1] - extent[i][0])), axis));
    const side = across.reduce((best, it) => (Math.hypot(...it) > Math.hypot(...best) ? it : best));
    const there = add(add(at, spoke), add(longer(axis, gap), longer(unit(side), lane === 1 ? -gap / 2 : gap / 2)));
    return straight(there, axis, now, Math.hypot(...side));
  };
  const set = (next: WorldJoint): WorldObject => site.with({ ...o, joint: next });
  const ends = jointEnds(joint);
  const grips = [
    along({ id: "start", label: "Where it starts", joint: path }, course(1), now, ends, (v) =>
      set({ ...joint, start: fine(v) }),
    ),
  ];
  const { range } = joint;
  if (range) {
    const limits: Vec2 = hinge ? [-180, 180] : [-Infinity, Infinity];
    const least = hinge ? 1 : 0.01;
    const to = (next: Vec2) => {
      const { start } = joint;
      return set({ ...joint, range: next, ...(start === undefined ? {} : { start: clamp(start, next) }) });
    };
    const ending = (i: 0 | 1) =>
      along(
        { id: i ? "range high" : "range low", label: i ? "The highest it goes" : "The lowest it goes" },
        course(2),
        range[i],
        i ? [range[0] + least, limits[1]] : [limits[0], range[1] - least],
        (v) => to(i ? [range[0], fine(v)] : [fine(v), range[1]]),
      );
    grips.push(ending(0), ending(1));
  }
  if (hinge) {
    const scale = each(site.groups, (v, i) => v * (o.scale?.[i] ?? 1));
    const p = each(joint.at ?? [0, 0, 0], (v, i) => v * scale[i]);
    const own = unit(joint.axis ?? Z);
    const flat = [...AXES].sort((a, b) => Math.abs(dot(a, own)) - Math.abs(dot(b, own))).slice(0, 2);
    const pivot = point({ id: "pivot", label: "What it turns about", stays: "none" }, frame, p, flat, (to) => {
      const next = each(to, (v, i) => {
        const [low, high] = extent[i];
        const [near] = [low, (low + high) / 2, high].sort((a, b) => Math.abs(a - v) - Math.abs(b - v));
        return fine((Math.abs(near - v) < NEAR ? near : v) / scale[i]);
      });
      return set({ ...joint, at: next });
    });
    grips.push(pivot);
  }
  const shown: Vec2 = range ?? (hinge ? [now - 180, now + 180] : [now, now]);
  const line = Array.from({ length: 33 }, (_, i) => course(2).at(shown[0] + ((shown[1] - shown[0]) * i) / 32));
  return { grips, lines: range || hinge ? [line] : [] };
}

/** An object that is a thing, or, at a path, a part of one: this can be moved and turned by itself, too. */
function objectGrips(held: Held & { entry: WorldObject }, path: string): Grips {
  const o = objectAt({ [held.ref.name]: held.entry }, path);
  if (!o || !held.assembly.frames[path]) return { grips: [], lines: [] };
  const site = new Site(held, path, o);
  const { frame, extent, around, groups } = site;
  const sizes = each([0, 0, 0], (_, i) => extent[i][1] - extent[i][0]);
  const size = sides({
    frame,
    extent,
    sizes,
    shape: shapeOf(o),
    set: (next, stays) =>
      site.keeping(
        resized(
          o,
          each(next, (v, i) => (sizes[i] > 1e-6 ? v / sizes[i] : 1)),
          stays,
        ),
        stays,
      ),
  });
  const { grips, lines } = jointOf(site);
  if (path !== held.ref.name) {
    const p = each(inFrame(around, frame.p), (v) => v);
    const place = point({ id: "place", label: "Where this part is" }, around, p, [X, Y], (to) =>
      site.with({ ...o, position: each(o.position, (v, i) => moved(v, (to[i] - p[i]) / groups[i])) }),
    );
    grips.push(place);
    const spoke = rotate(frame.q, [Math.max(extent[0][1], 0) + held.gap, 0, 0]);
    const { yaw = 0, rotation } = o;
    const now = rotation ? rotation[2] : yaw;
    grips.push(
      along(
        { id: "turn", label: "Which way this part is turned", stays: "own" },
        round(frame.p, rotate(around.q, Z), spoke, now),
        now,
        [-180, 180],
        (v) => site.with({ ...o, ...(rotation ? { rotation: [rotation[0], rotation[1], v] } : { yaw: v }) }),
      ),
    );
  }
  return { grips: [...openingsOf(site), ...grips, ...size], lines };
}

// ----------------------------------------------------------------------------------------- the entries of the layout

/** The points of a path, and one more in the middle of each stretch. When a point goes elsewhere, what is given by how far
 * along the path it is stays on its stretch, as far from the end of that which stays as it was: `now` says where that is. */
function pathGrips(
  frame: Pose,
  path: Vec2[],
  closed: boolean,
  set: (path: Vec2[], now: (d: number) => number) => Entry,
): Grips {
  const reached = (points: Vec2[]): number[] => {
    const all = [0];
    const round = closed ? [...points, points[0]] : points;
    round.slice(1).forEach(([x, y], i) => all.push(all[i] + Math.hypot(x - round[i][0], y - round[i][1])));
    return all;
  };
  const place = (points: Vec2[], i: number, more: boolean): Grip => {
    const was = reached(points);
    return point(
      more
        ? { id: `point ${i} more`, label: "One more point", look: "more", room: was[i + 1] - was[i - 1] }
        : { id: `point ${i}`, label: `Point ${i + 1}` },
      frame,
      [...points[i], 0],
      [X, Y],
      ([x, y]) => {
        const next = points.map((p, k): Vec2 => (k === i ? [x, y] : p));
        const is = reached(next);
        return set(next, (d) => {
          const k = Math.max(was.findIndex((end, at) => at > 0 && d <= end) - 1, 0); // its stretch
          const length = is[k + 1] - is[k];
          return k === i ? is[k + 1] - Math.min(was[k + 1] - d, length) : is[k] + Math.min(d - was[k], length);
        });
      },
    );
  };
  const stretches = closed ? path.length : path.length - 1;
  const more = Array.from({ length: stretches }, (_, i) => {
    const [a, b] = [path[i], path[(i + 1) % path.length]];
    const middle: Vec2 = [fine((a[0] + b[0]) / 2), fine((a[1] + b[1]) / 2)];
    return place([...path.slice(0, i + 1), middle, ...path.slice(i + 1)], i + 1, true);
  });
  const line = (closed ? [...path, path[0]] : path).map(([x, y]) => inWorld(frame, [x, y, 0]));
  return { grips: [...path.map((_, i) => place(path, i, false)), ...more], lines: [line] };
}

/** Ranges of a path that go with the middle of each. */
const shifted = (ranges: Vec2[] | undefined, now: (d: number) => number): Vec2[] | undefined =>
  ranges?.map(([from, to]) => {
    const by = now((from + to) / 2) - (from + to) / 2;
    return [moved(from, by), moved(to, by)];
  });

/** A path as what pieces are cut out of. `gap`: where one of them is now, `d` m along the path, and which axis of its
 * frame goes up; else they are on the ground. */
function pathFace(
  frame: Pose,
  ways: Stretch[],
  left: number,
  gap?: { d: number; up: number; pose: Pose; axis: Vec3 },
): Face {
  const on = (d: number): Pose => {
    const way = wayAt(ways, d) as Stretch;
    const pose = { p: [...pointOn(way, d), 0] as Vec3, q: about(Z, (way.heading * 180) / Math.PI) };
    return compose(frame, pose);
  };
  const own: Pose = gap ? relative(on(gap.d), gap.pose) : { p: [0, left, 0], q: HERE.q };
  const [axis, level] = gap ? [gap.axis, gap.up] : [Z, 0];
  const up = (d: number): Vec3 => rotate(times(on(d).q, own.q), axis);
  const at = (d: number, h: number): Vec3 => add(inWorld(on(d), own.p), longer(up(d), h - level));
  return {
    at,
    next: (p) => {
      const [x, y] = inFrame(frame, p);
      const d = nearestOn(ways, [x, y], left);
      return [d, level + dot(minus(p, at(d, level)), up(d))];
    },
    ways: (d) => ({ across: rotate(on(d).q, X), up: up(d), beside: rotate(on(d).q, Y) }),
    bounds: [
      [0, ways.at(-1)?.to ?? 0],
      [-Infinity, Infinity],
    ],
  };
}

/** What is left empty along a path. */
const skipped = (face: Face, skip: Vec2[] | undefined, set: (skip: Vec2[]) => Entry): Grip[] =>
  (skip ?? []).flatMap((range, i) =>
    piece({ id: `gap ${i}`, label: `Gap ${i + 1}` }, face, [range, [0, 0]], "height", ([next]) =>
      set((skip ?? []).map((it, k) => (k === i ? next : it))),
    ),
  );

function alongGrips({ entry, pose, ref, assembly }: Held, s: AlongSpec): Grips {
  const set = (next: AlongSpec): Entry => ({ ...(entry as { along: AlongSpec }), along: next });
  const { path, closed = false, openings, skip, offset = 0, every, start = (every ?? 0) / 2, object, stretch } = s;
  const ways = stretchesOf(path, closed);
  if (!ways.length) return { grips: [], lines: [] };
  const { grips, lines } = pathGrips(pose, path, closed, (next, now) => {
    const cut = Object.entries(openings ?? {}).map(([name, { at: [d, up] = [0, 0], ...rest }]): [string, Opening] => [
      name,
      { at: [moved(d, now(d) - d), up], ...rest },
    ]);
    const gaps = shifted(skip, now);
    return set({
      ...s,
      path: next,
      ...(openings ? { openings: Object.fromEntries(cut) } : {}),
      ...(gaps ? { skip: gaps } : {}),
    });
  });
  const cut = Object.entries(openings ?? {}).flatMap(([name, opening]): Grip[] => {
    const there = assembly.frames[`${ref.name}/${name}`];
    const { box } = object ?? {};
    if (!there || !box) return [];
    const [d, up] = opening.at ?? [0, 0];
    const axis = faceOf([Infinity, box[1], box[2]], opening)[1];
    const face = pathFace(pose, ways, offset, { d, up, pose: there, axis: AXES[axis] });
    const bounds: Rect = [face.bounds[0], [-box[axis] / 2, box[axis] / 2]];
    return piece(
      { id: `opening ${name}`, label: `Opening ${name}` },
      { ...face, bounds },
      rectOf(opening),
      "none",
      (rect) => set({ ...s, openings: { ...openings, [name]: reopened(opening, rect) } }),
    );
  });
  const ground = pathFace(pose, ways, 0);
  const spots: Grip[] = [];
  if (!stretch && every !== undefined) {
    const course = (now: number): Course => ({
      turns: false,
      room: every,
      at: (d) => pathFace(pose, ways, offset).at(d, 0),
      value: (p) => pathFace(pose, ways, offset).next(p)[0],
      ways: [ground.ways(now).across, ground.ways(now).beside ?? Y],
    });
    const total = ground.bounds[0][1];
    spots.push(
      along(
        { id: "start", label: "The first one", look: "point", stays: "own" },
        course(start),
        start,
        [0, total],
        (d) => set({ ...s, start: fine(d) }),
      ),
    );
    if (start + every <= total) {
      spots.push(
        along(
          { id: "every", label: "How far it is from one to the next", look: "point", stays: "own" },
          course(start + every),
          start + every,
          [start + SMALLEST, total],
          (d) => set({ ...s, every: fine(d - start) }),
        ),
      );
    }
  }
  const [points, more] = [grips.filter(({ look }) => look !== "more"), grips.filter(({ look }) => look === "more")];
  return {
    grips: [...points, ...cut, ...skipped(ground, skip, (next) => set({ ...s, skip: next })), ...spots, ...more],
    lines,
  };
}

function roadGrips({ entry, pose }: Held, s: RoadSpec): Grips {
  const set = (next: RoadSpec): Entry => ({ ...(entry as { road: RoadSpec }), road: next });
  const { grips, lines } = pathGrips(pose, [s.from, s.to], false, ([from, to], now) => {
    const skip = shifted(s.skip, now);
    return set({ ...s, from, to, ...(skip ? { skip } : {}) });
  });
  const ways = stretchesOf([s.from, s.to]);
  const gaps = ways.length ? skipped(pathFace(pose, ways, 0), s.skip, (skip) => set({ ...s, skip })) : [];
  return { grips: [...grips.filter(({ look }) => look !== "more"), ...gaps], lines }; // a road has no corners
}

function gridGrips({ entry, pose }: Held, s: GridSpec): Grips {
  const set = (next: GridSpec): Entry => ({ ...(entry as { grid: GridSpec }), grid: next });
  const { origin, step, count } = s;
  const first = point({ id: "origin", label: "The first one" }, pose, [...origin, 0], [X, Y], ([x, y]) =>
    set({ ...s, origin: [x, y] }),
  );
  const axes = [X, Y].filter((_, i) => count[i] > 1);
  const spot: Vec3 = [origin[0] + (count[0] > 1 ? step[0] : 0), origin[1] + (count[1] > 1 ? step[1] : 0), 0];
  const next = point({ id: "step", label: "How far it is from one to the next" }, pose, spot, axes, ([x, y]) =>
    set({ ...s, step: [count[0] > 1 ? fine(x - origin[0]) : step[0], count[1] > 1 ? fine(y - origin[1]) : step[1]] }),
  );
  return { grips: axes.length ? [next, first] : [first], lines: [] };
}

function roomGrips({ entry, pose }: Held, s: RoomSpec): Grips {
  const { size, wall, height, doors } = s;
  const extentOf = ([x, y, z]: Vec3): Extent => [
    [-x / 2 - wall, x / 2 + wall],
    [-y / 2 - wall, y / 2 + wall],
    [0, z],
  ];
  const sizes: Vec3 = [...size, height];
  const extent = extentOf(sizes);
  const alongX = ({ wall: side }: DoorSpec): boolean => side === "n" || side === "s";
  /** Its doors fit in it: a wall is pulled in as far as those in the walls beside it, and its top as low as they are. */
  const least = (axis: number, way: number): number => {
    if (axis === 2) return Math.max(SMALLEST, ...doors.map((door) => door.height));
    const beside = doors.filter((door) => alongX(door) === (axis === 0));
    const ends = beside.map((door) => size[axis] / 2 - wall + way * door.at + door.width / 2);
    return Math.max(SMALLEST, Math.ceil(Math.max(...ends) * 1000 - 1e-6) / 1000);
  };
  const set = (next: RoomSpec, by: Vec3 = [0, 0, 0]): Entry => {
    const { position = [0, 0, 0], autoZ, ...turn } = entry as WorldObject;
    const own = rotate(quatOf(turn), rotate(about(Z, s.yaw), by)); // of its parent's frame
    const there = each(position, (v, i) => (i === 2 && autoZ ? v : moved(v, own[i])));
    return { ...(entry as { room: RoomSpec }), room: next, ...(by.some(Boolean) ? { position: there } : {}) };
  };
  const walls = sides({
    frame: pose,
    extent,
    sizes,
    shape: "free",
    least,
    set: (next, stays) => {
      // its middle goes elsewhere, and its doors stay where they are
      const by = minus(spotOf(extent, stays), spotOf(extentOf(next), stays));
      const [x, y, z] = next.map(fine);
      const kept = doors.map((door) => ({ ...door, at: moved(door.at, -by[alongX(door) ? 0 : 1]) }));
      return set({ ...s, size: [x, y], height: z, doors: kept }, by);
    },
  });
  const cut = doors.flatMap((door, i): Grip[] => {
    const inX = alongX(door);
    const [long, deep] = inX ? size : [size[1], size[0]];
    const off = ((deep + wall) / 2) * (door.wall === "n" || door.wall === "e" ? 1 : -1);
    const others = doors.filter((other) => other !== door && other.wall === door.wall);
    const ends: Vec2 = [-long / 2 - wall, long / 2 + wall];
    const face: Face = {
      at: (a, b) => inWorld(pose, inX ? [a, off, b] : [off, a, b]),
      next: (p) => {
        const own = inFrame(pose, p);
        return [own[inX ? 0 : 1], own[2]];
      },
      ways: () => ({ across: rotate(pose.q, inX ? X : Y), up: rotate(pose.q, Z) }),
      bounds: [
        [
          Math.max(ends[0], ...others.filter((it) => it.at < door.at).map((it) => it.at + it.width / 2)),
          Math.min(ends[1], ...others.filter((it) => it.at > door.at).map((it) => it.at - it.width / 2)),
        ],
        [0, height],
      ],
    };
    const rect: Rect = [
      [door.at - door.width / 2, door.at + door.width / 2],
      [0, door.height],
    ];
    return piece({ id: `door ${i}`, label: `Door ${i + 1}` }, face, rect, "foot", ([across, up]) => {
      const next: DoorSpec = { ...door, at: middleOf(across), width: lengthOf(across), height: lengthOf(up) };
      return set({ ...s, doors: doors.map((it, k) => (k === i ? next : it)) });
    });
  });
  return { grips: [...cut, ...walls], lines: [] };
}

// ------------------------------------------------------------------------------------------------------- a view

/** Where it is and what it looks at, each by itself, and in the middle both: that one first, for where the two are on one
 * another, as from above those of a view straight down, it stays one. */
function viewGrips({ frame, pose }: Held, v: WorldView): Grips {
  const [eye, target] = pointsOf(v);
  const way = minus(target, eye);
  const both = point({ id: "both", label: "All of the view" }, frame, eye, AXES, (p) => withPoints(v, p, add(p, way)));
  const half = rotate(frame.q, longer(way, 0.5));
  const [from, to] = [eye, target].map((p) => inWorld(frame, p));
  const corners = pictureOf(v).map((p) => inWorld(pose, p));
  return {
    grips: [
      besideIt(both, half),
      point({ id: "eye", label: "Where it is" }, frame, eye, AXES, (p) => withPoints(v, p, target)),
      point({ id: "look_at", label: "What it looks at" }, frame, target, AXES, (p) => withPoints(v, eye, p)),
    ],
    lines: [[from, to], ...corners.map((corner) => [from, corner]), [...corners, corners[0]]],
  };
}

// ------------------------------------------------------------------------------------ all of it moved, or turned

/** Something that stands somewhere, in the world: what it is given in, and where it is. */
export interface Stand {
  frame: Pose;
  pose: Pose;
  /** It only turns about the vertical, however that frame leans. */
  upright?: boolean;
}

export type Axis = "X" | "Y" | "Z";
const NAMED: readonly Axis[] = ["X", "Y", "Z"];
const TURNS = { X: "Turn about x (roll)", Y: "Turn about y (pitch)", Z: "Turn about z (yaw)" } as const;
const FACING = 0.5; // the sine of the angle between a ring and the line of sight from which on the pointer goes round it
const QUARTER = [0.22, 0.42] as const; // where the pieces of the planes are between the arrows, which are 1 long

/** The same grip a little beside where it is. */
const besideIt = <T>(grip: Grip<T>, by: Vec3): Grip<T> => ({
  ...grip,
  at: add(grip.at, by),
  pull: (to, step, keep) => grip.pull(minus(to, by), step, keep),
});

/** A grip that makes something else, of what it made. */
export const making = <T, U>(grip: Grip<T>, make: (made: T) => U): Grip<U> => ({
  ...grip,
  pull: (to, step, keep) => make(grip.pull(to, step, keep)),
  taken: (from) => making(grip.taken?.(from) ?? grip, make),
});

/** Moves it along some axes of its frame, on the grid there: those of its numbers change, and no others. */
function slider({ frame, pose }: Stand, axes: Axis[]): Grip<Pose> {
  const { p, q } = relative(frame, pose);
  const label = `Move along ${axes.map((axis) => axis.toLowerCase()).join(" and ")}`;
  const ways = axes.map((axis) => AXES[NAMED.indexOf(axis)]);
  return point({ id: `move ${axes.join("")}`, label }, frame, p, ways, (to) => compose(frame, { p: to, q }));
}

/** A ring about it, for one of the three angles that world.yaml has: it lies as the later ones leave it, and changes that
 * angle alone, in whole degrees. */
interface Ring {
  centre: Vec3;
  axle: Vec3;
  radius: number;
  now: number;
  turned: (angle: number) => Pose;
}

function ringOf({ frame, pose, upright }: Stand, axis: Axis, radius: number): Ring {
  const given = upright ? HERE : frame;
  const { p, q } = relative(given, pose);
  const turn = turnOf(q, 9);
  const angles: Vec3 = "rotation" in turn ? turn.rotation : [0, 0, turn.yaw];
  const i = NAMED.indexOf(axis);
  const later = quatOf({ rotation: each(angles, (v, k) => (k > i ? v : 0)) });
  return {
    centre: pose.p,
    axle: rotate(times(given.q, later), AXES[i]),
    radius,
    now: angles[i],
    turned: (angle) => compose(given, { p, q: quatOf({ rotation: each(angles, (v, k) => (k === i ? angle : v)) }) }),
  };
}

/** The way from the middle of a ring to the point of it next to `p`. */
function frontOf({ centre, axle }: Ring, p: Vec3): Vec3 {
  const to = beside(minus(p, centre), axle);
  if (Math.hypot(...to) > 1e-6) return unit(to);
  const [other] = [...AXES].sort((a, b) => Math.abs(dot(a, axle)) - Math.abs(dot(b, axle)));
  return unit(beside(other, axle));
}

/** It taken where a line of sight meets it. */
function takenAt(ring: Ring, named: Named, { from, way }: Sight): Grip<Pose> {
  const { centre, axle, radius, now, turned } = ring;
  const facing = dot(axle, way);
  let course: Course;
  if (Math.abs(facing) > FACING) {
    const there = add(from, longer(way, dot(axle, minus(centre, from)) / facing));
    course = round(centre, axle, longer(frontOf(ring, there), radius), now);
  } else {
    // seen from its edge there is no going round it: the front of it goes as far as the pointer
    const front = frontOf(ring, from);
    const there = add(centre, longer(front, radius));
    const across = cross(axle, front);
    const value = (to: Vec3) => now + ((dot(minus(to, there), across) / radius) * 180) / Math.PI;
    course = { turns: true, room: radius, at: () => there, value, ways: [across] };
  }
  return along(named, course, now, [-180, 180], turned);
}

/** What moves a thing, or what turns it, `size` m large and seen from `eye`. Arrows and planes go along the axes of the
 * frame it is given in, and each ring changes one angle: a pull never makes odd numbers of the others. */
export function moversOf(stand: Stand, how: "move" | "turn", size: number, eye: Vec3): Grip<Pose>[] {
  const { frame, pose, upright } = stand;
  if (how === "turn") {
    return NAMED.filter((axis) => axis === "Z" || !upright).map((axis): Grip<Pose> => {
      const ring = ringOf(stand, axis, size);
      const front = longer(frontOf(ring, eye), size);
      // the nearer half of it: the other one is behind the thing
      const line = Array.from({ length: 33 }, (_, i) =>
        add(ring.centre, rotate(about(ring.axle, (i / 32 - 0.5) * 180), front)),
      );
      const named: Named = { id: `turn ${axis}`, label: TURNS[axis], look: "ring" };
      const at = add(ring.centre, front);
      const way = unit(minus(at, eye));
      const taken = (from: Sight) => takenAt(ring, named, from);
      return { ...taken({ from: eye, way }), at, axis, line, taken };
    });
  }
  const ways = AXES.map((axis) => longer(rotate(frame.q, axis), size));
  const arrows = NAMED.map((axis, i): Grip<Pose> => {
    const grip = besideIt(slider(stand, [axis]), ways[i]);
    return { ...grip, look: "arrow", axis, line: [pose.p, grip.at] };
  });
  const sight = unit(minus(eye, pose.p));
  const planes = NAMED.flatMap((axis, i): Grip<Pose>[] => {
    if (Math.abs(dot(unit(ways[i]), sight)) < TOLD) return []; // its edge is all there is to be seen of it
    const [a, b] = [ways[(i + 1) % 3], ways[(i + 2) % 3]];
    const spot = (u: number, v: number) => add(longer(a, u), longer(b, v));
    const [near, far] = QUARTER;
    const corners = [spot(near, near), spot(far, near), spot(far, far), spot(near, far)];
    const own = slider(stand, [NAMED[(i + 1) % 3], NAMED[(i + 2) % 3]].sort());
    const middle = (near + far) / 2;
    const line = corners.map((corner) => add(pose.p, corner));
    return [{ ...besideIt(own, spot(middle, middle)), look: "plane", axis, line }];
  });
  return [...arrows, ...planes, slider(stand, [...NAMED])];
}

/** A part of an object as something that is moved and turned by itself, its joint at 0; and the object with the part put
 * elsewhere. */
export function partStand(held: Held, path: string): { stand: Stand; put: (to: Pose) => Entry } | undefined {
  const thing = held as Held & { entry: WorldObject };
  const o = objectAt({ [held.ref.name]: thing.entry }, path);
  if (!o || !held.assembly.frames[path]) return undefined;
  const site = new Site(thing, path, o);
  const { around, groups } = site;
  const own = { ...o, position: each(o.position, (v, i) => v * groups[i]) };
  const stand = { frame: around, pose: compose(around, poseOf(own)) };
  const put = (to: Pose): Entry => {
    const { p, q } = relative(around, to);
    const position = each(o.position, (v, i) => moved(v, p[i] / groups[i] - v));
    const { yaw: _yaw, rotation: _rotation, ...rest } = o;
    const isSo = Math.abs(quatOf(o).reduce((sum, v, i) => sum + v * q[i], 0)) > 1 - 1e-12;
    return site.with(isSo ? { ...o, position } : { ...rest, position, ...turnOf(q, 4) });
  };
  return { stand, put };
}

/** What of a thing can be taken, or, with `part`, of that part of an object. */
export function gripsOf(held: Held, part?: string): Grips {
  const { ref, entry } = held;
  if (ref.kind === "view") return viewGrips(held, entry as WorldView);
  if (ref.kind === "object") return objectGrips(held as Held & { entry: WorldObject }, part ?? ref.name);
  if ("along" in entry) return alongGrips(held, entry.along);
  if ("road" in entry) return roadGrips(held, entry.road);
  if ("grid" in entry) return gridGrips(held, entry.grid);
  if ("room" in entry) return roomGrips(held, entry.room);
  return { grips: [], lines: [] };
}
