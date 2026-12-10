// robot.yaml (fw_robot: 1), checked the same way as world/fw_world/protocol.py's check_robot, so a
// bad file is reported when the folder is picked, not when the world places it. Both run the cases of
// tests/fixtures/contract.yaml (test/robot_yaml.test.ts and tests/test_protocol.py).

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import {
  ACTUATOR_KINDS,
  FW_ROBOT,
  HW_NAME,
  MODEL_SUFFIXES,
  NAME,
  NAME_RULE,
  ROBOT_NAME_RULE,
  ROBOTS_ROOT,
  SENSOR_KINDS,
  UNITS,
} from "./shared/constants";
import { RobotError } from "./shared/errors";
import { errorMessage } from "./shared/format";
import { HardwareEntry, Robot, RobotEntry } from "./shared/types";
import { formatValue, isFiniteNumber, isPlainObject } from "./shared/validation";

export {
  ACTUATOR_KINDS,
  FW_ROBOT,
  HW_NAME,
  MODEL_SUFFIXES,
  NAME,
  NAME_RULE,
  ROBOT_NAME_RULE,
  ROBOTS_ROOT,
  RobotError,
  SENSOR_KINDS,
  UNITS,
};
export type { HardwareEntry, Robot, RobotEntry as Entry };

/** A gps entry, as protocol.py's check_gps: rate required, noise {horizontal, vertical} >= 0, no origin. */
function checkGps(e: RobotEntry, where: string): void {
  if ("origin" in e) {
    throw new RobotError(
      `${where}: a gps entry has no origin: the site is the world's (world.yaml's geo_origin, sent as geo_origin)`,
    );
  }
  if (e.rate === undefined || e.rate === null) {
    throw new RobotError(`${where}: a gps entry needs rate: (Hz)`);
  }
  const noise = e.noise ?? {};
  if (!isPlainObject(noise) || Object.keys(noise).some((k) => k !== "horizontal" && k !== "vertical")) {
    throw new RobotError(`${where}: noise is {horizontal, vertical} (sigma in m)`);
  }
  for (const [k, v] of Object.entries(noise)) {
    if (!isFiniteNumber(v) || v < 0) {
      throw new RobotError(`${where}: noise.${k} must be a number >= 0 (sigma in m)`);
    }
  }
}

/** A camera / depth entry, checked as world/fw_world/protocol.py's check_camera does: an ideal pinhole of
 * width x height px, by `fov` (horizontal, degrees) or `intrinsics: {fx, fy, cx, cy}` (pixels), not both. */
function checkCamera(e: RobotEntry, where: string): void {
  const size: Record<string, number> = {};
  for (const [key, dflt] of [
    ["width", 640],
    ["height", 480],
  ] as const) {
    const v = e[key] ?? dflt;
    if (!(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 16384)) {
      throw new RobotError(`${where}: ${key} must be a whole number of pixels in [1, 16384], got ${formatValue(v)}`);
    }
    size[key] = v as number;
  }
  if ("fov" in e) {
    if ("intrinsics" in e) {
      throw new RobotError(`${where}: give fov or intrinsics, not both (intrinsics: {fx, fy, cx, cy} decides fov)`);
    }
    if (!(isFiniteNumber(e.fov) && e.fov >= 1 && e.fov <= 170)) {
      throw new RobotError(
        `${where}: fov is the horizontal field of view in degrees [1, 170], got ${formatValue(e.fov)}`,
      );
    }
  }
  const k = e.intrinsics;
  if (k === undefined || k === null) return;
  if (
    !isPlainObject(k) ||
    Object.keys(k).some((n) => !["fx", "fy", "cx", "cy"].includes(n)) ||
    !("fx" in k && "fy" in k)
  ) {
    throw new RobotError(`${where}: intrinsics is {fx, fy, cx, cy} in pixels (fx and fy required)`);
  }
  for (const n of ["fx", "fy"]) {
    if (!(isFiniteNumber(k[n]) && k[n] > 0)) {
      throw new RobotError(`${where}: intrinsics.${n} must be a focal length > 0 in pixels, got ${formatValue(k[n])}`);
    }
  }
  for (const [n, max] of [
    ["cx", size.width],
    ["cy", size.height],
  ] as const) {
    if (n in k && !(isFiniteNumber(k[n]) && k[n] >= 0 && k[n] <= max)) {
      throw new RobotError(`${where}: intrinsics.${n} must be in [0, ${max}] pixels, got ${formatValue(k[n])}`);
    }
  }
}

/** robot.yaml's `hardware:` (D10), checked as world/fw_world/protocol.py's check_hardware does. */
export function checkHardware(section: unknown, file = "robot.yaml"): Record<string, HardwareEntry> {
  if (!isPlainObject(section)) {
    throw new RobotError(`${file}: hardware must be a map: name -> {value, unit, doc}`);
  }
  const out: Record<string, HardwareEntry> = {};
  for (const [n, e] of Object.entries(section)) {
    const where = `${file}: hardware.${n}`;
    if (!HW_NAME.test(n)) {
      throw new RobotError(`${where}: a name is a letter or _ then letters, digits or _`);
    }
    if (!isPlainObject(e) || !("value" in e)) {
      throw new RobotError(`${where}: an entry is {value, unit, doc}`);
    }
    const extra = Object.keys(e)
      .filter((k) => !["value", "unit", "doc"].includes(k))
      .sort();
    if (extra.length) {
      throw new RobotError(`${where}: unknown key '${extra[0]}' (an entry has value, unit, doc)`);
    }
    const v = e.value;
    let unit = e.unit;
    if (unit === 1) unit = "1"; // `unit: 1` is YAML's number 1: no unit
    if ("doc" in e && typeof e.doc !== "string") {
      throw new RobotError(`${where}: doc is text`);
    }
    if (isFiniteNumber(v) || (Array.isArray(v) && v.length && v.every(isFiniteNumber))) {
      if (unit === undefined || unit === null) {
        throw new RobotError(`${where}: a number needs a unit, one of ${UNITS.join(" ")} (1: no unit)`);
      }
      if (typeof unit !== "string" || !UNITS.includes(unit)) {
        throw new RobotError(`${where}: unit '${String(unit)}' is not one of ${UNITS.join(" ")}`);
      }
    } else if (typeof v === "boolean" || typeof v === "string") {
      if (unit !== undefined && unit !== null) {
        throw new RobotError(`${where}: a ${typeof v === "boolean" ? "bool" : "string"} has no unit`);
      }
    } else if (Array.isArray(v)) {
      throw new RobotError(`${where}: a list holds numbers only, at least one`);
    } else {
      throw new RobotError(`${where}: value must be a number, a bool, a string or a list of numbers`);
    }
    out[n] = {
      value: v as HardwareEntry["value"],
      ...(unit !== undefined && unit !== null ? { unit: unit as string } : {}),
      ...("doc" in e ? { doc: e.doc as string } : {}),
    };
  }
  return out;
}

