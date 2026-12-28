// Geometric expansion of `layout:` entries into plain objects, and of a whole world into what the simulators are told.

import { assemble, extentOf, forAllIn, sizeOf } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { roundNum } from "../shared/format";
import { cut, faceOf, piecesOf, type Rect, THROUGH, voidOf } from "../shared/openings";
import { LAYOUT } from "../shared/params";
import {
  compose,
  headingOf,
  HERE,
  type Pose,
  poseOf,
  relative,
  roundVec,
  samePose,
  turnOf,
  upright,
} from "../shared/pose";
import { sizedBy } from "../shared/sizes";
import {
  type AlongSpec,
  type AssetInfo,
  type Gap,
  type GridSpec,
  type LayoutEntry,
  type LayoutItem,
  type Opening,
  type RoadSpec,
  type RoomSpec,
  type Vec2,
  type Vec3,
  type World,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { mitre, pointOn, type Stretch, stretchesOf, wayAt } from "../shared/ways";
import { assetProblems, itemOf, writtenOut } from "./made_of";
import { alone, Frames, rise, type Things } from "./tree";

type Assets = Map<string, AssetInfo>;
/** What an entry stands for, by the names it gives: things, and openings in them. */
interface Made {
  group: Record<string, WorldObject>;
  gaps: Record<string, Gap>;
}

const err = (msg: string) => new WorldError(msg);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const deg = (rad: number) => (rad * 180) / Math.PI;

/** Spots along a path every `every` m from `start`: how far along it each is, and on which stretch. */
export function spotsAlong(ways: Stretch[], every: number, start: number, skip: Vec2[] = [], count = Infinity) {
  const out: { d: number; way: Stretch }[] = [];
  let d = start;
  for (const way of ways) {
    for (; d <= way.to + 1e-9 && out.length < count; d += every) {
      if (!skip.some(([a, b]) => d >= a - 1e-9 && d <= b + 1e-9)) out.push({ d, way });
    }
  }
  return out;
}

const around = (degrees: number): number => r3((((degrees % 360) + 540) % 360) - 180);

/** What stands at the spots of an entry, by itself: an asset with its base where that belongs. */
function standing(item: LayoutItem, assets: Assets): WorldObject {
  const o = writtenOut(itemOf(item), assets);
  return item.object ? o : { ...o, position: [0, 0, rise(o, assets)] };
}

/** It at one of the spots, turned by `yaw` there. */
function place(o: WorldObject, [x, y]: Vec2, yaw: number): WorldObject {
  const [roll, pitch, own] = o.rotation ?? [0, 0, o.yaw ?? 0];
  const turn = o.rotation ? { rotation: [roll, pitch, around(own + yaw)] as Vec3 } : { yaw: around(own + yaw) };
  return { ...o, position: [r3(x), r3(y), o.position[2]], ...turn };
}

function expandAlong(s: AlongSpec, assets: Assets, where: string): Made {
  const ways = stretchesOf(s.path, s.closed);
  const o = standing(s, assets);
  const group: Made["group"] = {};
  for (const side of s.both ? [1, -1] : [1]) {
    const letter = s.both ? (side < 0 ? "b" : "a") : "n";
    const items = s.stretch ? stretched(s, o, ways, side, assets, where) : repeated(s, o, ways, side);
    for (const [i, item] of items.entries()) if (item) group[`${letter}${i + 1}`] = item;
  }
  return { group, gaps: gapsAlong(s, o, ways, assets) };
}

/** The items at the spots of a path; `side`: -1 to the right of it, turned round. */
function repeated(s: AlongSpec, o: WorldObject, ways: Stretch[], side: number): WorldObject[] {
  const { every = 1, start = every / 2, offset = 0, yaw = 0, spin = 0 } = s;
  const again = s.closed ? start + (ways.at(-1)?.to ?? 0) - 1e-9 : Infinity; // all the way round, where the first one is
  return spotsAlong(ways, every, start, s.skip, s.count)
    .filter(({ d }) => d < again)
    .map(({ d, way }, i) => {
      const turn = deg(way.heading) + yaw + (side < 0 ? 180 : 0) + spin * i;
      return place(o, pointOn(way, d, offset * side), turn);
    });
}

/** What fills a path: one item from point to point, or several of about `every` in a row, each as long as its place and
 * without the openings there; undefined: nothing is left of it. */
function stretched(
  s: AlongSpec,
  o: WorldObject,
  ways: Stretch[],
  side: number,
  assets: Assets,
  where: string,
): (WorldObject | undefined)[] {
  const { xs, ys } = reachOf(place(o, [0, 0], 0), assets) ?? { xs: [0, 0], ys: [0, 0] };
  const [length, middle] = [xs[1] - xs[0], (xs[0] + xs[1]) / 2];
  if (length < 1e-6) throw err(`${where}: a model of unknown length (no bbox in its asset.yaml) cannot be stretched`);
  const offset = (s.offset ?? 0) * side;
  const [low, high] = side > 0 ? ys : [-ys[1], -ys[0]];
  const wide: Vec2 = [0, 1]; // of the path as a band: all of its width
  const skip = (s.skip ?? []).map((range): Rect => [range, wide]);
  return ways.flatMap((way) => {
    const n = Math.max(1, Math.round((way.to - way.from) / (s.every ?? Infinity)));
    const edge = (i: number): number => (i === n ? way.to : way.from + ((way.to - way.from) * i) / n);
    const [first, last] = way.turns.map((turn) => (turn === undefined ? 0 : mitre(turn, offset + low, offset + high)));
    const places = Array.from({ length: n }, (_, i) => cut([[edge(i), edge(i + 1)], wide], skip)).flat();
    return places.map(([[a, b]]) => {
      const [from, to] = [a === way.from ? a - first : a, b === way.to ? b + last : b];
      if (to - from < 1e-6) return undefined;
      const [by, at] = [(to - from) / length, (from + to) / 2];
      const spot = pointOn(way, at - side * by * middle, offset);
      const item = sizedBy(place(o, spot, deg(way.heading) + (side < 0 ? 180 : 0)), [by, 1, 1]);
      return withoutOpenings(item, s.openings, [from, to], (d) => side * (d - at));
    });
  });
}

/** A box on a path with those of the path's openings that are in its place; `own`: where a point of the path is along the
 * box, from its middle. */
function withoutOpenings(
  item: WorldObject,
  openings: AlongSpec["openings"],
  [from, to]: Vec2,
  own: (d: number) => number,
): WorldObject | undefined {
  const { box } = item;
  const here = Object.entries(openings ?? {}).flatMap(([name, opening]): [string, Opening][] => {
    const { at: [d, up] = [0, 0], size } = opening;
    if (!box || d + size[0] / 2 < from + 1e-6 || d - size[0] / 2 > to - 1e-6) return [];
    return [[name, { at: [roundNum(own(d), 4), up], size, through: throughAcross(box, opening) }]];
  });
  if (!box || !here.length) return item;
  const cutOut = { ...item.openings, ...Object.fromEntries(here) };
  return piecesOf(box, cutOut).length ? { ...item, openings: cutOut } : undefined;
}

/** Which way an opening goes through a box that is on a path: never along that, however short the box is. */
const throughAcross = ([, y, z]: Vec3, opening: Opening) => THROUGH[faceOf([Infinity, y, z], opening)[2]];

/** Where the openings of a path are, on its left side if it has two; one that is beyond its end goes straight on there. */
function gapsAlong(s: AlongSpec, o: WorldObject, ways: Stretch[], assets: Assets): Made["gaps"] {
  const gaps = Object.entries(s.openings ?? {}).flatMap(([name, opening]): [string, Gap][] => {
    const [d = 0] = opening.at ?? [];
    const way = wayAt(ways, d);
    const { box } = o;
    if (!way || !box) return [];
    const there = place(o, pointOn(way, d, s.offset), deg(way.heading));
    if (there.autoZ) there.position[2] = rise(there, assets);
    const { at, size } = voidOf([Infinity, box[1], box[2]], { ...opening, through: throughAcross(box, opening) });
    const { p, q } = compose(poseOf(there), { p: [0, at[1], at[2]], q: HERE.q });
    return [[name, { position: roundVec(p, 4), ...turnOf(q, 3), size }]];
  });
  return Object.fromEntries(gaps);
}

function expandRoad(s: RoadSpec, assets: Assets, where: string): Made {
  const len = s.length ?? assets.get(s.tile)?.bbox?.[0];
  if (!len) throw err(`${where}: the length of ${s.tile} is unknown (no bbox in its asset.yaml): give road.length`);
  const total = Math.hypot(s.to[0] - s.from[0], s.to[1] - s.from[1]);
  const n = Math.max(1, Math.round(total / len));
  const every = total / n;
  const { tile: asset, skip, yaw } = s;
  return expandAlong({ asset, path: [s.from, s.to], every, start: every / 2, count: n, skip, yaw }, assets, where);
}

function expandGrid(s: GridSpec, assets: Assets): Made {
  const o = standing(s, assets);
  const group: Made["group"] = {};
  for (let j = 0; j < s.count[1]; j++) {
    for (let i = 0; i < s.count[0]; i++) {
      const spot: Vec2 = [s.origin[0] + i * s.step[0], s.origin[1] + j * s.step[1]];
      group[`r${j + 1}_c${i + 1}`] = place(o, spot, s.yaw ?? 0);
    }
  }
  return { group, gaps: {} };
}

/** A room as boxes about its centre: walls outside its inside size, cut by its doors, with a lintel above each. */
export function expandRoom(s: RoomSpec): Made {
  const [ix, iy] = s.size;
  const t = s.wall;
  const color = s.color ?? LAYOUT.room.color.unset;
  const out: Made = { group: {}, gaps: {} };
  if (s.floor !== false) {
    // 2 mm: its top at ground layer 0, so a rug (layer 1) shows over it
    out.group.floor = {
      box: [ix, iy, 0.002],
      position: [0, 0, 0.001],
      color: s.floor ?? LAYOUT.room.floor.unset,
      collision: "none",
    };
  }
  for (const side of ["n", "s", "e", "w"] as const) {
    const alongX = side === "n" || side === "s";
    const [long, deep] = alongX ? [ix, iy] : [iy, ix];
    const end = long / 2 + t;
    const beside = ((deep + t) / 2) * (side === "n" || side === "e" ? 1 : -1);
    const doors = s.doors.filter((d) => d.wall === side).sort((a, b) => a.at - b.at);
    const holes = doors.map(({ at, width, height }): Rect => [
      [at - width / 2, at + width / 2],
      [0, height],
    ]);
    holes.forEach(([[from, to]], i) => {
      if (from >= (i ? holes[i - 1][0][1] : -end) - 1e-9 && to <= end + 1e-9) return;
      const { at, width } = doors[i];
      throw err(`room door on wall ${side} at ${at} (width ${width}) does not fit in it, or overlaps another door`);
    });
    /** `v` m along the wall, at a height. */
    const at = (v: number, z: number): Vec3 => (alongX ? [r3(v), r3(beside), r3(z)] : [r3(beside), r3(v), r3(z)]);
    const piece = ([[from, to], [low, high]]: Rect): WorldObject => {
      const [length, height] = [r3(to - from), r3(high - low)];
      const box: Vec3 = alongX ? [length, t, height] : [t, length, height];
      return { box, position: at((from + to) / 2, (low + high) / 2), color };
    };
    const pieces = cut(
      [
        [-end, end],
        [0, s.height],
      ],
      holes,
    );
    const walls = pieces.filter(([, [low]]) => low === 0);
    walls.forEach((it, i) => (out.group[walls.length === 1 ? `wall_${side}` : `wall_${side}_${i + 1}`] = piece(it)));
    doors.forEach((door, i) => {
      const above = pieces.find(([[from, to], [low]]) => low > 0 && from < door.at && to > door.at);
      if (above) out.group[`lintel_${side}_${i + 1}`] = piece(above);
      const size: Vec3 = [door.width, t, door.height];
      out.gaps[`door_${side}_${i + 1}`] = { position: at(door.at, door.height / 2), yaw: alongX ? 0 : 90, size };
    });
  }
  return out;
}

/** The objects one layout entry stands for, as a group about the world origin (a room: about its centre). */
export function expandLayoutEntry(e: LayoutEntry, assets: Assets, where: string): WorldObject {
  if ("room" in e) return { ...expandRoom(e.room), position: [...e.room.at, 0], yaw: e.room.yaw };
  if ("road" in e) return { ...expandRoad(e.road, assets, where), position: [0, 0, 0] };
  if ("along" in e) return { ...expandAlong(e.along, assets, where), position: [0, 0, 0] };
  return { ...expandGrid(e.grid, assets), position: [0, 0, 0] };
}

/** An object with what its groups say for all that is in them said of each part, and with the heights in them worked out:
 * a part given as [x, y] stands on its group's base. */
function settled(o: WorldObject, assets: Assets): WorldObject {
  if (!o.group) return o;
  const parts = Object.entries(o.group).map(([name, part]): [string, WorldObject] => {
    const { autoZ, ...rest } = settled({ ...forAllIn(o), ...part }, assets);
    const [x, y] = part.position;
    return [name, autoZ ? { ...rest, position: [x, y, rise(part, assets)] } : rest];
  });
  return { ...o, group: Object.fromEntries(parts) };
}

/** How far a thing goes along its own x, y and z, all that is in it at its start (m); undefined: of none of it the size is
 * known. */
export function reachOf(o: WorldObject, assets: Assets): ReturnType<typeof extentOf> | undefined {
  const size = (part: WorldObject) => sizeOf(part, (model) => assets.get(model.asset ?? "")?.bbox ?? [0, 0, 0]);
  const parts = assemble("", alone(settled(writtenOut(o, assets), assets)), size).parts.filter((it) =>
    it.size.some(Boolean),
  );
  return parts.length ? extentOf(parts, HERE) : undefined;
}

type Placeable = Pick<World, "file" | "objects" | "layout">;

/** A layout entry as the group it stands for. */
function groupOf(e: LayoutEntry, assets: Assets, where: string): WorldObject {
  const { position = [0, 0, 0], yaw, rotation, autoZ, parent, locked } = e;
  const own = settled(expandLayoutEntry(e, assets, where), assets);
  const { p, q } = compose(poseOf({ position, yaw, rotation }), poseOf(own));
  return {
    group: own.group,
    ...(Object.keys(own.gaps ?? {}).length ? { gaps: own.gaps } : {}),
    position: roundVec(p, 6),
    ...turnOf(q, 6),
    ...(autoZ ? { autoZ } : {}),
    ...(parent ? { parent } : {}),
    ...(locked ? { locked } : {}),
  };
}

/** Everything of a world that can be a parent: its objects, with what their assets are made of, and its layout's entries
 * as the groups they stand for. `lenient`: without an entry that does not work out. */
/** `lenient`: a layout entry that does not work out is left out, and why told to `leftOut`. */
export function thingsOf(w: Placeable, assets: Assets, lenient = false, leftOut?: Map<string, string>): Things {
  const things: Things = {};
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    if (name in w.objects) throw err(`${w.file}: layout.${name} and objects.${name}: one name for each`);
    try {
      things[name] = groupOf(e, assets, `${w.file}: layout.${name}`);
    } catch (error) {
      if (!lenient) throw error;
      leftOut?.set(name, error instanceof Error ? error.message : String(error));
    }
  }
  for (const [name, o] of Object.entries(w.objects)) things[name] = settled(writtenOut(o, assets), assets);
  return things;
}

