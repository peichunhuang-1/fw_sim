// robot.yaml (fw_robot: 1), checked the same way as world/fw_world/protocol.py's check_robot, so a
// bad file is reported when the folder is picked instead of after it is copied into the world.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

export const FW_ROBOT = 1;
export const NAME = /^[a-z0-9_]+$/;
const SENSOR_KINDS = ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps", "custom"];
const ACTUATOR_KINDS = ["joint_position", "joint_velocity", "joint_effort", "base_twist", "custom"];
const MODEL_SUFFIXES = [".urdf", ".usd", ".usda", ".usdc"];
// D10 hard rule 4: the units a hardware number may carry; "1" is no unit
export const UNITS = ["m", "cm", "mm", "rad", "deg", "s", "ms", "kg", "m/s", "rad/s", "rpm", "N", "N*m", "A", "V", "Hz", "1"];
const HW_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface HardwareEntry {
  value: number | boolean | string | number[];
  unit?: string;
  doc?: string;
}

export interface Entry {
  kind: string;
  [key: string]: unknown;
}

export interface Robot {
  name: string;
  file: string;  // absolute path of robot.yaml
  model: string; // absolute path of the model
  sensors: Record<string, Entry>;
  actuators: Record<string, Entry>;
  truth: string[];
  hardware?: Record<string, HardwareEntry>; // D10; absent: no section
}

export class RobotError extends Error {}

const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** A gps entry, as protocol.py's check_gps: rate required, noise {horizontal, vertical} >= 0, no origin. */
function checkGps(e: Entry, where: string) {
  if ("origin" in e) throw new RobotError(`${where}: a gps entry has no origin: the site is the world's (fwSim.geoOrigin, sent as geo_origin)`);
  if (e.rate === undefined || e.rate === null) throw new RobotError(`${where}: a gps entry needs rate: (Hz)`);
  const noise = e.noise ?? {};
  if (typeof noise !== "object" || Array.isArray(noise) || Object.keys(noise).some((k) => k !== "horizontal" && k !== "vertical")) {
    throw new RobotError(`${where}: noise is {horizontal, vertical} (sigma in m)`);
  }
  for (const [k, v] of Object.entries(noise)) {
    if (!isNumber(v) || v < 0) throw new RobotError(`${where}: noise.${k} must be a number >= 0 (sigma in m)`);
  }
}

/** robot.yaml's `hardware:` (D10), checked as world/fw_world/protocol.py's check_hardware does. */
export function checkHardware(section: unknown, file = "robot.yaml"): Record<string, HardwareEntry> {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    throw new RobotError(`${file}: hardware must be a map: name -> {value, unit, doc}`);
  }
  const out: Record<string, HardwareEntry> = {};
  for (const [n, e] of Object.entries(section as Record<string, unknown>)) {
    const where = `${file}: hardware.${n}`;
    if (!HW_NAME.test(n)) throw new RobotError(`${where}: a name is a letter or _ then letters, digits or _`);
    if (!e || typeof e !== "object" || Array.isArray(e) || !("value" in e)) throw new RobotError(`${where}: an entry is {value, unit, doc}`);
    const entry = e as Record<string, unknown>;
    const extra = Object.keys(entry).filter((k) => !["value", "unit", "doc"].includes(k)).sort();
    if (extra.length) throw new RobotError(`${where}: unknown key '${extra[0]}' (an entry has value, unit, doc)`);
    const v = entry.value;
    let unit = entry.unit;
    if (unit === 1) unit = "1"; // `unit: 1` is YAML's number 1: no unit
    if ("doc" in entry && typeof entry.doc !== "string") throw new RobotError(`${where}: doc is text`);
    if (isNumber(v) || (Array.isArray(v) && v.length && v.every(isNumber))) {
      if (unit === undefined || unit === null) throw new RobotError(`${where}: a number needs a unit, one of ${UNITS.join(" ")} (1: no unit)`);
      if (typeof unit !== "string" || !UNITS.includes(unit)) throw new RobotError(`${where}: unit '${String(unit)}' is not one of ${UNITS.join(" ")}`);
    } else if (typeof v === "boolean" || typeof v === "string") {
      if (unit !== undefined && unit !== null) throw new RobotError(`${where}: a ${typeof v === "boolean" ? "bool" : "string"} has no unit`);
    } else if (Array.isArray(v)) {
      throw new RobotError(`${where}: a list holds numbers only, at least one`);
    } else {
      throw new RobotError(`${where}: value must be a number, a bool, a string or a list of numbers`);
    }
    out[n] = { value: v as HardwareEntry["value"], ...(unit !== undefined && unit !== null ? { unit: unit as string } : {}),
      ...("doc" in entry ? { doc: entry.doc as string } : {}) };
  }
  return out;
}

