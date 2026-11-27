// Unit tests for robot.yaml checking (same rules as world/fw_world/protocol.py) and container paths.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { robotDir } from "../src/docker";
import { checkHardware, checkRobot, loadRobotFolder, nextNs, RobotError } from "../src/robot_yaml";

const ROVER = path.join(__dirname, "..", "..", "..", "examples", "rover"); // from dist/test

function robot(over: Record<string, unknown> = {}) {
  return {
    fw_robot: 1, name: "rover", model: "urdf/rover.urdf",
    sensors: { imu: { kind: "imu", frame: "imu_link", rate: 200 } },
    actuators: { wheels: { kind: "joint_velocity", joints: ["fl", "fr"] } },
    truth: ["base_link"], ...over,
  };
}

test("the example rover loads, with its model inside the folder", () => {
  const r = loadRobotFolder(ROVER);
  assert.equal(r.name, "rover");
  assert.ok(r.model.endsWith(path.join("urdf", "rover.urdf")));
  assert.deepEqual(Object.keys(r.actuators).sort(), ["base", "wheels"]);
});

test("checkRobot reports what is wrong, as the world does", () => {
  assert.throws(() => checkRobot(robot({ fw_robot: 2 })), /fw_robot is 2, this world reads fw_robot: 1/);
  assert.throws(() => checkRobot(robot({ name: "Rover" })), /name must be/);
  assert.throws(() => checkRobot(robot({ sensors: { Imu: { kind: "imu" } } })), /sensors\.Imu: a name uses only/);
  assert.throws(() => checkRobot(robot({ sensors: { x: { kind: "sonar" } } })), /kind must be one of/);
  assert.throws(() => checkRobot(robot({ actuators: { imu: { kind: "base_twist" } } })), /the name is used twice/);
  assert.throws(() => checkRobot(robot({ actuators: { w: { kind: "joint_effort" } } })), /needs joints/);
  assert.throws(() => checkRobot(robot({ sensors: { c: { kind: "custom" } } })), /needs type/);
  assert.throws(() => checkRobot(robot({ model: "rover.sdf" })), /model must be/);
  assert.throws(() => checkRobot(robot({ sensors: { i: { kind: "imu", rate: -1 } } })), /rate must be/);
  assert.throws(() => checkRobot([]), RobotError);
});

test("loadRobotFolder: no robot.yaml, missing model, model outside the folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fwsim-"));
  try {
    assert.throws(() => loadRobotFolder(dir), /no robot.yaml at its root/);
    fs.writeFileSync(path.join(dir, "robot.yaml"), "fw_robot: 1\nname: r\nmodel: m.urdf\n");
    assert.throws(() => loadRobotFolder(dir), /model m.urdf not found/);
    fs.writeFileSync(path.join(dir, "..", `${path.basename(dir)}.urdf`), "<robot/>");
    fs.writeFileSync(path.join(dir, "robot.yaml"), `fw_robot: 1\nname: r\nmodel: ../${path.basename(dir)}.urdf\n`);
    assert.throws(() => loadRobotFolder(dir), /outside the robot's folder/);
    fs.writeFileSync(path.join(dir, "robot.yaml"), "fw_robot: [1\n");
    assert.throws(() => loadRobotFolder(dir), /not YAML/);
  } finally {
    fs.rmSync(path.join(dir, "..", `${path.basename(dir)}.urdf`), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("instance names and the robot repository path", () => {
  assert.equal(nextNs([]), "r1");
  assert.equal(nextNs(["r1", "r3"]), "r2");
  assert.equal(robotDir("rover"), "/robots/rover"); // the path fw mounts the same repository at (plan D10)
});

test("hardware: (D10): entries forwarded as written; the same errors as the world", () => {
  const hw = {
    wheel_radius: { value: 60, unit: "mm", doc: "wheel radius, to the tread" }, track: { value: 0.34, unit: "m" },
    gains: { value: [1, 2.5], unit: "1" }, flipped: { value: true }, motor: { value: "maxon EC 45", doc: "the part" },
  };
  assert.deepEqual(checkRobot(robot({ hardware: hw })).hardware, hw);
  assert.equal(checkRobot(robot()).hardware, undefined);
  assert.deepEqual(checkRobot(robot({ hardware: {} })).hardware, {});
  assert.equal(checkHardware({ k: { value: 3, unit: 1 } }).k.unit, "1");
  const bad: [string, unknown][] = [
    ["a number needs a unit", { value: 1 }], ["unit 'furlong' is not one of", { value: 1, unit: "furlong" }],
    ["a bool has no unit", { value: true, unit: "m" }], ["a string has no unit", { value: "x", unit: "m" }],
    ["a list holds numbers only", { value: [1, "x"], unit: "m" }], ["a list holds numbers only", { value: [], unit: "m" }],
    ["value must be", { value: { a: 1 } }], ["an entry is", { unit: "m" }],
    ["unknown key 'default'", { value: 1, unit: "m", default: 2 }], ["doc is text", { value: 1, unit: "m", doc: 3 }],
  ];
  for (const [why, e] of bad) assert.throws(() => checkRobot(robot({ hardware: { x: e } })), new RegExp(`hardware\\.x: ${why}`), why);
  assert.throws(() => checkRobot(robot({ hardware: [1] })), /hardware must be a map/);
  assert.throws(() => checkRobot(robot({ hardware: { "2x": { value: 1, unit: "m" } } })), /hardware\.2x: a name/);
  const rover = loadRobotFolder(ROVER).hardware!;
  assert.deepEqual(Object.fromEntries(Object.entries(rover).map(([n, e]) => [n, [e.value, e.unit]])),
    { wheel_radius: [60, "mm"], track: [0.34, "m"], max_wheel: [30, "rad/s"] });
});

test("gps: rate required, noise {horizontal, vertical} >= 0, the origin is the world's", () => {
  const gps = (e: Record<string, unknown>) => checkRobot(robot({ sensors: { gps: { kind: "gps", frame: "gps_link", ...e } } }));
  assert.equal(gps({ rate: 5, noise: { horizontal: 0.5, vertical: 1 } }).sensors.gps.kind, "gps");
  assert.equal(gps({ rate: 5 }).sensors.gps.kind, "gps"); // noise defaults to 0
  assert.throws(() => gps({}), /needs rate/);
  assert.throws(() => gps({ rate: 5, origin: { lat: 1, lon: 2, alt: 3 } }), /no origin: the site is the world's/);
  assert.throws(() => gps({ rate: 5, noise: { horizontal: -1 } }), /noise\.horizontal must be/);
  assert.throws(() => gps({ rate: 5, noise: { x: 1 } }), /noise is \{horizontal, vertical\}/);
  assert.equal(loadRobotFolder(ROVER).sensors.gps.rate, 5);
});