export function framesOf(w: Placeable, assets: Assets, lenient = false, leftOut?: Map<string, string>): Frames {
  const where = (name: string) => `${w.file}: ${name in w.objects ? "objects" : "layout"}.${name}`;
  return new Frames(thingsOf(w, assets, lenient, leftOut), assets, where);
}

const placeOf = ({ p, q }: Pose) => ({ position: roundVec(p, 6), ...turnOf(q, 6) });

/** An object given by where it is in the world. */
function putAt(o: WorldObject, pose: Pose): WorldObject {
  const { yaw: _yaw, rotation: _rotation, ...rest } = o;
  return { ...rest, ...placeOf(pose) };
}

/** The world as the simulators have it: its layout turned into objects, every height worked out, and everything where it
 * is in the world. What is held by another thing keeps its `parent`, and is given in the frame of that: the two go
 * together there. So does a view of what moves; and a view's numbers stay as they are, with the `frame` they are in: the
 * mouse moves it in that. `wrong`: is told what is wrong with what the world says of its assets, which is left out then;
 * without it there is no such world. */
export function expandWorld(w: World, assets: Assets, wrong?: (name: string, message: string) => void): World {
  for (const { name, message } of assetProblems(w, assets)) {
    if (!wrong) throw err(message);
    wrong(name, message);
  }
  const frames = framesOf(w, assets);
  const objects = Object.entries(frames.things).map(([name, o]): [string, WorldObject] => {
    const { parent, on: _on, autoZ: _autoZ, locked: _locked, ...rest } = o;
    if (!parent) return [name, { ...rest, position: frames.position(name) }];
    if (!frames.isHeld(name)) return [name, putAt(rest, frames.placed(name))];
    const on = frames.solid(parent);
    if (on === parent) return [name, { ...rest, position: frames.position(name), parent }];
    // it hangs in an opening, of which the simulators do not know: there it is on what has that
    return [name, { ...putAt(rest, relative(frames.of(on, name), frames.placed(name))), parent: on }];
  });
  const robots = Object.entries(w.robots).map(([ns, r]): [string, WorldRobot] => {
    const { parent, locked: _locked, ...rest } = r;
    if (!parent) return [ns, rest];
    const { p, q } = upright(compose(frames.parentOf(r, `${w.file}: robots.${ns}`), poseOf(r)));
    return [ns, { ...rest, position: roundVec(p, 6), yaw: headingOf(turnOf(q, 6)) }];
  });
  const views = Object.entries(w.views).map(([name, v]): [string, WorldView] => {
    const { locked: _locked, ...own } = v;
    if ("follow" in own || !own.parent) return [name, own];
    const { parent, ...rest } = own;
    const where = `${w.file}: views.${name}`;
    const on = frames.moves(parent) ? frames.solid(parent) : undefined;
    const frame = relative(on ? frames.of(on, where) : HERE, frames.parentOf(own, where));
    return [
      name,
      { ...rest, ...(on ? { parent: on } : {}), ...(samePose(frame, HERE) ? {} : { frame: placeOf(frame) }) },
    ];
  });
  return {
    ...w,
    objects: Object.fromEntries(objects),
    robots: Object.fromEntries(robots),
    views: Object.fromEntries(views),
    layout: {},
  };
}
