// End-to-end integration test without GPU or Docker:
// spawns real `python -m fw_world --backend mock --no-ros` via LocalProcessRuntime,
// drives Control Protocol v2 over WorldClient, and streams PNG frames over MjpegClient.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ImageFrame, MjpegClient } from "../src/http_stream";
import { checkBackendImports } from "../src/runtime/env_manager";
import { LocalProcessRuntime, resolvePythonBin } from "../src/runtime/local_runtime";
import { DEFAULTS } from "../src/settings";
import { WorldClient } from "../src/world_client";

const REPO = path.resolve(__dirname, "..", "..", "..");
const WORLD_DIR = path.join(REPO, "world");
const ROVER_YAML = path.join(REPO, "examples", "rover", "robot.yaml");

test("LocalProcessRuntime + MockBackend + WorldClient + MjpegClient full E2E (no GPU/Docker)", async (t) => {
  const controlPort = 48711;
  const viewPort = 48720;
  // FW_SIM_TEST_PYTHON: a Python with world/requirements/mock.txt (scripts/check.sh passes its own)
  const pythonPath = process.env.FW_SIM_TEST_PYTHON ?? "";
  const cfg = { ...DEFAULTS, backend: "mock" as const, controlPort, viewPort, startPaused: true, pythonPath };
  const py = resolvePythonBin(cfg, WORLD_DIR, "mock");
  const can = await checkBackendImports(py, "mock");
  if (!can.ok) {
    t.skip(
      `${py} cannot import ${can.missing.join(", ")}: set FW_SIM_TEST_PYTHON to a Python with world/requirements/mock.txt`,
    );
    return;
  }
  const rt = new LocalProcessRuntime("mock", true);
  const worldIR = {
    fw_world: 1,
    name: "mock_e2e",
    physics_dt: 0.01,
    geo_origin: { lat: 47.3977, lon: 8.5456, alt: 488.0 },
    ground: true,
    light: 1000,
    objects: { wall: { box: [0.2, 2, 1], position: [2, 0, 0.5] } },
    robots: { r1: { robot_yaml: ROVER_YAML, position: [0, 0, 0], yaw: 0 } },
    views: {
      overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: 70 },
      orbit: { position: [5, 0, 2], look_at: [0, 0, 0], fov: 70, free: true },
    },
  };
  const logs: string[] = [];
  const client = new WorldClient("127.0.0.1", controlPort);
  let mjpeg: MjpegClient | undefined;
  try {
    await rt.start(cfg, WORLD_DIR, path.dirname(ROVER_YAML), { folder: REPO, json: JSON.stringify(worldIR) }, (l) =>
      logs.push(l),
    );
    await client.connectWithin(10_000);

    const status = await client.status();
    assert.equal(status.backend, "mock");
    assert.equal(status.protocol_version, 2);
    assert.equal(status.paused, true);
    assert.equal(status.instances.length, 1);
    assert.equal(status.instances[0].ns, "r1");
    assert.deepEqual(status.capabilities?.views_stream, ["mjpeg_http"]);

    // Protocol v2 object operations while paused
    await client.request("upsert_object", { name: "crate", spec: { box: [0.5, 0.5, 0.5], position: [1, 1, 0.25] } });
    await client.request("update_object_pose", { name: "crate", position: [1.5, -1, 0.25] });
    const afterObj = await client.status();
    assert.deepEqual(afterObj.objects?.crate?.position, [1.5, -1, 0.25]);
    await client.request("remove_object", { name: "crate" });

    // Open HTTP multipart view and receive at least one valid PNG frame
    const opened = (await client.request("open_view", { name: "overview", width: 160, height: 120 })) as {
      url: string;
      transport: string;
      width: number;
      height: number;
    };
    assert.equal(opened.transport, "mjpeg_http");
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/stream$/);

    mjpeg = new MjpegClient(opened.url);
    const frames: ImageFrame[] = [];
    const gotFrame = new Promise<ImageFrame>((resolve) => {
      mjpeg!.once("frame", (f: ImageFrame) => {
        frames.push(f);
        resolve(f);
      });
    });
    await mjpeg.start(5000);
    const first = await Promise.race([
      gotFrame,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no PNG frame within 5s")), 5000)),
    ]);
    assert.equal(first.mime, "image/png");
    assert.deepEqual([...first.data.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mjpeg.close();
    await client.request("close_view", { name: "overview" });

    // a free view, paused: no frames while nothing changes, a stream of them while the mouse moves it
    const free = (await client.request("open_view", { name: "orbit", width: 160, height: 120 })) as {
      url: string;
      camera: { free: boolean; position: number[] };
    };
    assert.deepEqual(free.camera.position, [5, 0, 2]);
    mjpeg = new MjpegClient(free.url);
    let n = 0;
    mjpeg.on("frame", () => n++);
    await mjpeg.start(5000);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await sleep(300);
    const idle0 = n;
    await sleep(1000);
    assert.ok(n - idle0 <= 1, `paused and still: expected no frames, got ${n - idle0}`);
    const ticks: { fps: number; render_ms: number; encode_ms: number; kib: number }[] = [];
    client.on("event", (e: { event: string; views?: Record<string, (typeof ticks)[number]> }) => {
      if (e.event === "tick" && e.views?.orbit) ticks.push(e.views.orbit);
    });
    const drag0 = n;
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI;
      await client.request("move_view", {
        name: "orbit",
        position: [5 * Math.cos(a), 5 * Math.sin(a), 2],
        look_at: [0, 0, 0],
      });
      await sleep(33);
    }
    await sleep(400);
    assert.ok(n - drag0 >= 8, `dragging: expected a frame per move or so, got ${n - drag0}`);
    const busy = ticks.find((t) => t.fps > 0);
    assert.ok(busy && busy.kib > 0 && busy.encode_ms > 0, `the tick's view stats: ${JSON.stringify(ticks)}`);
    console.log("mock view stats while dragging:", JSON.stringify(ticks));
    const after = n;
    await sleep(800);
    assert.ok(n - after <= 1, `stopped: expected no frames, got ${n - after}`);
    const st = (await client.status()) as unknown as { views: Record<string, { position: number[] }> };
    assert.deepEqual(st.views.orbit.position, [5, 0, 2]); // never written to the spec
    mjpeg.close();
    await client.request("close_view", { name: "orbit" });

    // Resume, let physics step a moment, then quit cleanly
    await client.request("resume");
    await new Promise((r) => setTimeout(r, 80));
    const stepped = await client.status();
    assert.ok(stepped.k > 0, `expected mock server to step, got k=${stepped.k}`);
    await client.request("quit");
  } finally {
    mjpeg?.close();
    client.close();
    await rt.stop(cfg);
  }
});
