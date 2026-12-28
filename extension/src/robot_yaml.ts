// robot.yaml (fw_robot: 1 and 2), checked as world/fw_world/robot_schema.py does, so a bad file is reported when its
// folder is picked, not when the world places it. Both run the cases of tests/fixtures/contract.yaml
// (test/robot_yaml.test.ts and tests/test_robot_schema.py) and give the same verdict with the same message.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import {
  CAMERA_DISTORTION_LENGTHS,
  CAMERA_DISTORTION_MODELS,
  CAMERA_DLSS_MODES,
  CAMERA_PRESET_DEFAULTS,
  CAMERA_PRESETS,
  FW_ROBOT_SUPPORTED,
  HEIGHT_ALIGN_MODES,
  HW_NAME,
  LIDAR_DEFAULT_RANGES,
  LIDAR_PATTERNS,
  MODEL_SUFFIXES,
  NAME,
  NAME_RULE,
  ROBOT_NAME_RULE,
  ROBOTS_ROOT,
  UNITS,
} from "./shared/constants";
import { RobotError } from "./shared/errors";
import { errorMessage } from "./shared/format";
import { type HardwareEntry, type Robot, type RobotEntry } from "./shared/types";
import { formatValue, isFiniteNumber, isPlainObject } from "./shared/validation";

type Entry = RobotEntry;
type Check = (e: Entry, where: string) => void;

const isGiven = (v: unknown): boolean => v !== undefined && v !== null;
const isPositive = (v: unknown): v is number => isFiniteNumber(v) && v > 0;
const isNumbers = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every((x) => isFiniteNumber(x));
const inWholeRange = (v: unknown, lo: number, hi: number): boolean =>
  Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

/** A preset's or a mode's name, in any case; undefined when it is not given. */
const word = (raw: unknown): string | undefined => (typeof raw === "string" ? raw.trim().toLowerCase() : undefined);

function checkWord(raw: unknown, name: string, allowed: readonly string[], where: string): void {
  if (isGiven(raw) && !allowed.includes(word(raw) ?? "")) {
    throw new RobotError(`${where}: ${name} must be one of ${allowed.join(", ")}, got ${formatValue(raw)}`);
  }
}

function checkBool(e: Entry, key: string, where: string): void {
  if (isGiven(e[key]) && typeof e[key] !== "boolean") {
    throw new RobotError(`${where}: ${key} must be true or false, got ${formatValue(e[key])}`);
  }
}

/** range_min and range_max (m); bounds: what they are when not given. */
function checkRange(e: Entry, where: string, bounds: readonly [number | undefined, number | undefined]): void {
  if (isGiven(e.range_min) && !(isFiniteNumber(e.range_min) && e.range_min >= 0)) {
    throw new RobotError(`${where}: range_min must be a number >= 0, got ${formatValue(e.range_min)}`);
  }
  if (isGiven(e.range_max) && !isPositive(e.range_max)) {
    throw new RobotError(`${where}: range_max must be a number > 0, got ${formatValue(e.range_max)}`);
  }
  const low = (e.range_min as number | null | undefined) ?? bounds[0];
  const high = (e.range_max as number | null | undefined) ?? bounds[1];
  if (low !== undefined && high !== undefined && low >= high) {
    throw new RobotError(`${where}: range_min must be less than range_max`);
  }
}

/** noise: a Gaussian sigma for each key; dropout is the share of readings lost. */
function checkNoise(e: Entry, where: string, keys: readonly string[], unit = ""): void {
  if (!isGiven(e.noise)) return;
  if (!isPlainObject(e.noise) || Object.keys(e.noise).some((k) => !keys.includes(k))) {
    throw new RobotError(`${where}: noise is {${keys.join(", ")}}${unit}`);
  }
  for (const [k, v] of Object.entries(e.noise)) {
    if (k === "dropout") {
      if (!(isFiniteNumber(v) && v >= 0 && v < 1)) {
        throw new RobotError(`${where}: noise.dropout must be a number in [0, 1)`);
      }
    } else if (!(isFiniteNumber(v) && v >= 0)) {
      throw new RobotError(`${where}: noise.${k} must be a number >= 0${unit}`);
    }
  }
}

