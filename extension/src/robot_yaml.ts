// robot.yaml (fw_robot: 1), checked the same way as world/fw_world/protocol.py's check_robot, so a
// bad file is reported when the folder is picked, not when the world places it. Both run the cases of
// tests/fixtures/contract.yaml (test/robot_yaml.test.ts and tests/test_protocol.py).

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

export const FW_ROBOT = 1;
export const NAME = /^[a-z0-9_]+$/; // robot.yaml's name, its entries' names, instance names (sim-protocol.md)
// What a name that breaks NAME is told, in fw's words, so both windows say the same
export const ROBOT_NAME_RULE = "a robot's name uses only a-z, 0-9 and _"; // robot.yaml's name, an instance's name
export const NAME_RULE = "a name uses only a-z, 0-9 and _"; // a sensor's or an actuator's name
export const SENSOR_KINDS = ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps", "custom"];
export const ACTUATOR_KINDS = ["joint_position", "joint_velocity", "joint_effort", "base_twist", "custom"];
export const MODEL_SUFFIXES = [".urdf", ".usd", ".usda", ".usdc"];
// D10 hard rule 4: the units a hardware number may carry; "1" is no unit
export const UNITS = ["m", "cm", "mm", "rad", "deg", "s", "ms", "kg", "m/s", "rad/s", "rpm", "N", "N*m", "A", "V", "Hz", "1"];
export const HW_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The robots root in the world (and in fw's container): /robots/<name> is a robot on both sides (plan D10). */
export const ROBOTS_ROOT = "/robots";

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
  if ("origin" in e) throw new RobotError(`${where}: a gps entry has no origin: the site is the world's (world.yaml's geo_origin, sent as geo_origin)`);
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

const show = (x: unknown) => JSON.stringify(x === undefined ? null : x); // a value in a message, as protocol.py writes it

export function checkRobot(doc: unknown, file = "robot.yaml"): Robot {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new RobotError(`${file}: expected a map at the top`);
  const d = doc as Record<string, unknown>;
  if (d.fw_robot === undefined || d.fw_robot === null) throw new RobotError(`${file}: fw_robot is required (fw_robot: ${FW_ROBOT})`);
  if (d.fw_robot !== FW_ROBOT) throw new RobotError(`${file}: fw_robot is ${show(d.fw_robot)}, this world reads fw_robot: ${FW_ROBOT}`);
  if (d.name === undefined || d.name === null) throw new RobotError(`${file}: name is required: the robot's kind, e.g. name: rover`);
  if (typeof d.name !== "string" || !NAME.test(d.name)) {
    throw new RobotError(`${file}: name '${String(d.name)}': ${ROBOT_NAME_RULE} (its folder under ${ROBOTS_ROOT} is named so too)`);
  }
  if (typeof d.model !== "string" || !MODEL_SUFFIXES.some((s) => (d.model as string).toLowerCase().endsWith(s))) {
    throw new RobotError(`${file}: model must be a .urdf or .usd file, got ${show(d.model)}`);
  }
  const seen = new Set<string>();
  const entries = (key: string, kinds: string[]): Record<string, Entry> => {
    const section = d[key] ?? {};
    if (typeof section !== "object" || Array.isArray(section)) throw new RobotError(`${file}: ${key} must be a map: name -> {kind: ...}`);
    const out: Record<string, Entry> = {};
    for (const [n, e] of Object.entries(section as Record<string, unknown>)) {
      const where = `${file}: ${key}.${n}`;
      if (!NAME.test(n)) throw new RobotError(`${where}: ${NAME_RULE}`);
      if (seen.has(n)) throw new RobotError(`${where}: the name is used twice`);
      seen.add(n);
      const entry = e as Entry;
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.kind !== "string" || !kinds.includes(entry.kind)) {
        throw new RobotError(`${where}: kind must be one of ${kinds.join(", ")}`);
      }
      if (entry.kind === "custom") {
        if (!entry.type) throw new RobotError(`${where}: a custom entry needs type: (pkg/msg/Name)`);
        if (typeof entry.type !== "string" || !entry.type.includes("/msg/")) {
          throw new RobotError(`${where}: type is a message type pkg/msg/Name, not ${show(entry.type)}`);
        }
      }
      const joints = entry.joints;
      if (entry.kind.startsWith("joint") && !(Array.isArray(joints) && joints.length && joints.every((j) => typeof j === "string"))) {
        throw new RobotError(`${where}: a ${entry.kind} entry needs joints: (a list of joint names)`);
      }
      const rate = entry.rate;
      if (rate !== undefined && rate !== null && !(isNumber(rate) && rate > 0)) throw new RobotError(`${where}: rate must be a positive number of Hz`);
      if (entry.kind === "gps") checkGps(entry, where);
      out[n] = entry;
    }
    return out;
  };
  const sensors = entries("sensors", SENSOR_KINDS);
  const actuators = entries("actuators", ACTUATOR_KINDS);
  const rawTruth = d.truth ?? [];
  if (!Array.isArray(rawTruth) || !rawTruth.every((t) => typeof t === "string" || isNumber(t))) {
    throw new RobotError(`${file}: truth is a list of links, e.g. [base_link]`);
  }
  const truth = rawTruth.map(String);
  truth.forEach((link, i) => {
    if (truth.indexOf(link) < i) throw new RobotError(`${file}: truth.${link}: the name is used twice`);
  });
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
  const model = (doc as Record<string, unknown>).model;
  if (path.relative(folder, robot.model).startsWith("..")) {
    throw new RobotError(`${file}: model ${model} is outside the robot's folder; a robot repository holds its own model`);
  }
  if (!fs.existsSync(robot.model)) throw new RobotError(`${file}: model ${model} not found`);
  return robot;
}

/** The first free instance name r1, r2, ... */
export function nextNs(used: Iterable<string>): string {
  const u = new Set(used);
  let k = 1;
  while (u.has(`r${k}`)) k++;
  return `r${k}`;
}