export function checkRobot(doc: unknown, file = "robot.yaml"): Robot {
  if (!isPlainObject(doc)) throw new RobotError(`${file}: expected a map at the top`);
  if (doc.fw_robot === undefined || doc.fw_robot === null) {
    throw new RobotError(`${file}: fw_robot is required (fw_robot: ${FW_ROBOT})`);
  }
  if (doc.fw_robot !== FW_ROBOT) {
    throw new RobotError(`${file}: fw_robot is ${formatValue(doc.fw_robot)}, this world reads fw_robot: ${FW_ROBOT}`);
  }
  if (doc.name === undefined || doc.name === null) {
    throw new RobotError(`${file}: name is required: the robot's kind, e.g. name: rover`);
  }
  if (typeof doc.name !== "string" || !NAME.test(doc.name)) {
    throw new RobotError(
      `${file}: name '${String(doc.name)}': ${ROBOT_NAME_RULE} (its folder under ${ROBOTS_ROOT} is named so too)`,
    );
  }
  if (typeof doc.model !== "string" || !MODEL_SUFFIXES.some((s) => (doc.model as string).toLowerCase().endsWith(s))) {
    throw new RobotError(`${file}: model must be a .urdf or .usd file, got ${formatValue(doc.model)}`);
  }
  const seen = new Set<string>();
  const entries = (key: string, kinds: string[]): Record<string, RobotEntry> => {
    const section = doc[key] ?? {};
    if (!isPlainObject(section)) throw new RobotError(`${file}: ${key} must be a map: name -> {kind: ...}`);
    const out: Record<string, RobotEntry> = {};
    for (const [n, e] of Object.entries(section)) {
      const where = `${file}: ${key}.${n}`;
      if (!NAME.test(n)) throw new RobotError(`${where}: ${NAME_RULE}`);
      if (seen.has(n)) throw new RobotError(`${where}: the name is used twice`);
      seen.add(n);
      if (!isPlainObject(e) || typeof e.kind !== "string" || !kinds.includes(e.kind)) {
        throw new RobotError(`${where}: kind must be one of ${kinds.join(", ")}`);
      }
      const entry = e as RobotEntry;
      if (entry.kind === "custom") {
        if (!entry.type) throw new RobotError(`${where}: a custom entry needs type: (pkg/msg/Name)`);
        if (typeof entry.type !== "string" || !entry.type.includes("/msg/")) {
          throw new RobotError(`${where}: type is a message type pkg/msg/Name, not ${formatValue(entry.type)}`);
        }
      }
      const joints = entry.joints;
      if (
        entry.kind.startsWith("joint") &&
        !(Array.isArray(joints) && joints.length && joints.every((j) => typeof j === "string"))
      ) {
        throw new RobotError(`${where}: a ${entry.kind} entry needs joints: (a list of joint names)`);
      }
      const rate = entry.rate;
      if (rate !== undefined && rate !== null && !(isFiniteNumber(rate) && rate > 0)) {
        throw new RobotError(`${where}: rate must be a positive number of Hz`);
      }
      if (entry.kind === "gps") checkGps(entry, where);
      if (entry.kind === "camera" || entry.kind === "depth") checkCamera(entry, where);
      out[n] = entry;
    }
    return out;
  };
  const sensors = entries("sensors", SENSOR_KINDS);
  const actuators = entries("actuators", ACTUATOR_KINDS);
  const rawTruth = doc.truth ?? [];
  if (!Array.isArray(rawTruth) || !rawTruth.every((t) => typeof t === "string" || isFiniteNumber(t))) {
    throw new RobotError(`${file}: truth is a list of links, e.g. [base_link]`);
  }
  const truth = rawTruth.map(String);
  truth.forEach((link, i) => {
    if (truth.indexOf(link) < i) throw new RobotError(`${file}: truth.${link}: the name is used twice`);
  });
  const hardware = doc.hardware === undefined || doc.hardware === null ? undefined : checkHardware(doc.hardware, file);
  const abs = path.resolve(file);
  return {
    name: doc.name,
    file: abs,
    model: path.resolve(path.dirname(abs), doc.model),
    sensors,
    actuators,
    truth,
    ...(hardware ? { hardware } : {}),
  };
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
    throw new RobotError(`${file}: not YAML: ${errorMessage(e)}`);
  }
  const robot = checkRobot(doc, file);
  const model = (doc as Record<string, unknown>).model;
  if (path.relative(folder, robot.model).startsWith("..")) {
    throw new RobotError(
      `${file}: model ${model} is outside the robot's folder; a robot repository holds its own model`,
    );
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
