// Unit tests for RuntimeProvider implementations, SessionRegistry, and capability-aware WorldSync.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DockerIsaacRuntime } from "../src/runtime/docker_runtime";
import { localProcessArgs, LocalProcessRuntime } from "../src/runtime/local_runtime";
import { createRuntime } from "../src/runtime/registry";
import { RemoteRuntime } from "../src/runtime/remote_runtime";
import { SessionRegistry } from "../src/runtime/session_registry";
import { DEFAULTS } from "../src/settings";
import { BackendCapabilities, World, WorldIR } from "../src/shared/types";
import { syncWorldToRunning, SyncableWorld } from "../src/world/world_sync";

test("DockerIsaacRuntime maps robot.yaml to /robots/<name>/robot.yaml", () => {
  const rt = new DockerIsaacRuntime();
  assert.equal(rt.kind, "isaac");
  assert.equal(rt.usesDocker, true);
  assert.equal(
    rt.mapRobotYaml("rover", "/data/robots/rover/robot.yaml", "/data/robots/rover"),
    "/robots/rover/robot.yaml",
  );
  assert.deepEqual(rt.endpoint(DEFAULTS), { host: "127.0.0.1", port: 47811 });
});

test("LocalProcessRuntime builds CLI args and uses host robot.yaml paths directly", () => {
  const rt = new LocalProcessRuntime("mock", true);
  assert.equal(rt.kind, "mock");
  assert.equal(rt.usesDocker, false);
  assert.equal(
    rt.mapRobotYaml("rover", "/data/robots/rover/robot.yaml", "/data/robots/rover"),
    "/data/robots/rover/robot.yaml",
  );
  const args = localProcessArgs({ ...DEFAULTS, controlPort: 48001, startPaused: true }, "genesis", true);
  assert.deepEqual(args.slice(0, 4), ["-m", "fw_world", "--backend", "genesis"]);
  assert.ok(args.includes("48001"));
  assert.ok(args.includes("--paused"));
  assert.ok(args.includes("--no-ros"));
});

test("RemoteRuntime validates remoteHost and builds endpoint", async () => {
  const rt = new RemoteRuntime();
  assert.equal(rt.usesDocker, false);
  assert.equal(rt.requiresRobotsRoot, false);
  assert.deepEqual(rt.endpoint({ ...DEFAULTS, remoteHost: "10.0.0.5", controlPort: 49000 }), {
    host: "10.0.0.5",
    port: 49000,
  });
  await assert.rejects(() => rt.checkPrerequisites({ ...DEFAULTS, remoteHost: "  " }), /remoteHost/);
});

test("createRuntime returns matching runtime for every BackendKind", () => {
  for (const kind of ["isaac", "genesis", "mujoco", "mock", "remote"] as const) {
    const rt = createRuntime(kind);
    assert.equal(rt.kind, kind);
  }
});

test("SessionRegistry allocates non-overlapping control and view port blocks", () => {
  const reg = new SessionRegistry();
  assert.deepEqual(reg.allocatePorts(47811, 47820), { controlPort: 47811, viewPort: 47820 });
  reg.register({
    id: "/w1",
    worldFolder: "/w1",
    backend: "mock",
    host: "127.0.0.1",
    controlPort: 47811,
    viewPort: 47820,
  });
  assert.deepEqual(reg.allocatePorts(47811, 47820), { controlPort: 47812, viewPort: 47828 });
  reg.unregister("/w1");
  assert.equal(reg.list().length, 0);
});

test("syncWorldToRunning uses reload_world when backend requires rebuild_on_pause", async () => {
  const calls: Array<{ cmd: string; fields: Record<string, unknown> }> = [];
  const caps: BackendCapabilities = {
    lockstep: true,
    hot_edit_pose: true,
    hot_edit_topology: "rebuild_on_pause",
    views_stream: ["mjpeg_http"],
    model_formats: [".urdf"],
    sensors: ["imu"],
    particles: false,
  };
  const ctl: SyncableWorld = {
    state: { instances: [] },
    capabilities: caps,
    async request(cmd: string, fields: Record<string, unknown> = {}) {
      calls.push({ cmd, fields });
      return {};
    },
  };
  const world: World = {
    file: "/tmp/w/world.yaml",
    folder: "/tmp/w",
    version: 1,
    name: "w",
    physicsDt: 0.002,
    geoOrigin: { lat: 0, lon: 0, alt: 0 },
    ground: true,
    light: 1000,
    libraries: {},
    objects: { wall: { box: [1, 1, 1], position: [0, 0, 0.5] } },
    robots: {},
    views: {},
  };
  const ir: WorldIR = {
    fw_world: 1,
    name: "w",
    physics_dt: 0.002,
    geo_origin: { lat: 0, lon: 0, alt: 0 },
    ground: true,
    light: 1000,
    objects: world.objects,
    robots: {},
    views: {},
  };
  const lines = await syncWorldToRunning(
    ctl,
    world,
    async () => {},
    () => ir,
  );
  assert.deepEqual(
    calls.map((c) => c.cmd),
    ["reload_world"],
  );
  assert.deepEqual(calls[0].fields.world, ir);
  assert.match(lines[0], /rebuilt scene/);
});
