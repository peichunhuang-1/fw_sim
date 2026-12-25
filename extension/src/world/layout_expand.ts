// Geometric expansion of `layout:` entries into plain objects, and of a whole world into what the simulators are told.

import { assetsByRef, listLibraries } from "../assets/store";
import { WorldError } from "../shared/errors";
import { compose, headingOf, HERE, type Pose, poseOf, roundVec, turnOf, upright } from "../shared/pose";
import {
  type AlongSpec,
  type DoorSpec,
  type GridSpec,
  type LayoutEntry,
  type LayoutItem,
  type RoadSpec,
  type RoomSpec,
  type Vec2,
  type Vec3,
  type World,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { type AssetInfo } from "./lint";
import { autoZ, Frames, rise, type Things } from "./tree";

const err = (msg: string) => new WorldError(msg);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const deg = (rad: number) => (rad * 180) / Math.PI;

/** Spots along a polyline every `every` m from `start`: [x, y, heading (rad), distance along]. */
export function spotsAlong(path: Vec2[], every: number, start: number, skip: Vec2[] = [], count = Infinity) {
  const out: [number, number, number, number][] = [];
  let base = 0;
  let d = start;
  for (let i = 0; i + 1 < path.length && out.length < count; i++) {
    const [x0, y0] = path[i];
    const [x1, y1] = path[i + 1];
    const len = Math.hypot(x1 - x0, y1 - y0);
    const h = Math.atan2(y1 - y0, x1 - x0);
    while (d <= base + len + 1e-9 && out.length < count) {
      const t = (d - base) / (len || 1);
      if (!skip.some(([a, b]) => d >= a - 1e-9 && d <= b + 1e-9))
        out.push([x0 + t * (x1 - x0), y0 + t * (y1 - y0), h, d]);
      d += every;
    }
    base += len;
  }
  return out;
}

function place(it: LayoutItem, x: number, y: number, yaw: number, assets: Map<string, AssetInfo>): WorldObject {
  const z = it.asset ? autoZ(assets.get(it.asset)) : (it.object?.position[2] ?? 0);
  const base: WorldObject = it.asset ? { asset: it.asset, position: [0, 0, 0] } : { ...(it.object as WorldObject) };
  return { ...base, position: [r3(x), r3(y), z], yaw: r3((((yaw % 360) + 540) % 360) - 180) };
}

function expandAlong(s: AlongSpec, assets: Map<string, AssetInfo>): Record<string, WorldObject> {
  const out: Record<string, WorldObject> = {};
  const spots = spotsAlong(s.path, s.every, s.start ?? s.every / 2, s.skip, s.count);
  const sides = s.both ? [1, -1] : [1];
  spots.forEach(([x, y, h], i) => {
    for (const side of sides) {
      const off = (s.offset ?? 0) * side;
      const px = x - Math.sin(h) * off;
      const py = y + Math.cos(h) * off;
      const yaw = deg(h) + (s.yaw ?? 0) + (side < 0 ? 180 : 0) + (s.spin ?? 0) * i;
      out[s.both ? `${side < 0 ? "b" : "a"}${i + 1}` : `n${i + 1}`] = place(s, px, py, yaw, assets);
    }
  });
  return out;
}

function expandRoad(s: RoadSpec, assets: Map<string, AssetInfo>, where: string): Record<string, WorldObject> {
  const len = s.length ?? assets.get(s.tile)?.bbox?.[0];
  if (!len) throw err(`${where}: the length of ${s.tile} is unknown (no bbox in its asset.yaml): give road.length`);
  const total = Math.hypot(s.to[0] - s.from[0], s.to[1] - s.from[1]);
  const n = Math.max(1, Math.round(total / len));
  return expandAlong(
    {
      asset: s.tile,
      path: [s.from, s.to],
      every: total / n,
      start: total / n / 2,
      count: n,
      skip: s.skip,
      yaw: s.yaw ?? 0,
    },
    assets,
  );
}

function expandGrid(s: GridSpec, assets: Map<string, AssetInfo>): Record<string, WorldObject> {
  const out: Record<string, WorldObject> = {};
  for (let j = 0; j < s.count[1]; j++) {
    for (let i = 0; i < s.count[0]; i++) {
      out[`r${j + 1}_c${i + 1}`] = place(
        s,
        s.origin[0] + i * s.step[0],
        s.origin[1] + j * s.step[1],
        s.yaw ?? 0,
        assets,
      );
    }
  }
  return out;
}

/** A room as boxes about its centre: walls outside its inside size, split around doors with a lintel above each. */
export function expandRoom(s: RoomSpec): Record<string, WorldObject> {
  const [ix, iy] = s.size;
  const t = s.wall;
  const color = s.color ?? [0.92, 0.9, 0.86];
  const out: Record<string, WorldObject> = {};
  if (s.floor !== false) {
    // 2 mm: its top at ground layer 0, so a rug (layer 1) shows over it
    out.floor = {
      box: [ix, iy, 0.002],
      position: [0, 0, 0.001],
      color: s.floor ?? [0.72, 0.56, 0.4],
      collision: "none",
    };
  }
  const walls: Record<DoorSpec["wall"], { along: "x" | "y"; c: number; len: number }> = {
    n: { along: "x", c: iy / 2 + t / 2, len: ix + 2 * t },
    s: { along: "x", c: -(iy / 2 + t / 2), len: ix + 2 * t },
    e: { along: "y", c: ix / 2 + t / 2, len: iy + 2 * t },
    w: { along: "y", c: -(ix / 2 + t / 2), len: iy + 2 * t },
  };
  for (const [side, wall] of Object.entries(walls) as [DoorSpec["wall"], (typeof walls)["n"]][]) {
    const doors = s.doors.filter((d) => d.wall === side).sort((a, b) => a.at - b.at);
    const cuts: Vec2[] = [];
    let from = -wall.len / 2;
    for (const d of doors) {
      const a = d.at - d.width / 2;
      const b = d.at + d.width / 2;
      if (a < from - 1e-9 || b > wall.len / 2 + 1e-9)
        throw err(
          `room door on wall ${side} at ${d.at} (width ${d.width}) does not fit in it, or overlaps another door`,
        );
      cuts.push([from, a]);
      from = b;
    }
    cuts.push([from, wall.len / 2]);
    const seg = (a: number, b: number, z0: number, z1: number): WorldObject => {
      const mid = (a + b) / 2;
      const l = b - a;
      return wall.along === "x"
        ? { box: [r3(l), t, r3(z1 - z0)], position: [r3(mid), r3(wall.c), r3((z0 + z1) / 2)], color }
        : { box: [t, r3(l), r3(z1 - z0)], position: [r3(wall.c), r3(mid), r3((z0 + z1) / 2)], color };
    };
    const pieces = cuts.filter(([a, b]) => b - a > 1e-6);
    pieces.forEach(([a, b], i) => {
      out[pieces.length === 1 ? `wall_${side}` : `wall_${side}_${i + 1}`] = seg(a, b, 0, s.height);
    });
    doors.forEach((d, i) => {
      if (d.height < s.height - 1e-6)
        out[`lintel_${side}_${i + 1}`] = seg(d.at - d.width / 2, d.at + d.width / 2, d.height, s.height);
    });
  }
  return out;
}

/** The objects one layout entry stands for, as a group about the world origin (a room: about its centre). */
export function expandLayoutEntry(e: LayoutEntry, assets: Map<string, AssetInfo>, where: string): WorldObject {
  if ("room" in e)
    return {
      group: expandRoom(e.room),
      position: [e.room.at[0], e.room.at[1], 0],
      ...(e.room.yaw ? { yaw: e.room.yaw } : {}),
    };
  if ("road" in e) return { group: expandRoad(e.road, assets, where), position: [0, 0, 0] };
  if ("along" in e) return { group: expandAlong(e.along, assets), position: [0, 0, 0] };
  return { group: expandGrid(e.grid, assets), position: [0, 0, 0] };
}

/** An object with the heights in its groups worked out: a part given as [x, y] stands on its group's base. */
function settled(o: WorldObject, assets: Map<string, AssetInfo>): WorldObject {
  if (!o.group) return o;
  const parts = Object.entries(o.group).map(([name, part]): [string, WorldObject] => {
    const { autoZ, ...rest } = settled(part, assets);
    const [x, y] = part.position;
    return [name, autoZ ? { ...rest, position: [x, y, rise(part, assets)] } : rest];
  });
  return { ...o, group: Object.fromEntries(parts) };
}

/** Everything of a world that can be a parent: its objects, and its layout's entries as the groups they stand for. */
export function thingsOf(w: Pick<World, "file" | "objects" | "layout">, assets: Map<string, AssetInfo>): Things {
  const things: Things = {};
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    if (name in w.objects) throw err(`${w.file}: layout.${name} and objects.${name}: one name for each`);
    const { position = [0, 0, 0], yaw, rotation, autoZ, parent, locked } = e;
    const own = settled(expandLayoutEntry(e, assets, `${w.file}: layout.${name}`), assets);
    const { p, q } = compose(poseOf({ position, yaw, rotation }), poseOf(own));
    things[name] = {
      group: own.group,
      position: roundVec(p, 6),
      ...turnOf(q, 6),
      ...(autoZ ? { autoZ } : {}),
      ...(parent ? { parent } : {}),
      ...(locked ? { locked } : {}),
    };
  }
  for (const [name, o] of Object.entries(w.objects)) things[name] = settled(o, assets);
  return things;
}

