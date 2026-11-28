// world.yaml (fw_world: 1): the world a folder describes, which fw_sim builds in Isaac Sim. Only the extension reads
// and writes it: the world server gets it as JSON (wire(), world/fw_world/protocol.py world_spec). The robots in it
// come from the robots root (fwSim.robotsRoot) by their robot.yaml's name: robots are robots, the world is the world.
// Nothing here imports vscode (the unit tests run it: test/world_file.test.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { Document, isMap, parse, parseDocument, YAMLMap } from "yaml";
import { NAME, ROBOT_NAME_RULE } from "./robot_yaml";

export const FW_WORLD = 1;
export const WORLD_FILE = "world.yaml";
/** The world's default WGS84 point of its (0, 0, 0); the world's own default (protocol.GEO_ORIGIN) is the same
 *  (tests/fixtures/contract.yaml). */
export const GEO_ORIGIN = { lat: 47.3977, lon: 8.5456, alt: 488.0 };
export const PHYSICS_DT = 0.002;
const NAME_RULE = "a name uses only a-z, 0-9 and _";
const KEYS = ["fw_world", "name", "physics_dt", "geo_origin", "ground", "light", "objects", "robots"];

export type Vec3 = [number, number, number];
export interface WorldObject { box: Vec3; position: Vec3 }
export interface WorldRobot { robot: string; position: Vec3; yaw: number }
export interface World {
  file: string; // absolute
  folder: string; // the world's folder: the file's
  name: string;
  physicsDt: number;
  geoOrigin: { lat: number; lon: number; alt: number };
  ground: boolean;
  light: number; // the dome light's intensity
  objects: Record<string, WorldObject>; // static boxes that collide
  robots: Record<string, WorldRobot>; // instance name (its ROS namespace) -> which robot, where
}

export class WorldError extends Error {}

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const show = (x: unknown) => JSON.stringify(x);

function vec(v: unknown, where: string, positive = false): Vec3 {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(num) || (positive && v.some((x) => x <= 0))) {
    throw new WorldError(`${where} must be [x, y, z]${positive ? ", each above 0" : ""} in metres, got ${show(v)}`);
  }
  return [v[0], v[1], v[2]];
}

function names<T>(d: Record<string, unknown>, key: string, file: string, rule: string): Record<string, T> {
  const m = d[key] ?? {};
  if (typeof m !== "object" || Array.isArray(m) || m === null) throw new WorldError(`${file}: ${key} must be a map (name: ...)`);
  for (const k of Object.keys(m)) if (!NAME.test(k)) throw new WorldError(`${file}: ${key}.${k}: ${rule}`);
  return m as Record<string, T>;
}

/** world.yaml's content, checked; `file` names it in the messages and is where it lives. */
export function checkWorld(d: unknown, file: string): World {
  if (typeof d !== "object" || d === null || Array.isArray(d)) throw new WorldError(`${file}: not a map (fw_world: ${FW_WORLD}, ...)`);
  const w = d as Record<string, unknown>;
  if (w.fw_world !== FW_WORLD) throw new WorldError(`${file}: fw_world: ${FW_WORLD} is required (got ${show(w.fw_world)})`);
  for (const k of Object.keys(w)) if (!KEYS.includes(k)) throw new WorldError(`${file}: unknown key ${k} (known: ${KEYS.join(", ")})`);
  const folder = path.dirname(path.resolve(file));
  const name = w.name ?? path.basename(folder);
  if (typeof name !== "string" || !name) throw new WorldError(`${file}: name must be text, got ${show(name)}`);
  const dt = w.physics_dt ?? PHYSICS_DT;
  if (!num(dt) || dt <= 0) throw new WorldError(`${file}: physics_dt must be a number of seconds above 0, got ${show(dt)}`);
  const g = { ...GEO_ORIGIN, ...((w.geo_origin ?? {}) as object) } as Record<string, unknown>;
  if (!num(g.lat) || !num(g.lon) || !num(g.alt) || Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180) {
    throw new WorldError(`${file}: geo_origin must be { lat in [-90, 90], lon in [-180, 180], alt in m }, got ${show(w.geo_origin)}`);
  }
  const ground = w.ground ?? true;
  if (typeof ground !== "boolean") throw new WorldError(`${file}: ground must be true or false, got ${show(ground)}`);
  const light = w.light ?? 1000;
  if (!num(light) || light < 0) throw new WorldError(`${file}: light (the dome light's intensity) must be a number of at least 0, got ${show(light)}`);
  const objects: Record<string, WorldObject> = {};
  for (const [n, o] of Object.entries(names<Record<string, unknown>>(w, "objects", file, NAME_RULE))) {
    if (typeof o !== "object" || o === null || !("box" in o)) throw new WorldError(`${file}: objects.${n} must be { box: [x, y, z], position: [x, y, z] }`);
    objects[n] = { box: vec(o.box, `${file}: objects.${n}.box`, true), position: vec(o.position ?? [0, 0, 0], `${file}: objects.${n}.position`) };
  }
  const robots: Record<string, WorldRobot> = {};
  for (const [ns, r] of Object.entries(names<Record<string, unknown>>(w, "robots", file, ROBOT_NAME_RULE))) {
    if (typeof r !== "object" || r === null || typeof r.robot !== "string" || !NAME.test(r.robot)) {
      throw new WorldError(`${file}: robots.${ns} must be { robot: <its robot.yaml's name>, position: [x, y, z], yaw: <degrees> }`);
    }
    const yaw = r.yaw ?? 0;
    if (!num(yaw)) throw new WorldError(`${file}: robots.${ns}.yaw must be a number of degrees, got ${show(yaw)}`);
    robots[ns] = { robot: r.robot, position: vec(r.position ?? [0, 0, 0], `${file}: robots.${ns}.position`), yaw };
  }
  return { file: path.resolve(file), folder, name, physicsDt: dt, geoOrigin: { lat: g.lat, lon: g.lon, alt: g.alt }, ground, light, objects, robots };
}

