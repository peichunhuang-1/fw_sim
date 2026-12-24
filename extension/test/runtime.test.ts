// Unit tests for RuntimeProvider implementations, SessionRegistry, and capability-aware WorldSync.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { backendContainerRunArgs, BuildTracker, Docker } from "../src/docker";
import { backendImage, DockerBackendRuntime, DockerIsaacRuntime, dockerfileOf } from "../src/runtime/docker_runtime";
import { localProcessArgs, LocalProcessRuntime } from "../src/runtime/local_runtime";
import { createRuntime } from "../src/runtime/registry";
import { RemoteRuntime } from "../src/runtime/remote_runtime";
import { SessionRegistry } from "../src/runtime/session_registry";
import { DEFAULTS } from "../src/settings";
import { type BackendCapabilities, DEFAULT_CAPABILITIES, type World, type WorldIR } from "../src/shared/types";
import { syncWorldToRunning, type SyncableWorld } from "../src/world/world_sync";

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
  // MuJoCo and Genesis run in Docker with ROS 2 Humble: without ROS on the host the world would join no DDS graph
  for (const kind of ["genesis", "mujoco"] as const) {
    const rt = createRuntime(kind);
    assert.equal(rt.usesDocker, true);
    assert.equal(rt.prepareVerb, "build");
  }
});

test("backendContainerRunArgs applies extraEnv defaults while letting fwSim.env override them", () => {
  const args = backendContainerRunArgs(
    { ...DEFAULTS, env: { MUJOCO_GL: "osmesa" } },
    "fw-sim-mujoco:humble-abc",
    "/w",
    { gpu: true, extraEnv: { NVIDIA_DRIVER_CAPABILITIES: "all", MUJOCO_GL: "egl" } },
  );
  assert.ok(args.includes("--gpus"));
  assert.ok(args.includes("NVIDIA_DRIVER_CAPABILITIES=all"));
  assert.ok(args.includes("MUJOCO_GL=osmesa"));
  assert.ok(!args.includes("MUJOCO_GL=egl"));

  const gpuDefault = backendContainerRunArgs(DEFAULTS, "fw-sim-mujoco:humble-abc", "/w", {
    gpu: true,
    extraEnv: { NVIDIA_DRIVER_CAPABILITIES: "all", MUJOCO_GL: "egl" },
  });
  assert.ok(gpuDefault.includes("MUJOCO_GL=egl"));
});

test("DockerBackendRuntime maps paths as Isaac does: /robots, /scene, /assets/global", () => {
  const rt = new DockerBackendRuntime("mujoco");
  assert.equal(
    rt.mapRobotYaml("diffbot", "/data/robots/diffbot/robot.yaml", "/data/robots/diffbot"),
    "/robots/diffbot/robot.yaml",
  );
  assert.equal(rt.mapSceneFile("./meshes/wall.obj", "/w"), "/scene/meshes/wall.obj");
  assert.equal(rt.mapAssetPath("/g/lib/a/m.obj", "global", "/w", "/g"), "/assets/global/lib/a/m.obj");
});

test("MuJoCo and Genesis start with docker alone, and draw on the GPU where docker has one", async () => {
  for (const kind of ["mujoco", "genesis"] as const) {
    for (const gpu of [false, true]) {
      const docker = new Docker("true"); // whose log ends at once
      let started: string[] = [];
      docker.run = async (args: string[]) => {
        if (args[0] === "run") started = args;
        const stdout = args[0] === "info" ? `{"runc":{}${gpu ? ',"nvidia":{}' : ""}}` : "";
        return { code: args[0] === "container" ? 1 : 0, stdout, stderr: "" };
      };
      const rt = new DockerBackendRuntime(kind, docker);
      await rt.checkPrerequisites(DEFAULTS);
      await rt.start(DEFAULTS, "/w", "/robots", { folder: "/w", json: "{}" }, () => {});
      assert.equal(started.includes("--gpus"), gpu, `${kind}: ${started.join(" ")}`);
      assert.equal(started.includes("NVIDIA_DRIVER_CAPABILITIES=all"), gpu);
      assert.equal(started.includes("MUJOCO_GL=egl"), gpu && kind === "mujoco");
    }
  }
});

