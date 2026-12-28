// Unit tests for auto-pause on scene edits (src/world/auto_pause.ts) and world sync (src/world/world_sync.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { type World } from "../src/shared/types";
import { type InstanceSummary } from "../src/world_client";
import { ensurePausedForEdit, type PausableWorld } from "../src/world/auto_pause";
import { wire } from "../src/world/wire";
import { syncWorldToRunning, type SyncableWorld } from "../src/world/world_sync";

function makePausable(running: boolean, paused: boolean) {
  const calls: string[] = [];
  const logs: string[] = [];
  const ctl: PausableWorld = {
    get running() {
      return running;
    },
    state: { status: running ? { paused } : undefined },
    async request(cmd: string) {
      calls.push(cmd);
      if (cmd === "pause") {
        (ctl.state.status as { paused: boolean }).paused = true;
      }
      return {};
    },
    log(text: string) {
      logs.push(text);
    },
  };
  return { ctl, calls, logs };
}

test("ensurePausedForEdit: auto-pauses running world and emits warning", async () => {
  const { ctl, calls, logs } = makePausable(true, false);
  const warnings: string[] = [];
  const didPause = await ensurePausedForEdit(ctl, "import rover (r1)", (msg) => {
    warnings.push(msg);
  });
  assert.equal(didPause, true);
  assert.deepEqual(calls, ["pause"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /automatically paused to import rover \(r1\)/);
  assert.equal(logs.length, 1);
});

test("ensurePausedForEdit: no-op when world is stopped or already paused", async () => {
  const stopped = makePausable(false, false);
  const warnings: string[] = [];
  assert.equal(await ensurePausedForEdit(stopped.ctl, "remove r1", (m) => warnings.push(m)), false);
  assert.equal(stopped.calls.length, 0);
  assert.equal(warnings.length, 0);

  const paused = makePausable(true, true);
  assert.equal(await ensurePausedForEdit(paused.ctl, "remove r1", (m) => warnings.push(m)), false);
  assert.equal(paused.calls.length, 0);
  assert.equal(warnings.length, 0);
});

test("syncWorldToRunning: adds, updates, and removes objects and robots", async () => {
  const requests: Array<{ cmd: string; fields: Record<string, unknown> }> = [];
  const placed: Array<{ ns: string; robot: string }> = [];
  const instances: InstanceSummary[] = [
    {
      ns: "r1",
      robot: "rover",
      path: "/robots/rover/robot.yaml",
      prim: "/World/r1",
      position: [0, 0, 0],
      yaw: 0,
      built: { sensors: [], actuators: [], truth: [] },
      declared: { sensors: [], actuators: [], truth: [] },
      topics: { sensors: {}, actuators: {}, truth: {} },
    },
    {
      ns: "r_old",
      robot: "rover",
      path: "/robots/rover/robot.yaml",
      prim: "/World/r_old",
      position: [0, 1, 0],
      yaw: 0,
      built: { sensors: [], actuators: [], truth: [] },
      declared: { sensors: [], actuators: [], truth: [] },
      topics: { sensors: {}, actuators: {}, truth: {} },
    },
  ];
  const ctl: SyncableWorld = {
    state: { instances },
    async request(cmd: string, fields: Record<string, unknown> = {}) {
      requests.push({ cmd, fields });
      if (cmd === "status") {
        return { objects: { old_box: { box: [1, 1, 1], position: [0, 0, 0.5] } } };
      }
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
    objects: { wall: { box: [0.2, 4, 2], position: [3, 0, 1] } },
    robots: {
      r1: { robot: "rover", position: [1, 0, 0], yaw: 90 }, // moved
      r2: { robot: "rover", position: [0, 2, 0], yaw: 0 }, // new
    },
    views: {},
  };

  const lines = await syncWorldToRunning(ctl, { world, ir: wire(world, (r) => r) }, async (ns, entry) => {
    placed.push({ ns, robot: entry.robot });
  });

  assert.deepEqual(
    requests.map((r) => r.cmd),
    ["status", "remove_object", "upsert_object", "remove_instance", "remove_instance"],
  );
  assert.deepEqual(placed, [
    { ns: "r1", robot: "rover" },
    { ns: "r2", robot: "rover" },
  ]);
  assert.ok(lines.some((l) => l.includes("object old_box removed")));
  assert.ok(lines.some((l) => l.includes("box wall at")));
  assert.ok(lines.some((l) => l.includes("r1 removed (placed again below)")));
  assert.ok(lines.some((l) => l.includes("r_old removed")));
  assert.ok(lines.some((l) => l.includes("r2 (rover) placed")));
});