export function loadWorld(file: string): World {
  let d: unknown;
  try {
    d = parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new WorldError(`${file}: ${(e as Error).message}`);
  }
  return checkWorld(d, file);
}

/** Which world a window has: the world.yaml at the root of its folders. One: that one (or the one chosen when several
 *  have one); none, or several and none chosen: why not. */
export function locateWorld(folders: string[], chosen?: string): { file?: string; candidates: string[]; problem?: string } {
  const candidates = folders.map((f) => path.join(f, WORLD_FILE)).filter((f) => fs.existsSync(f));
  if (chosen && candidates.includes(chosen)) return { file: chosen, candidates };
  if (candidates.length === 1) return { file: candidates[0], candidates };
  if (!folders.length) return { candidates, problem: "no folder is open: a world is a folder with world.yaml at its root (open it, or create one)" };
  if (!candidates.length) return { candidates, problem: `no world.yaml in ${folders.join(", ")}: create a default world here, or open the folder of one` };
  return { candidates, problem: `several folders have a world.yaml (${candidates.join(", ")}): pick one` };
}

/** A new world.yaml, every key written out with its default. */
export function defaultWorldText(name: string): string {
  return `# fw sim world (fw_world: 1): what fw_sim builds in Isaac Sim. Edit it while the world is stopped or paused;
# an edit while it runs waits for the next pause. Robots come from the robots root (fwSim.robotsRoot), by their
# robot.yaml's name: import them from the Robots view, which writes them here.
fw_world: 1
name: ${name}
physics_dt: 0.002           # s, one physics step (fw's shortest period must not be shorter)
geo_origin: { lat: ${GEO_ORIGIN.lat}, lon: ${GEO_ORIGIN.lon}, alt: ${GEO_ORIGIN.alt} }   # where the world's (0, 0, 0) is on Earth (gps)
ground: true                # a ground plane at z = 0
light: 1000                 # the dome light's intensity
objects:                    # static boxes that collide: <name>: { box: [x, y, z] (size, m), position: [x, y, z] (centre) }
robots:                     # <instance>: { robot: <robot.yaml's name>, position: [x, y, z], yaw: <degrees> }
`;
}

/** What the world server builds (its FW_SIM_WORLD, JSON): robot.yaml as the world reads it, robotYaml(robot name). */
export function wire(w: World, robotYaml: (robot: string) => string): Record<string, unknown> {
  return {
    fw_world: FW_WORLD, name: w.name, physics_dt: w.physicsDt, geo_origin: w.geoOrigin, ground: w.ground, light: w.light,
    objects: w.objects,
    robots: Object.fromEntries(Object.entries(w.robots).map(([ns, r]) => [ns, { robot_yaml: robotYaml(r.robot), position: r.position, yaw: r.yaw }])),
  };
}

/** A free spot for a new robot: on the y axis, 1 m apart, the first y no robot of the world stands at. */
export function freeSpot(w: World): Vec3 {
  const taken = new Set(Object.values(w.robots).map((r) => `${r.position[0]},${r.position[1]}`));
  let y = 0;
  while (taken.has(`0,${y}`)) y++;
  return [0, y, 0];
}

function section(doc: Document, key: string): YAMLMap {
  let m = doc.get(key);
  if (!isMap(m)) {
    m = new YAMLMap();
    doc.set(key, m); // an empty `robots:` (null) becomes a block map; its comment stays on the key
  }
  return m as YAMLMap;
}

/** Writes one entry of `robots` or `objects` (undefined: removes it), keeping the rest of the file and its comments. */
export function setEntry(file: string, key: "robots" | "objects", name: string, entry: WorldRobot | WorldObject | undefined): void {
  const doc = parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);
  const m = section(doc, key);
  if (entry === undefined) {
    m.delete(name);
  } else {
    const node = doc.createNode(entry);
    node.flow = true; // r1: { robot: rover, position: [0, 0, 0], yaw: 0 }
    m.set(name, node);
  }
  checkWorld(doc.toJS(), file); // never writes a world it would refuse
  fs.writeFileSync(file, doc.toString());
}