test("backendImage is tagged by its Dockerfile and requirements: a change to either asks for a new build", () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-img-"));
  try {
    const worldDir = path.join(dist, "world");
    fs.mkdirSync(path.join(worldDir, "requirements"), { recursive: true });
    fs.mkdirSync(path.join(dist, "docker"));
    fs.writeFileSync(dockerfileOf("mujoco", worldDir), "FROM ros:humble-ros-base\n");
    fs.writeFileSync(path.join(worldDir, "requirements", "base.txt"), "numpy\n");
    fs.writeFileSync(path.join(worldDir, "requirements", "mujoco.txt"), "mujoco>=3.2\n");
    const a = backendImage("mujoco", worldDir);
    assert.match(a, /^fw-sim-mujoco:humble-[0-9a-f]{12}$/);
    assert.equal(backendImage("mujoco", worldDir), a);
    fs.writeFileSync(path.join(worldDir, "requirements", "mujoco.txt"), "mujoco>=3.3\n");
    assert.notEqual(backendImage("mujoco", worldDir), a);
    assert.notEqual(backendImage("genesis", worldDir).split(":")[0], a.split(":")[0]);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test("BuildTracker counts the Dockerfile's steps from docker build --progress=plain", () => {
  const t = new BuildTracker();
  assert.deepEqual(t.feed("#1 [internal] load build definition from Dockerfile.mujoco"), {
    layers: 0,
    done: 0,
    line: "#1 [internal] load build definition from Dockerfile.mujoco",
  });
  assert.equal(t.feed("#5 [2/4] RUN apt-get update").done, 1);
  const p = t.feed("#7 [4/4] RUN pip3 install");
  assert.equal(p.layers, 4);
  assert.equal(p.done, 3);
  assert.equal(t.feed("#5 0.512 Get:1 http://archive.ubuntu.com").done, 3);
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

test("syncWorldToRunning (in place): a new object is the only change, though the server keeps objects in its own form", async () => {
  // what the world asks for (the extension's IR: its key order, IR-only keys, cylinder/sphere shorthands) ...
  const want: Record<string, Record<string, unknown>> = {
    sofa: {
      file: "/assets/k/sofa/model.usda",
      collision: "box",
      static: true,
      mass: undefined,
      position: [1, 2, 0],
      yaw: 90,
    },
    pole: { cylinder: [0.05, 2], position: [0, 0, 1], color: [0.5, 0.5, 0.5] },
    ball: { sphere: 0.2, position: [3, 0, 0.2] },
    shelf: {
      group: { b: { box: [1, 0.3, 0.02], position: [0, 0, 1] }, a: { box: [1, 0.3, 0.02], position: [0, 0, 0.5] } },
      position: [2, 2, 0],
    },
  };
  // ... as the real server keeps it (world_schema.object_spec): the world it was started with
  const py = process.env.FW_SIM_TEST_PYTHON || "python3";
  const r = spawnSync(
    py,
    [
      "-c",
      "import json,sys; sys.path.insert(0, sys.argv[1]); from fw_world.world_schema import object_spec; " +
        "print(json.dumps({n: object_spec(n, o) for n, o in json.loads(sys.stdin.read()).items()}))",
      path.resolve(__dirname, "../../../world"),
    ],
    { input: JSON.stringify(want), encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  const kept = JSON.parse(r.stdout) as Record<string, unknown>;
  const calls: string[] = [];
  const ctl: SyncableWorld = {
    state: { instances: [] },
    capabilities: { ...DEFAULT_CAPABILITIES, hot_edit_topology: "in_place" },
    async request(cmd: string, fields: Record<string, unknown> = {}) {
      if (cmd === "status") return { objects: kept };
      calls.push(`${cmd} ${String(fields.name)}`);
      return {};
    },
  };
  const objects = { ...want, potted_plant: { file: "/assets/k/plant/model.usda", position: [0, 1, 0] } };
  const world = { objects, robots: {} } as unknown as World;
  await syncWorldToRunning(
    ctl,
    world,
    async () => {},
    () => ({ objects }) as unknown as WorldIR,
  );
  assert.deepEqual(calls, ["upsert_object potted_plant"]);
});

test("the shader cache counts as warm only once a world showed pictures with this image, not once its volume exists", async () => {
  // a docker that keeps volumes as docker does: name and label
  const volumes = new Map<string, string>([["fw_sim_cache_kit", ""]]); // the first start made it, and was stopped
  const docker = new Docker();
  docker.run = async (args: string[]) => {
    const name = args[args.length - 1];
    if (args[1] === "inspect" && volumes.has(name)) {
      return { code: 0, stdout: `${args[3].includes("Labels") ? volumes.get(name) : name}\n`, stderr: "" };
    }
    if (args[1] === "rm") volumes.delete(name);
    if (args[1] === "create") volumes.set(name, args[3].split("=")[1]);
    return { code: args[1] === "inspect" ? 1 : 0, stdout: "", stderr: "" };
  };
  assert.equal(await docker.shadersDone("isaac:1"), false);
  await docker.noteShadersDone("isaac:1");
  assert.equal(await docker.shadersDone("isaac:1"), true);
  assert.equal(await docker.shadersDone("isaac:2"), false, "another image compiles its own");
  await docker.noteShadersDone("isaac:2");
  assert.equal(await docker.shadersDone("isaac:2"), true);
  volumes.delete("fw_sim_cache_kit");
  assert.equal(await docker.shadersDone("isaac:2"), false, "the cache was removed");
});