/** A gps entry: rate required, noise {horizontal, vertical}, no origin (the site is the world's). */
const checkGps: Check = (e, where) => {
  if ("origin" in e) {
    throw new RobotError(
      `${where}: a gps entry has no origin: the site is the world's (world.yaml's geo_origin, sent as geo_origin)`,
    );
  }
  if (!isGiven(e.rate)) throw new RobotError(`${where}: a gps entry needs rate: (Hz)`);
  checkNoise(e, where, ["horizontal", "vertical"], " (sigma in m)");
};

/** A camera / depth entry: a pinhole of width x height px, by `fov` (horizontal, degrees) or `intrinsics: {fx, fy,
 * cx, cy}` (pixels), not both; a `preset` gives defaults; a depth also has `range_min`, `range_max` and `noise`. */
const checkCamera: Check = (e, where) => {
  checkWord(e.preset, "preset", CAMERA_PRESETS, where);
  const preset = CAMERA_PRESET_DEFAULTS[word(e.preset) as (typeof CAMERA_PRESETS)[number]] as
    (typeof CAMERA_PRESET_DEFAULTS)[(typeof CAMERA_PRESETS)[number]] | undefined;
  for (const key of ["width", "height"]) {
    if (isGiven(e[key]) && !inWholeRange(e[key], 1, 16384)) {
      throw new RobotError(
        `${where}: ${key} must be a whole number of pixels in [1, 16384], got ${formatValue(e[key])}`,
      );
    }
  }
  if (isGiven(e.fov)) {
    if (isGiven(e.intrinsics)) {
      throw new RobotError(`${where}: give fov or intrinsics, not both (intrinsics: {fx, fy, cx, cy} decides fov)`);
    }
    if (!(isFiniteNumber(e.fov) && e.fov >= 1 && e.fov <= 170)) {
      throw new RobotError(
        `${where}: fov is the horizontal field of view in degrees [1, 170], got ${formatValue(e.fov)}`,
      );
    }
  }
  if (isGiven(e.intrinsics)) {
    const size = [e.width ?? preset?.width ?? 640, e.height ?? preset?.height ?? 480] as [number, number];
    checkIntrinsics(e.intrinsics, size, where);
  }
  checkWord(e.dlss, "dlss", CAMERA_DLSS_MODES, where);
  if (isGiven(e.distortion)) checkDistortion(e.distortion, where);

  if (e.kind === "depth") {
    checkRange(e, where, [preset?.range_min, preset?.range_max]);
    checkNoise(e, where, ["range", "range_scale", "dropout"]);
    return;
  }
  for (const key of ["range_min", "range_max", "noise"]) {
    if (isGiven(e[key])) throw new RobotError(`${where}: ${key} is only for kind: depth`);
  }
};

function checkIntrinsics(k: unknown, size: [number, number], where: string): void {
  const keys = ["fx", "fy", "cx", "cy"];
  if (!isPlainObject(k) || Object.keys(k).some((n) => !keys.includes(n)) || !("fx" in k && "fy" in k)) {
    throw new RobotError(`${where}: intrinsics is {fx, fy, cx, cy} in pixels (fx and fy required)`);
  }
  for (const n of ["fx", "fy"]) {
    if (!isPositive(k[n])) {
      throw new RobotError(`${where}: intrinsics.${n} must be a focal length > 0 in pixels, got ${formatValue(k[n])}`);
    }
  }
  for (const [i, n] of ["cx", "cy"].entries()) {
    const v = k[n];
    if (n in k && !(isFiniteNumber(v) && v >= 0 && v <= size[i])) {
      throw new RobotError(`${where}: intrinsics.${n} must be in [0, ${size[i]}] pixels, got ${formatValue(v)}`);
    }
  }
}

function checkDistortion(dist: unknown, where: string): void {
  if (!isPlainObject(dist) || Object.keys(dist).some((k) => k !== "model" && k !== "d") || !("d" in dist)) {
    throw new RobotError(`${where}: distortion is {model, d} (d required)`);
  }
  checkWord(dist.model, "distortion.model", CAMERA_DISTORTION_MODELS, where);
  const model = (word(dist.model) ?? "plumb_bob") as (typeof CAMERA_DISTORTION_MODELS)[number];
  const lengths = CAMERA_DISTORTION_LENGTHS[model];
  if (!lengths.some((n) => isNumbers(dist.d, n))) {
    throw new RobotError(`${where}: distortion.d for ${model} must be a list of ${lengths.join(" or ")} numbers`);
  }
}

