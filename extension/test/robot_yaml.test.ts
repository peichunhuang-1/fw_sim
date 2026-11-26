// Unit tests for robot.yaml checking (same rules as world/fw_world/protocol.py) and container paths.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { containerDir } from "../src/docker";
import { checkRobot, loadRobotFolder, nextNs, RobotError } from "../src/robot_yaml";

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

test("instance names and container folders", () => {
  assert.equal(nextNs([]), "r1");
  assert.equal(nextNs(["r1", "r3"]), "r2");
  const a = containerDir("/home/u/rover", "rover");
  assert.match(a, /^\/tmp\/fw_sim\/robots\/rover-[0-9a-f]{8}$/);
  assert.equal(containerDir("/home/u/rover/", "rover"), a);  // same folder, same place
  assert.notEqual(containerDir("/home/u/rover2", "rover"), a); // another checkout does not overwrite it
});
