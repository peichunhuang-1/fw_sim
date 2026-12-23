// Unit tests for robot.yaml checking (the rules of world/fw_world/protocol.py: both run the cases of
// tests/fixtures/contract.yaml) and container paths.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { robotDir } from "../src/docker";
import * as ry from "../src/robot_yaml";
import { checkRobot, loadRobotFolder, nextNs, RobotError } from "../src/robot_yaml";
import { GEO_ORIGIN } from "../src/world_file";

const ROVER = path.join(__dirname, "..", "..", "..", "examples", "rover"); // from dist/test
const CONTRACT = parse(
  fs.readFileSync(path.join(__dirname, "..", "..", "..", "tests", "fixtures", "contract.yaml"), "utf8"),
);

test("contract.yaml: the constants are the world's (protocol.py holds the same)", () => {
  const t = CONTRACT.tables;
  assert.equal(ry.FW_ROBOT, t.fw_robot);
  assert.deepEqual([...ry.FW_ROBOT_SUPPORTED], t.fw_robot_supported);
  assert.equal(ry.NAME.source, t.name);
  assert.deepEqual([ry.ROBOT_NAME_RULE, ry.NAME_RULE], [t.robot_name_rule, t.name_rule]);
  assert.equal(ry.ROBOTS_ROOT, t.robots_root);
  assert.deepEqual(ry.SENSOR_KINDS, t.sensor_kinds);
  assert.deepEqual(ry.ACTUATOR_KINDS, t.actuator_kinds);
  assert.deepEqual(ry.MODEL_SUFFIXES, t.model_suffixes);
  assert.deepEqual([...ry.LIDAR_PATTERNS], t.lidar_patterns);
  assert.deepEqual([...ry.LIVOX_PATTERNS], t.livox_patterns);
  assert.deepEqual([...ry.HEIGHT_ALIGN_MODES], t.height_align_modes);
  assert.deepEqual([...ry.CAMERA_PRESETS], t.camera_presets);
  assert.deepEqual([...ry.CAMERA_DLSS_MODES], t.camera_dlss_modes);
  assert.deepEqual([...ry.CAMERA_DISTORTION_MODELS], t.camera_distortion_models);
  assert.deepEqual(ry.UNITS, t.units);
  assert.equal(ry.HW_NAME.source, t.hardware_name);
  assert.deepEqual(GEO_ORIGIN, t.geo_origin);
});

test("contract.yaml: every case gets the world's verdict and message", () => {
  assert.ok(CONTRACT.cases.length > 50);
  for (const c of CONTRACT.cases) {
    const doc = "doc" in c ? c.doc : { ...CONTRACT.base, ...(c.robot ?? {}) };
    for (const k of c.drop ?? []) delete doc[k];
    if ("error" in c) {
      assert.throws(
        () => checkRobot(doc),
        (e: Error) => e instanceof RobotError && e.message.includes(c.error),
        c.case,
      );
      continue;
    }
    const r = checkRobot(doc);
    const got: Record<string, unknown> = {
      name: r.name,
      sensors: Object.keys(r.sensors),
      actuators: Object.keys(r.actuators),
      truth: r.truth,
      hardware: r.hardware ?? null,
      warnings: r.warnings,
    };
    const want = c.expect ?? {};
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])), want, c.case);
  }
});

test("the example rover loads, with its model inside the folder", () => {
  const r = loadRobotFolder(ROVER);
  assert.equal(r.name, "rover");
  assert.ok(r.model.endsWith(path.join("urdf", "rover.urdf")));
  assert.deepEqual(Object.keys(r.actuators).sort(), ["base", "wheels"]);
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

test("the example rover's hardware and gps", () => {
  const r = loadRobotFolder(ROVER);
  assert.deepEqual(Object.fromEntries(Object.entries(r.hardware!).map(([n, e]) => [n, [e.value, e.unit]])), {
    wheel_radius: [60, "mm"],
    track: [0.34, "m"],
    max_wheel: [30, "rad/s"],
  });
  assert.equal(r.sensors.gps.rate, 5);
});