/** height_scanner's own keys: what each must be. */
const HEIGHT_SCANNER: Record<string, readonly [(v: unknown) => boolean, string]> = {
  size: [(v) => isNumbers(v, 2) && v.every((x) => x > 0), "[length, width] (> 0)"],
  resolution: [isPositive, "a number > 0"],
  offset: [(v) => isNumbers(v, 2), "[x, y]"],
  height: [isFiniteNumber, "a number (m)"],
  direction: [(v) => isNumbers(v, 3) && v.reduce((n, x) => n + x * x, 0) > 0, "a non-zero [x, y, z] vector"],
  align: [(v) => (HEIGHT_ALIGN_MODES as readonly unknown[]).includes(v), `one of ${HEIGHT_ALIGN_MODES.join(", ")}`],
};

/** A lidar entry: a grid, a Livox rolling pattern, a spinning preset or height_scanner. */
const checkLidar: Check = (e, where) => {
  checkWord(e.pattern, "pattern", LIDAR_PATTERNS, where);
  const pattern = word(e.pattern) ?? "grid";
  checkBool(e, "scan", where);
  for (const key of ["samples", "channels", "downsample"]) {
    if (isGiven(e[key]) && !inWholeRange(e[key], 1, Infinity)) {
      throw new RobotError(`${where}: ${key} must be a whole number >= 1, got ${formatValue(e[key])}`);
    }
  }
  if (e.scan) {
    if (pattern !== "grid") {
      throw new RobotError(`${where}: scan: true (LaserScan) is only for pattern: grid, not ${pattern}`);
    }
    if ((e.channels ?? 1) !== 1) {
      throw new RobotError(
        `${where}: scan: true is a LaserScan, one ring: channels must be 1, not ${formatValue(e.channels)}`,
      );
    }
    if ((e.downsample ?? 1) !== 1) throw new RobotError(`${where}: scan: true does not support downsample > 1`);
  }
  checkRange(e, where, LIDAR_DEFAULT_RANGES[pattern]);
  checkFov(e, where, ["fov", "horizontal_fov_min", "horizontal_fov_max"], {
    whole: [(v) => v > 0 && v <= 360, "(0, 360]"],
    pair: [(low, high) => low < high && high - low <= 360, "min < max and max - min <= 360"],
  });
  checkFov(e, where, ["vertical_fov", "vertical_fov_min", "vertical_fov_max"], {
    whole: [(v) => v >= 0 && v <= 180, "[0, 180]"],
    pair: [(low, high) => -90 <= low && low < high && high <= 90, "-90 <= min < max <= 90"],
  });
  for (const [key, [right, what]] of Object.entries(HEIGHT_SCANNER)) {
    if (!isGiven(e[key])) continue;
    if (pattern !== "height_scanner") {
      throw new RobotError(`${where}: ${key} is only for pattern: height_scanner`);
    }
    if (!right(e[key])) throw new RobotError(`${where}: ${key} must be ${what}, got ${formatValue(e[key])}`);
  }
  checkBool(e, "self_occlusion", where);
  checkNoise(e, where, ["range", "range_scale", "angle", "dropout"]);
};

/** A field of view in degrees, by its width (the first key) or from one angle to another (the others). */
function checkFov(
  e: Entry,
  where: string,
  [width, low, high]: readonly [string, string, string],
  must: {
    whole: readonly [(v: number) => boolean, string];
    pair: readonly [(low: number, high: number) => boolean, string];
  },
): void {
  const [v, a, b] = [e[width], e[low], e[high]];
  if (isGiven(v) && (isGiven(a) || isGiven(b))) {
    throw new RobotError(`${where}: give ${width} or ${low}/${high}, not both`);
  }
  if (isGiven(a) !== isGiven(b)) throw new RobotError(`${where}: ${low} and ${high} must be given together`);
  if (isGiven(v) && !(isFiniteNumber(v) && must.whole[0](v))) {
    throw new RobotError(`${where}: ${width} must be degrees in ${must.whole[1]}, got ${formatValue(v)}`);
  }
  if (isGiven(a) && !(isFiniteNumber(a) && isFiniteNumber(b) && must.pair[0](a, b))) {
    throw new RobotError(`${where}: ${low} and ${high} must satisfy ${must.pair[1]}`);
  }
}

const checkJoints: Check = (e, where) => {
  const joints = e.joints;
  if (!(Array.isArray(joints) && joints.length && joints.every((j) => typeof j === "string"))) {
    throw new RobotError(`${where}: a ${e.kind} entry needs joints: (a list of joint names)`);
  }
};

