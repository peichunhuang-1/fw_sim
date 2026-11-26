// robot.yaml (fw_robot: 1), checked the same way as world/fw_world/protocol.py's check_robot, so a
// bad file is reported when the folder is picked instead of after it is copied into the world.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

export const FW_ROBOT = 1;
export const NAME = /^[a-z0-9_]+$/;
const SENSOR_KINDS = ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "custom"];
const ACTUATOR_KINDS = ["joint_position", "joint_velocity", "joint_effort", "base_twist", "custom"];
const MODEL_SUFFIXES = [".urdf", ".usd", ".usda", ".usdc"];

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
}

export class RobotError extends Error {}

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
      out[n] = entry;
    }
    return out;
  };
  const sensors = entries("sensors", SENSOR_KINDS);
  const actuators = entries("actuators", ACTUATOR_KINDS);
  const truth = ((d.truth as unknown[]) ?? []).map(String);
  const abs = path.resolve(file);
  return { name: d.name, file: abs, model: path.resolve(path.dirname(abs), d.model as string), sensors, actuators, truth };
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
