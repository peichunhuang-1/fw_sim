// robot.yaml (fw_robot: 1 and 2), checked the same way as world/fw_world/protocol.py's check_robot, so a
// bad file is reported when the folder is picked, not when the world places it. Both run the cases of
// tests/fixtures/contract.yaml (test/robot_yaml.test.ts and tests/test_protocol.py).

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import {
  ACTUATOR_KINDS,
  CAMERA_DISTORTION_LENGTHS,
  CAMERA_DISTORTION_MODELS,
  CAMERA_DLSS_MODES,
  CAMERA_PRESET_DEFAULTS,
  CAMERA_PRESETS,
  FW_ROBOT,
  FW_ROBOT_SUPPORTED,
  HEIGHT_ALIGN_MODES,
  HW_NAME,
  LIDAR_DEFAULT_RANGES,
  LIDAR_PATTERNS,
  LIVOX_PATTERNS,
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
  CAMERA_DISTORTION_MODELS,
  CAMERA_DLSS_MODES,
  CAMERA_PRESETS,
  FW_ROBOT,
  FW_ROBOT_SUPPORTED,
  HEIGHT_ALIGN_MODES,
  HW_NAME,
  LIDAR_PATTERNS,
  LIVOX_PATTERNS,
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

const DEPTH_NOISE_KEYS = ["range", "range_scale", "dropout"] as const;
const DEPTH_ONLY_KEYS = ["range_min", "range_max", "noise"] as const;

/** A camera / depth entry, checked as world/fw_world/protocol.py's check_camera does: an ideal pinhole of
 * width x height px, by `fov` (horizontal, degrees) or `intrinsics: {fx, fy, cx, cy}` (pixels), not both,
 * with optional `preset: d455 | oak_d` and (for `kind: depth`) `range_min`, `range_max`, and `noise`. */
function checkCamera(e: RobotEntry, where: string): void {
  const rawPreset = e.preset;
  let preset: (typeof CAMERA_PRESET_DEFAULTS)[(typeof CAMERA_PRESETS)[number]] | undefined;
  if (rawPreset !== undefined && rawPreset !== null) {
    if (
      typeof rawPreset !== "string" ||
      !(CAMERA_PRESETS as readonly string[]).includes(rawPreset.trim().toLowerCase())
    ) {
      throw new RobotError(
        `${where}: preset must be one of ${CAMERA_PRESETS.join(", ")}, got ${formatValue(rawPreset)}`,
      );
    }
    preset = CAMERA_PRESET_DEFAULTS[rawPreset.trim().toLowerCase() as (typeof CAMERA_PRESETS)[number]];
  }
  const dfltW = preset ? preset.width : 640;
  const dfltH = preset ? preset.height : 480;
  const size: Record<string, number> = {};
  for (const [key, dflt] of [
    ["width", dfltW],
    ["height", dfltH],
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
  if (k !== undefined && k !== null) {
    if (
      !isPlainObject(k) ||
      Object.keys(k).some((n) => !["fx", "fy", "cx", "cy"].includes(n)) ||
      !("fx" in k && "fy" in k)
    ) {
      throw new RobotError(`${where}: intrinsics is {fx, fy, cx, cy} in pixels (fx and fy required)`);
    }
    for (const n of ["fx", "fy"]) {
      if (!(isFiniteNumber(k[n]) && k[n] > 0)) {
        throw new RobotError(
          `${where}: intrinsics.${n} must be a focal length > 0 in pixels, got ${formatValue(k[n])}`,
        );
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

  const rawDlss = e.dlss;
  if (rawDlss !== undefined && rawDlss !== null) {
    if (
      typeof rawDlss !== "string" ||
      !(CAMERA_DLSS_MODES as readonly string[]).includes(rawDlss.trim().toLowerCase())
    ) {
      throw new RobotError(
        `${where}: dlss must be one of ${CAMERA_DLSS_MODES.join(", ")}, got ${formatValue(rawDlss)}`,
      );
    }
  }

  const dist = e.distortion;
  if (dist !== undefined && dist !== null) {
    if (!isPlainObject(dist) || Object.keys(dist).some((dk) => dk !== "model" && dk !== "d") || !("d" in dist)) {
      throw new RobotError(`${where}: distortion is {model, d} (d required)`);
    }
    const rawModel = dist.model;
    let model: (typeof CAMERA_DISTORTION_MODELS)[number] = "plumb_bob";
    if (rawModel !== undefined && rawModel !== null) {
      if (
        typeof rawModel !== "string" ||
        !(CAMERA_DISTORTION_MODELS as readonly string[]).includes(rawModel.trim().toLowerCase())
      ) {
        throw new RobotError(
          `${where}: distortion.model must be one of ${CAMERA_DISTORTION_MODELS.join(", ")}, got ${formatValue(rawModel)}`,
        );
      }
      model = rawModel.trim().toLowerCase() as (typeof CAMERA_DISTORTION_MODELS)[number];
    }
    const coeffs = dist.d;
    const allowed = CAMERA_DISTORTION_LENGTHS[model];
    if (!Array.isArray(coeffs) || !allowed.includes(coeffs.length) || !coeffs.every((x) => isFiniteNumber(x))) {
      throw new RobotError(`${where}: distortion.d for ${model} must be a list of ${allowed.join(" or ")} numbers`);
    }
  }

  if (e.kind !== "depth") {
    for (const key of DEPTH_ONLY_KEYS) {
      if (key in e && e[key] !== undefined && e[key] !== null) {
        throw new RobotError(`${where}: ${key} is only for kind: depth`);
      }
    }
    return;
  }

  if ("range_min" in e && e.range_min !== undefined && e.range_min !== null) {
    if (!isFiniteNumber(e.range_min) || e.range_min < 0) {
      throw new RobotError(`${where}: range_min must be a number >= 0, got ${formatValue(e.range_min)}`);
    }
  }
  if ("range_max" in e && e.range_max !== undefined && e.range_max !== null) {
    if (!isFiniteNumber(e.range_max) || e.range_max <= 0) {
      throw new RobotError(`${where}: range_max must be a number > 0, got ${formatValue(e.range_max)}`);
    }
  }
  const rmin = e.range_min !== undefined && e.range_min !== null ? (e.range_min as number) : (preset?.range_min ?? 0);
  const rmax =
    e.range_max !== undefined && e.range_max !== null ? (e.range_max as number) : (preset?.range_max ?? undefined);
  if (rmax !== undefined && rmin >= rmax) {
    throw new RobotError(`${where}: range_min must be less than range_max`);
  }

  if ("noise" in e && e.noise !== undefined && e.noise !== null) {
    const noise = e.noise;
    if (
      !isPlainObject(noise) ||
      Object.keys(noise).some((nk) => !(DEPTH_NOISE_KEYS as readonly string[]).includes(nk))
    ) {
      throw new RobotError(`${where}: noise is {range, range_scale, dropout}`);
    }
    for (const [nk, nv] of Object.entries(noise)) {
      if (nk === "dropout") {
        if (!isFiniteNumber(nv) || nv < 0 || nv >= 1) {
          throw new RobotError(`${where}: noise.dropout must be a number in [0, 1)`);
        }
      } else if (!isFiniteNumber(nv) || nv < 0) {
        throw new RobotError(`${where}: noise.${nk} must be a number >= 0`);
      }
    }
  }
}

const LIDAR_HEIGHT_KEYS = ["size", "resolution", "offset", "height", "direction", "align"] as const;
const LIDAR_NOISE_KEYS = ["range", "range_scale", "angle", "dropout"] as const;

/** A lidar entry, checked as world/fw_world/protocol.py's check_lidar does. */
function checkLidar(e: RobotEntry, where: string): void {
  const rawPat = e.pattern;
  let pat: string;
  if (rawPat === undefined || rawPat === null) {
    pat = "grid";
  } else if (
    typeof rawPat !== "string" ||
    !(LIDAR_PATTERNS as readonly string[]).includes(rawPat.trim().toLowerCase())
  ) {
    throw new RobotError(`${where}: pattern must be one of ${LIDAR_PATTERNS.join(", ")}, got ${formatValue(rawPat)}`);
  } else {
    pat = rawPat.trim().toLowerCase();
  }

  if ("scan" in e && e.scan !== undefined && e.scan !== null && typeof e.scan !== "boolean") {
    throw new RobotError(`${where}: scan must be true or false, got ${formatValue(e.scan)}`);
  }

  for (const key of ["samples", "channels", "downsample"] as const) {
    if (key in e && e[key] !== undefined && e[key] !== null) {
      const v = e[key];
      if (!(typeof v === "number" && Number.isInteger(v) && v >= 1)) {
        throw new RobotError(`${where}: ${key} must be a whole number >= 1, got ${formatValue(v)}`);
      }
    }
  }

  if (e.scan === true) {
    if (pat !== "grid") {
      throw new RobotError(`${where}: scan: true (LaserScan) is only for pattern: grid, not ${pat}`);
    }
    const ch = e.channels ?? 1;
    if (ch !== 1) {
      throw new RobotError(`${where}: scan: true is a LaserScan, one ring: channels must be 1, not ${formatValue(ch)}`);
    }
    if (e.downsample !== undefined && e.downsample !== null && e.downsample !== 1) {
      throw new RobotError(`${where}: scan: true does not support downsample > 1`);
    }
  }

  if ("range_min" in e && e.range_min !== undefined && e.range_min !== null) {
    if (!isFiniteNumber(e.range_min) || e.range_min < 0) {
      throw new RobotError(`${where}: range_min must be a number >= 0, got ${formatValue(e.range_min)}`);
    }
  }
  if ("range_max" in e && e.range_max !== undefined && e.range_max !== null) {
    if (!isFiniteNumber(e.range_max) || e.range_max <= 0) {
      throw new RobotError(`${where}: range_max must be a number > 0, got ${formatValue(e.range_max)}`);
    }
  }
  const [dmin, dmax] = LIDAR_DEFAULT_RANGES[pat];
  const rmin = e.range_min !== undefined && e.range_min !== null ? (e.range_min as number) : dmin;
  const rmax = e.range_max !== undefined && e.range_max !== null ? (e.range_max as number) : dmax;
  if (rmin >= rmax) {
    throw new RobotError(`${where}: range_min must be less than range_max`);
  }

  const hasHmin = e.horizontal_fov_min !== undefined && e.horizontal_fov_min !== null;
  const hasHmax = e.horizontal_fov_max !== undefined && e.horizontal_fov_max !== null;
  if (e.fov !== undefined && e.fov !== null && (hasHmin || hasHmax)) {
    throw new RobotError(`${where}: give fov or horizontal_fov_min/horizontal_fov_max, not both`);
  }
  if (hasHmin !== hasHmax) {
    throw new RobotError(`${where}: horizontal_fov_min and horizontal_fov_max must be given together`);
  }
  if (e.fov !== undefined && e.fov !== null) {
    if (!isFiniteNumber(e.fov) || e.fov <= 0 || e.fov > 360) {
      throw new RobotError(`${where}: fov must be degrees in (0, 360], got ${formatValue(e.fov)}`);
    }
  }
  if (hasHmin && hasHmax) {
    const hmin = e.horizontal_fov_min;
    const hmax = e.horizontal_fov_max;
    if (!(isFiniteNumber(hmin) && isFiniteNumber(hmax) && hmin < hmax && hmax - hmin <= 360)) {
      throw new RobotError(
        `${where}: horizontal_fov_min and horizontal_fov_max must satisfy min < max and max - min <= 360`,
      );
    }
  }

  const hasVmin = e.vertical_fov_min !== undefined && e.vertical_fov_min !== null;
  const hasVmax = e.vertical_fov_max !== undefined && e.vertical_fov_max !== null;
  if (e.vertical_fov !== undefined && e.vertical_fov !== null && (hasVmin || hasVmax)) {
    throw new RobotError(`${where}: give vertical_fov or vertical_fov_min/vertical_fov_max, not both`);
  }
  if (hasVmin !== hasVmax) {
    throw new RobotError(`${where}: vertical_fov_min and vertical_fov_max must be given together`);
  }
  if (e.vertical_fov !== undefined && e.vertical_fov !== null) {
    if (!isFiniteNumber(e.vertical_fov) || e.vertical_fov < 0 || e.vertical_fov > 180) {
      throw new RobotError(`${where}: vertical_fov must be degrees in [0, 180], got ${formatValue(e.vertical_fov)}`);
    }
  }
  if (hasVmin && hasVmax) {
    const vmin = e.vertical_fov_min;
    const vmax = e.vertical_fov_max;
    if (!(isFiniteNumber(vmin) && isFiniteNumber(vmax) && -90 <= vmin && vmin < vmax && vmax <= 90)) {
      throw new RobotError(`${where}: vertical_fov_min and vertical_fov_max must satisfy -90 <= min < max <= 90`);
    }
  }

  if (pat !== "height_scanner") {
    for (const k of LIDAR_HEIGHT_KEYS) {
      if (k in e && e[k] !== undefined && e[k] !== null) {
        throw new RobotError(`${where}: ${k} is only for pattern: height_scanner`);
      }
    }
  } else {
    if ("size" in e && e.size !== undefined && e.size !== null) {
      const sz = e.size;
      if (!(Array.isArray(sz) && sz.length === 2 && sz.every((x) => isFiniteNumber(x) && x > 0))) {
        throw new RobotError(`${where}: size must be [length, width] (> 0)`);
      }
    }
    if ("resolution" in e && e.resolution !== undefined && e.resolution !== null) {
      if (!isFiniteNumber(e.resolution) || e.resolution <= 0) {
        throw new RobotError(`${where}: resolution must be a number > 0`);
      }
    }
    if ("offset" in e && e.offset !== undefined && e.offset !== null) {
      const off = e.offset;
      if (!(Array.isArray(off) && off.length === 2 && off.every(isFiniteNumber))) {
        throw new RobotError(`${where}: offset must be [x, y]`);
      }
    }
    if ("height" in e && e.height !== undefined && e.height !== null) {
      if (!isFiniteNumber(e.height)) {
        throw new RobotError(`${where}: height must be a number (m)`);
      }
    }
    if ("direction" in e && e.direction !== undefined && e.direction !== null) {
      const d = e.direction;
      if (!(
        Array.isArray(d) &&
        d.length === 3 &&
        d.every(isFiniteNumber) &&
        d[0] * d[0] + d[1] * d[1] + d[2] * d[2] > 0
      )) {
        throw new RobotError(`${where}: direction must be a non-zero [x, y, z] vector`);
      }
    }
    if ("align" in e && e.align !== undefined && e.align !== null) {
      if (typeof e.align !== "string" || !(HEIGHT_ALIGN_MODES as readonly string[]).includes(e.align)) {
        throw new RobotError(
          `${where}: align must be one of ${HEIGHT_ALIGN_MODES.join(", ")}, got ${formatValue(e.align)}`,
        );
      }
    }
  }

  if (
    "self_occlusion" in e &&
    e.self_occlusion !== undefined &&
    e.self_occlusion !== null &&
    typeof e.self_occlusion !== "boolean"
  ) {
    throw new RobotError(`${where}: self_occlusion must be true or false, got ${formatValue(e.self_occlusion)}`);
  }

  if ("noise" in e && e.noise !== undefined && e.noise !== null) {
    const noise = e.noise;
    if (!isPlainObject(noise) || Object.keys(noise).some((k) => !(LIDAR_NOISE_KEYS as readonly string[]).includes(k))) {
      throw new RobotError(`${where}: noise is {range, range_scale, angle, dropout}`);
    }
    for (const [k, v] of Object.entries(noise)) {
      if (k === "dropout") {
        if (!isFiniteNumber(v) || v < 0 || v >= 1) {
          throw new RobotError(`${where}: noise.dropout must be a number in [0, 1)`);
        }
      } else if (!isFiniteNumber(v) || v < 0) {
        throw new RobotError(`${where}: noise.${k} must be a number >= 0`);
      }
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
      `${file}: name '${String(doc.name)}': ${ROBOT_NAME_RULE} (its folder under ${ROBOTS_ROOT} is named so too)`,
    );
  }
  if (typeof doc.model !== "string" || !MODEL_SUFFIXES.some((s) => (doc.model as string).toLowerCase().endsWith(s))) {
    throw new RobotError(`${file}: model must be a .urdf or .usd file, got ${formatValue(doc.model)}`);
  }
  const seen = new Set<string>();
  const warnings: string[] = [];
  const entries = (key: string, kinds: string[]): Record<string, RobotEntry> => {
    const section = doc[key] ?? {};
    if (!isPlainObject(section)) throw new RobotError(`${file}: ${key} must be a map: name -> {kind: ...}`);
    const out: Record<string, RobotEntry> = {};
    for (const [n, e] of Object.entries(section)) {
      const where = `${file}: ${key}.${n}`;
      if (!NAME.test(n)) throw new RobotError(`${where}: ${NAME_RULE}`);
      if (seen.has(n)) throw new RobotError(`${where}: the name is used twice`);
      seen.add(n);
      if (!isPlainObject(e) || typeof e.kind !== "string") {
        throw new RobotError(`${where}: kind must be one of ${kinds.join(", ")}`);
      }
      if (!kinds.includes(e.kind)) {
        warnings.push(`${where} is skipped: this fw_sim does not know the kind ${e.kind} (${kinds.join(", ")})`);
        continue;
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
      if (entry.kind === "lidar") checkLidar(entry, where);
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