export function checkRobot(doc: unknown, file = "robot.yaml"): Robot {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new RobotError(`${file}: expected a map at the top`);
  const d = doc as Record<string, unknown>;
  if (d.fw_robot !== FW_ROBOT) throw new RobotError(`${file}: fw_robot is ${JSON.stringify(d.fw_robot)}, this world reads fw_robot: ${FW_ROBOT}`);
  if (typeof d.name !== "string" || !NAME.test(d.name)) throw new RobotError(`${file}: name must be [a-z0-9_]+, got ${JSON.stringify(d.name)}`);
  if (typeof d.model !== "string" || !MODEL_SUFFIXES.some((s) => (d.model as string).toLowerCase().endsWith(s))) {
    throw new RobotError(`${file}: model must be a .urdf or .usd file, got ${JSON.stringify(d.model)}`);
  }
  const seen = new Set<string>();
  const entries = (key: string, kinds: string[]): Record<string, Entry> => {
    const section = d[key] ?? {};
    if (typeof section !== "object" || Array.isArray(section)) throw new RobotError(`${file}: ${key} must be a map`);
    const out: Record<string, Entry> = {};
    for (const [n, e] of Object.entries(section as Record<string, unknown>)) {
      const where = `${file}: ${key}.${n}`;
      if (!NAME.test(n)) throw new RobotError(`${where}: a name uses only [a-z0-9_]`);
      if (seen.has(n)) throw new RobotError(`${where}: the name is used twice`);
      seen.add(n);
      const entry = e as Entry;
      if (!entry || typeof entry !== "object" || !kinds.includes(entry.kind)) throw new RobotError(`${where}: kind must be one of ${kinds.join(", ")}`);
      if (entry.kind === "custom" && !entry.type) throw new RobotError(`${where}: a custom entry needs type:`);
      if (entry.kind.startsWith("joint") && !(Array.isArray(entry.joints) && entry.joints.length)) throw new RobotError(`${where}: a ${entry.kind} entry needs joints:`);
      const rate = entry.rate;
      if (rate !== undefined && rate !== null && !(typeof rate === "number" && rate > 0)) throw new RobotError(`${where}: rate must be a positive number of Hz`);
      if (entry.kind === "gps") checkGps(entry, where);
      out[n] = entry;
    }
    return out;
  };
  const sensors = entries("sensors", SENSOR_KINDS);
  const actuators = entries("actuators", ACTUATOR_KINDS);
  const truth = ((d.truth as unknown[]) ?? []).map(String);
  const hardware = d.hardware === undefined || d.hardware === null ? undefined : checkHardware(d.hardware, file);
  const abs = path.resolve(file);
  return { name: d.name, file: abs, model: path.resolve(path.dirname(abs), d.model as string), sensors, actuators, truth,
    ...(hardware ? { hardware } : {}) };
}

/** Reads `<folder>/robot.yaml` and checks it, including that its model file is there. */
export function loadRobotFolder(folder: string): Robot {
  const file = path.join(folder, "robot.yaml");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new RobotError(`${folder}: no robot.yaml at its root`);
  }
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (e) {
    throw new RobotError(`${file}: not YAML: ${(e as Error).message}`);
  }
  const robot = checkRobot(doc, file);
  if (!fs.existsSync(robot.model)) throw new RobotError(`${file}: model ${path.relative(folder, robot.model)} not found`);
  if (path.relative(folder, robot.model).startsWith("..")) {
    throw new RobotError(`${file}: model ${(doc as any).model} is outside the robot's folder; only the folder is copied into the world`);
  }
  return robot;
}

/** The first free instance name r1, r2, ... */
export function nextNs(used: Iterable<string>): string {
  const u = new Set(used);
  let k = 1;
  while (u.has(`r${k}`)) k++;
  return `r${k}`;
}
