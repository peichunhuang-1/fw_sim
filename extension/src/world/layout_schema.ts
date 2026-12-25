// Validation and parsing of `layout:` entries in world.yaml (road, along, room, grid).

import { ASSET_REF } from "../shared/constants";
import { WorldError } from "../shared/errors";
import {
  type DoorSpec,
  type LayoutEntry,
  type LayoutItem,
  type LayoutPlace,
  type Vec2,
  type WorldObject,
} from "../shared/types";
import { formatValue, isFiniteNumber, isPlainObject } from "../shared/validation";

const err = (msg: string) => new WorldError(msg);
const KINDS = ["road", "along", "room", "grid"] as const;
type LayoutKind = (typeof KINDS)[number];
type CheckObjectFn = (o: unknown, where: string) => WorldObject;
const PLACE = ["position", "yaw", "rotation", "parent", "locked"]; // beside the kind: where all of it is, and in whose frame

function vec2(v: unknown, where: string, positive = false): Vec2 {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(isFiniteNumber) || (positive && !v.every((x) => x > 0))) {
    throw err(`${where} must be [x, y]${positive ? " (> 0)" : ""} in metres, got ${formatValue(v)}`);
  }
  return [v[0], v[1]];
}

function num(v: unknown, where: string, dflt?: number, min = -Infinity): number {
  if (v === undefined && dflt !== undefined) return dflt;
  if (!isFiniteNumber(v) || v < min)
    throw err(`${where} must be a number${min > -Infinity ? ` ≥ ${min}` : ""}, got ${formatValue(v)}`);
  return v;
}

function ranges(v: unknown, where: string): Vec2[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw err(`${where} must be a list of [from, to] (m along the path)`);
  return v.map((r, i) => vec2(r, `${where}[${i}]`));
}

function colour(c: unknown, cw: string): [number, number, number] {
  if (!Array.isArray(c) || c.length !== 3 || !c.every((x) => isFiniteNumber(x) && x >= 0 && x <= 1))
    throw err(`${cw} must be [r, g, b] in [0, 1]`);
  return [c[0], c[1], c[2]];
}

function item(o: Record<string, unknown>, where: string, checkObject: CheckObjectFn): LayoutItem {
  if ("asset" in o === "object" in o) throw err(`${where}: give asset: <library>/<id> or object: { box: ..., ... }`);
  if ("asset" in o) {
    if (typeof o.asset !== "string" || !ASSET_REF.test(o.asset))
      throw err(`${where}.asset must be "<library>/<asset_id>", got ${formatValue(o.asset)}`);
    return { asset: o.asset };
  }
  return { object: checkObject({ position: [0, 0, 0], ...(o.object as object) }, `${where}.object`) };
}

function only(o: Record<string, unknown>, keys: string[], where: string): void {
  for (const k of Object.keys(o))
    if (!keys.includes(k)) throw err(`${where}: unknown key ${k} (known: ${keys.join(", ")})`);
}

function checkRoad(o: Record<string, unknown>, w: string): LayoutEntry {
  only(o, ["from", "to", "tile", "length", "skip", "yaw"], w);
  if (typeof o.tile !== "string" || !ASSET_REF.test(o.tile)) throw err(`${w}.tile must be "<library>/<asset_id>"`);
  return {
    road: {
      from: vec2(o.from, `${w}.from`),
      to: vec2(o.to, `${w}.to`),
      tile: o.tile,
      ...(o.length !== undefined ? { length: num(o.length, `${w}.length`, undefined, 0.01) } : {}),
      ...(o.skip !== undefined ? { skip: ranges(o.skip, `${w}.skip`) } : {}),
      ...(o.yaw !== undefined ? { yaw: num(o.yaw, `${w}.yaw`) } : {}),
    },
  };
}