export const framesOf = (w: Pick<World, "file" | "objects" | "layout">, assets: Map<string, AssetInfo>): Frames =>
  new Frames(thingsOf(w, assets), assets, (name) => `${w.file}: ${name in w.objects ? "objects" : "layout"}.${name}`);

/** An object given by where it is in the world. */
export function putAt(o: WorldObject, { p, q }: Pose): WorldObject {
  const { yaw: _yaw, rotation: _rotation, ...rest } = o;
  return { ...rest, position: roundVec(p, 6), ...turnOf(q, 6) };
}

/** The world as the simulators have it: its layout turned into objects, every height worked out, and everything where it
 * is in the world. What is held by something that moves keeps its `parent`, and is given in the frame of that: the two
 * go together there. */
export function expandWorld(w: World, assets: Map<string, AssetInfo>, frames = framesOf(w, assets)): World {
  const { things } = frames;
  const objects = Object.entries(things).map(([name, o]): [string, WorldObject] => {
    const { parent, on: _on, autoZ: _autoZ, locked: _locked, ...rest } = o;
    const held = parent !== undefined && !frames.isFree(o) && frames.moves(parent);
    if (parent && !held) return [name, putAt(rest, frames.placed(name))];
    return [name, { ...rest, position: frames.position(name), ...(held ? { parent } : {}) }];
  });
  const robots = Object.entries(w.robots).map(([ns, r]): [string, WorldRobot] => {
    const { parent, locked: _locked, ...rest } = r;
    if (!parent) return [ns, rest];
    const { p, q } = upright(compose(frames.parentOf(r, `${w.file}: robots.${ns}`), poseOf(r)));
    return [ns, { ...rest, position: roundVec(p, 6), yaw: headingOf(turnOf(q, 6)) }];
  });
  const views = Object.entries(w.views).map(([name, v]): [string, WorldView] => {
    if ("follow" in v) return [name, v];
    const { parent, locked: _locked, ...rest } = v;
    if (!parent) return [name, rest];
    const frame = frames.parentOf(v, `${w.file}: views.${name}`);
    const at = (p: Vec3): Vec3 => roundVec(compose(frame, { p, q: HERE.q }).p, 6);
    return [name, { ...rest, position: at(v.position), look_at: at(v.look_at) }];
  });
  return {
    ...w,
    objects: Object.fromEntries(objects),
    robots: Object.fromEntries(robots),
    views: Object.fromEntries(views),
    layout: {},
  };
}

/** What lint and layout need of every installed asset (project scope wins over global). */
export function assetInfos(worldFolder: string | undefined, assetsRoot: string): Map<string, AssetInfo> {
  const out = new Map<string, AssetInfo>();
  for (const [ref, a] of assetsByRef(listLibraries(worldFolder, assetsRoot))) {
    out.set(ref, {
      bbox: a.manifest.bbox,
      placement: a.manifest.placement,
      surfaceHeight: a.manifest.surface_height,
      collision: a.manifest.collision,
      layer: a.manifest.layer,
      static: a.manifest.static,
    });
  }
  return out;
}