const checkCustom: Check = (e, where) => {
  if (!isGiven(e.type)) throw new RobotError(`${where}: a custom entry needs type: (pkg/msg/Name)`);
  if (typeof e.type !== "string" || !e.type.includes("/msg/")) {
    throw new RobotError(`${where}: type is a message type pkg/msg/Name, not ${formatValue(e.type)}`);
  }
};

/** The kinds of sensors and actuators and what checks their entries (undefined: nothing of its own to check): one
 * entry here, and one in robot_schema.py's tables, is a new kind. */
export const SENSORS: Record<string, Check | undefined> = {
  imu: undefined,
  camera: checkCamera,
  depth: checkCamera,
  lidar: checkLidar,
  joint_state: checkJoints,
  odometry: undefined,
  gps: checkGps,
  custom: checkCustom,
};
export const ACTUATORS: Record<string, Check | undefined> = {
  joint_position: checkJoints,
  joint_velocity: checkJoints,
  joint_effort: checkJoints,
  base_twist: undefined,
  custom: checkCustom,
};

/** robot.yaml's `hardware:`: name -> {value, unit, doc}; a number has a unit, a bool or a text has none. */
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
        throw new RobotError(`${where}: unit ${formatValue(unit)} is not one of ${UNITS.join(" ")}`);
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
      value: v,
      ...(unit !== undefined && unit !== null ? { unit: unit } : {}),
      ...("doc" in e ? { doc: e.doc as string } : {}),
    };
  }
  return out;
}

export function checkRobot(doc: unknown, file = "robot.yaml"): Robot {
  if (!isPlainObject(doc)) throw new RobotError(`${file}: expected a map at the top`);
  if (doc.fw_robot === undefined || doc.fw_robot === null) {
    throw new RobotError(`${file}: fw_robot is required (fw_robot: ${FW_ROBOT_SUPPORTED[0]})`);
  }
  if (!(FW_ROBOT_SUPPORTED as readonly unknown[]).includes(doc.fw_robot)) {
    const reads = FW_ROBOT_SUPPORTED.join(" or ");
    throw new RobotError(`${file}: fw_robot is ${formatValue(doc.fw_robot)}, this world reads fw_robot: ${reads}`);
  }
  if (doc.name === undefined || doc.name === null) {
    throw new RobotError(`${file}: name is required: the robot's kind, e.g. name: rover`);
  }
  if (typeof doc.name !== "string" || !NAME.test(doc.name)) {
    throw new RobotError(
      `${file}: name ${formatValue(doc.name)}: ${ROBOT_NAME_RULE} (its folder under ${ROBOTS_ROOT} is named so too)`,
    );
  }
  if (typeof doc.model !== "string" || !MODEL_SUFFIXES.some((s) => (doc.model as string).toLowerCase().endsWith(s))) {
    throw new RobotError(`${file}: model must be a .urdf or .usd file, got ${formatValue(doc.model)}`);
  }
  const seen = new Set<string>();
  const warnings: string[] = [];
  const entries = (key: "sensors" | "actuators", kinds: Record<string, Check | undefined>) => {
    const names = Object.keys(kinds).join(", ");
    const section = doc[key] ?? {};
    if (!isPlainObject(section)) throw new RobotError(`${file}: ${key} must be a map: name -> {kind: ...}`);
    const out: Record<string, RobotEntry> = {};
    for (const [n, e] of Object.entries(section)) {
      const where = `${file}: ${key}.${n}`;
      if (!NAME.test(n)) throw new RobotError(`${where}: ${NAME_RULE}`);
      if (seen.has(n)) throw new RobotError(`${where}: the name is used twice`);
      seen.add(n);
      if (!isPlainObject(e) || typeof e.kind !== "string") {
        throw new RobotError(`${where}: kind must be one of ${names}`);
      }
      if (!Object.hasOwn(kinds, e.kind)) {
        warnings.push(`${where} is skipped: this fw_sim does not know the kind ${e.kind} (${names})`);
        continue;
      }
      if (isGiven(e.rate) && !isPositive(e.rate)) {
        throw new RobotError(`${where}: rate must be a positive number of Hz`);
      }
      kinds[e.kind]?.(e as RobotEntry, where);
      out[n] = e as RobotEntry;
    }
    return out;
  };
  const sensors = entries("sensors", SENSORS);
  const actuators = entries("actuators", ACTUATORS);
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
    warnings,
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
  const rel = path.relative(folder, robot.model);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
