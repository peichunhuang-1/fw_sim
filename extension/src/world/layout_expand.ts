// Geometric expansion of `layout:` entries and automatic heights (`autoZ`, `on:`) into plain objects.

import { listLibraries } from "../assets/store";
import { WorldError } from "../shared/errors";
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
} from "../shared/types";
import { type AssetInfo } from "./lint";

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

/** The height an asset's base goes to by its placement: the floor (0), or sunk so a flat ground piece's walking
 * surface (its surface_height: a road's asphalt, below its kerbs; else its top) is just above the floor, a few mm
 * per layer (roads over pavements over lawns, none at the same height). */
export function autoZ(a: AssetInfo | undefined): number {
  if (a?.placement === "ground" && a.bbox) return r3(0.002 * ((a.layer ?? 1) + 1) - (a.surfaceHeight ?? a.bbox[2]));
  return 0;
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

function topOfObject(o: WorldObject, z: number, assets: Map<string, AssetInfo>): number {
  if (o.asset) {
    const a = assets.get(o.asset);
    const s = o.scale?.[2] ?? 1;
    return z + (a?.surfaceHeight ?? a?.bbox?.[2] ?? 0) * s;
  }
  if (o.box) return z + o.box[2] / 2;
  if (o.cylinder) return z + o.cylinder.height / 2;
  if (o.sphere) return z + o.sphere.radius;
  return z;
}

function defaultAutoZ(o: WorldObject, assets: Map<string, AssetInfo>): number {
  if (o.asset) return autoZ(assets.get(o.asset));
  if (o.box) return o.box[2] / 2;
  if (o.cylinder) return o.cylinder.height / 2;
  if (o.sphere) return o.sphere.radius;
  return 0;
}

/** The world with its layout turned into objects and every automatic height worked out: what wire() sends. */
export function expandWorld(w: World, assets: Map<string, AssetInfo>): World {
  const objects: Record<string, WorldObject> = {};
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    if (name in w.objects) throw err(`${w.file}: layout.${name} and objects.${name}: one name for each`);
    objects[name] = expandLayoutEntry(e, assets, `${w.file}: layout.${name}`);
  }
  // objects in order: `on:` refers to one before it (or to a layout group's child as group/child)
  const tops = new Map<string, number>(); // name -> height of its top surface
  for (const [n, o] of Object.entries(objects)) {
    for (const [cn, c] of Object.entries(o.group ?? {})) tops.set(`${n}/${cn}`, topOfObject(c, c.position[2], assets));
  }
  for (const [n, o0] of Object.entries(w.objects)) {
    const o: WorldObject = { ...o0, position: [...o0.position] as Vec3 };
    if (o.on !== undefined) {
      const t = tops.get(o.on);
      if (t === undefined)
        throw err(
          `${w.file}: objects.${n}.on: no object ${o.on} before it (on: names an object listed above this one)`,
        );
      o.position[2] = r3(t);
    } else if (o.autoZ) {
      o.position[2] = defaultAutoZ(o, assets);
    }
    delete o.on;
    delete o.autoZ;
    objects[n] = o;
    tops.set(n, topOfObject(o, o.position[2], assets));
  }
  return { ...w, objects, layout: {} };
}

/** What lint and layout need of every installed asset (project scope wins over global). */
export function assetInfos(worldFolder: string | undefined, assetsRoot: string): Map<string, AssetInfo> {
  const out = new Map<string, AssetInfo>();
  for (const lib of [...listLibraries(worldFolder, assetsRoot)].reverse()) {
    for (const a of lib.assets) {
      out.set(a.ref, {
        bbox: a.manifest.bbox,
        placement: a.manifest.placement,
        surfaceHeight: a.manifest.surface_height,
        collision: a.manifest.collision,
        layer: a.manifest.layer,
      });
    }
  }
  return out;
}
