// WorldIR compilation, object wire resolution, change-key fingerprinting, and robot spot allocation.

import { piecesOf } from "../shared/openings";
import {
  type CollisionMode,
  type Opening,
  type Placed,
  type Vec3,
  type World,
  type WorldIR,
  type WorldObject,
} from "../shared/types";

/** Resolves an object tree for WorldIR wire serialization (translating `asset:` and relative `file:` paths). */
export function resolveObjectForWire(
  obj: WorldObject,
  resolveAsset?: (ref: string) => { file: string; collision?: CollisionMode; static?: boolean; mass?: number },
  resolveFile?: (relOrAbs: string) => string,
): WorldObject {
  if (obj.group) {
    const { gaps: _gaps, ...rest } = obj;
    const group: Record<string, WorldObject> = {};
    for (const [k, child] of Object.entries(obj.group)) {
      group[k] = resolveObjectForWire(child, resolveAsset, resolveFile);
    }
    return { ...rest, group };
  }
  if (obj.box && obj.openings) return inPieces(obj.box, obj.openings, obj);
  if (obj.asset && resolveAsset) {
    const resolved = resolveAsset(obj.asset);
    const out: WorldObject = {
      ...obj,
      file: resolved.file,
      ...(obj.collision === undefined && resolved.collision !== undefined ? { collision: resolved.collision } : {}),
      ...(obj.static === undefined && !obj.joint && resolved.static !== undefined ? { static: resolved.static } : {}),
      ...(obj.mass === undefined && resolved.mass !== undefined ? { mass: resolved.mass } : {}),
    };
    delete out.asset;
    return out;
  }
  if (obj.file && resolveFile) {
    return { ...obj, file: resolveFile(obj.file) };
  }
  return obj;
}

/** A box with openings as the group of what is left of it, which weighs as much together. */
function inPieces(whole: Vec3, openings: Record<string, Opening>, o: WorldObject): WorldObject {
  const { box: _box, openings: _openings, color, collision, mass, ...rest } = o;
  const pieces = piecesOf(whole, openings);
  const volume = ([x, y, z]: Vec3): number => x * y * z;
  const all = pieces.reduce((sum, { size }) => sum + volume(size), 0);
  const group = pieces.map(({ at, size }, i): [string, WorldObject] => {
    const own = mass === undefined ? {} : { mass: (mass * volume(size)) / all };
    const same = { ...(color ? { color } : {}), ...(collision === undefined ? {} : { collision }) };
    return [`p${i + 1}`, { box: size, position: at, ...same, ...own }];
  });
  return { ...rest, group: Object.fromEntries(group) };
}

/** A world as the simulators have it (expandWorld), and what the world server is told of it. */
export interface Compiled {
  world: World;
  ir: WorldIR;
}

/** What the world server builds (its FW_SIM_WORLD, JSON) of an expanded world (expandWorld): robot.yaml and asset/file
 * paths resolved for the runtime. */
export function wire(
  w: World,
  robotYaml: (robot: string) => string,
  resolveAsset?: (ref: string) => { file: string; collision?: CollisionMode; static?: boolean; mass?: number },
  resolveFile?: (relOrAbs: string) => string,
): WorldIR {
  const objects = Object.fromEntries(
    Object.entries(w.objects).map(([name, obj]) => [name, resolveObjectForWire(obj, resolveAsset, resolveFile)]),
  );
  return {
    fw_world: w.version,
    name: w.name,
    physics_dt: w.physicsDt,
    geo_origin: w.geoOrigin,
    ground: w.ground,
    light: w.light,
    objects,
    views: w.views,
    robots: Object.fromEntries(
      Object.entries(w.robots).map(([ns, r]) => [
        ns,
        { robot_yaml: robotYaml(r.robot), position: r.position, yaw: r.yaw },
      ]),
    ),
  };
}

/** What of a world a running world has to be told of at a pause (or a restart): all but its views, and what the World
 * Editor keeps there for itself. */
export function worldKey(w: World): string {
  const told = (all: Record<string, Placed> = {}) =>
    Object.entries(all).map(([name, { locked: _locked, ...rest }]) => [name, rest]);
  return JSON.stringify([
    w.version,
    w.name,
    w.physicsDt,
    w.geoOrigin,
    w.ground,
    w.light,
    ...[w.objects, w.robots, w.layout].map(told),
  ]);
}

/** A free spot for a new robot: on the y axis, 1 m apart, the first y no robot of the world stands at. */
export function freeSpot(w: World): Vec3 {
  const taken = new Set(Object.values(w.robots).map((r) => `${r.position[0]},${r.position[1]}`));
  let y = 0;
  while (taken.has(`0,${y}`)) y++;
  return [0, y, 0];
}