function checkAlong(o: Record<string, unknown>, w: string, checkObject: CheckObjectFn): LayoutEntry {
  only(o, ["path", "every", "start", "count", "offset", "yaw", "both", "spin", "skip", "asset", "object"], w);
  if (!Array.isArray(o.path) || o.path.length < 2) throw err(`${w}.path must be at least two points [[x, y], ...]`);
  if (o.both !== undefined && typeof o.both !== "boolean") throw err(`${w}.both must be true or false`);
  return {
    along: {
      ...item(o, w, checkObject),
      path: o.path.map((p, i) => vec2(p, `${w}.path[${i}]`)),
      every: num(o.every, `${w}.every`, undefined, 0.01),
      ...(o.start !== undefined ? { start: num(o.start, `${w}.start`, undefined, 0) } : {}),
      ...(o.count !== undefined ? { count: num(o.count, `${w}.count`, undefined, 1) } : {}),
      ...(o.offset !== undefined ? { offset: num(o.offset, `${w}.offset`) } : {}),
      ...(o.yaw !== undefined ? { yaw: num(o.yaw, `${w}.yaw`) } : {}),
      ...(o.both ? { both: true } : {}),
      ...(o.spin !== undefined ? { spin: num(o.spin, `${w}.spin`) } : {}),
      ...(o.skip !== undefined ? { skip: ranges(o.skip, `${w}.skip`) } : {}),
    },
  };
}

function checkGrid(o: Record<string, unknown>, w: string, checkObject: CheckObjectFn): LayoutEntry {
  only(o, ["origin", "count", "step", "yaw", "asset", "object"], w);
  const c = vec2(o.count, `${w}.count`, true);
  if (!Number.isInteger(c[0]) || !Number.isInteger(c[1])) throw err(`${w}.count must be whole numbers [nx, ny]`);
  return {
    grid: {
      ...item(o, w, checkObject),
      origin: vec2(o.origin ?? [0, 0], `${w}.origin`),
      count: c,
      step: vec2(o.step, `${w}.step`),
      ...(o.yaw !== undefined ? { yaw: num(o.yaw, `${w}.yaw`) } : {}),
    },
  };
}

function checkRoom(o: Record<string, unknown>, w: string): LayoutEntry {
  only(o, ["size", "height", "wall", "at", "yaw", "color", "floor", "doors"], w);
  const doorsRaw = o.doors ?? [];
  if (!Array.isArray(doorsRaw)) throw err(`${w}.doors must be a list of { wall: n|s|e|w, at, width, height? }`);
  const doors = doorsRaw.map((d, i): DoorSpec => {
    const dw = `${w}.doors[${i}]`;
    if (!isPlainObject(d) || !["n", "s", "e", "w"].includes(d.wall as string))
      throw err(`${dw} must be { wall: n|s|e|w, at, width, height? }`);
    only(d, ["wall", "at", "width", "height"], dw);
    return {
      wall: d.wall as DoorSpec["wall"],
      at: num(d.at, `${dw}.at`, 0),
      width: num(d.width, `${dw}.width`, 0.9, 0.1),
      height: num(d.height, `${dw}.height`, 2.1, 0.1),
    };
  });
  return {
    room: {
      size: vec2(o.size, `${w}.size`, true),
      height: num(o.height, `${w}.height`, 2.5, 0.1),
      wall: num(o.wall, `${w}.wall`, 0.1, 0.01),
      at: vec2(o.at ?? [0, 0], `${w}.at`),
      yaw: num(o.yaw, `${w}.yaw`, 0),
      ...(o.color !== undefined ? { color: colour(o.color, `${w}.color`) } : {}),
      ...(o.floor === false
        ? { floor: false as const }
        : o.floor !== undefined
          ? { floor: colour(o.floor, `${w}.floor`) }
          : {}),
      doors,
    },
  };
}

/** One `layout:` entry, checked (checkWorld calls it; checkObject checks an `object:` template, checkPlace where all of
 * it is). */
export function checkLayoutEntry(
  v: unknown,
  where: string,
  checkObject: CheckObjectFn,
  checkPlace: (o: Record<string, unknown>, where: string) => LayoutPlace,
): LayoutEntry {
  const kinds = isPlainObject(v) ? Object.keys(v).filter((k) => !PLACE.includes(k)) : [];
  if (!isPlainObject(v) || kinds.length !== 1 || !KINDS.includes(kinds[0] as LayoutKind)) {
    throw err(
      `${where} must be one of { road: ... }, { along: ... }, { room: ... }, { grid: ... } (and ${PLACE.join(", ")} of all of it)`,
    );
  }
  const kind = kinds[0] as LayoutKind;
  const o = v[kind];
  const w = `${where}.${kind}`;
  if (!isPlainObject(o)) throw err(`${w} must be a map`);
  const place = checkPlace(v, where);
  if (kind === "road") return { ...checkRoad(o, w), ...place };
  if (kind === "along") return { ...checkAlong(o, w, checkObject), ...place };
  if (kind === "grid") return { ...checkGrid(o, w, checkObject), ...place };
  return { ...checkRoom(o, w), ...place };
}
