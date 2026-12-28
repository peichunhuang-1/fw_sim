// A real backend end to end: spawns `python -m fw_world --backend <mujoco|genesis> --no-ros` via
// LocalProcessRuntime, verifies Control Protocol v2 (rebuild_on_pause, reload_world, update_object_pose,
// stepping) and real offscreen rendering over a view.
//   FW_SIM_E2E_BACKEND  mujoco (default; npm run test:mujoco-e2e) or genesis (tests/check_genesis.sh)
//   FW_SIM_TEST_PYTHON  a Python with the backend's requirements (default: the world's own lookup)
// Genesis compiles its kernels at the first build: minutes, so its waits are longer.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { H264HttpClient, type ImageFrame, MjpegClient } from "../src/http_stream";
import { type AccessUnit } from "../src/rtsp";
import { LocalProcessRuntime } from "../src/runtime/local_runtime";
import { DEFAULTS } from "../src/settings";
import { WorldClient } from "../src/world_client";

const REPO = path.resolve(__dirname, "..", "..", "..");
const WORLD_DIR = path.join(REPO, "world");
const ROVER_YAML = path.join(REPO, "examples", "rover", "robot.yaml");
const BACKEND: "mujoco" | "genesis" = process.env.FW_SIM_E2E_BACKEND === "genesis" ? "genesis" : "mujoco";
const SLOW = BACKEND === "genesis";
const NAME = BACKEND === "genesis" ? "Genesis" : "MuJoCo";
const FRAME_MS = SLOW ? 60_000 : 5000;

test(`LocalProcessRuntime + real ${NAME} backend + WorldClient + a view E2E`, async () => {
  const controlPort = 28611; // below what Linux gives to outgoing connections (32768 and up)
  const viewPort = 28620;
  const pythonPath = process.env.FW_SIM_TEST_PYTHON ?? "";
  const cfg = { ...DEFAULTS, backend: BACKEND, pythonPath, controlPort, viewPort, startPaused: true };
  const rt = new LocalProcessRuntime(BACKEND, true);
  const worldIR = {
    fw_world: 1,
    name: `${BACKEND}_e2e`,
    physics_dt: 0.002,
    geo_origin: { lat: 47.3977, lon: 8.5456, alt: 488.0 },
    ground: true,
    light: 1000,
    objects: { wall: { box: [0.2, 2, 1], position: [2, 0, 0.5] } },
    robots: { r1: { robot_yaml: ROVER_YAML, position: [0, 0, 0.15], yaw: 0 } },
    views: { overview: { position: [-3, -3, 2], look_at: [0, 0, 0.3], fov: 70 } },
  };
  const logs: string[] = [];
  const client = new WorldClient("127.0.0.1", controlPort);
  let mjpeg: MjpegClient | undefined;
  let h264: H264HttpClient | undefined;
  try {
    await rt.start(cfg, WORLD_DIR, path.dirname(ROVER_YAML), { folder: REPO, json: JSON.stringify(worldIR) }, (l) =>
      logs.push(l),
    );
    await client.connectWithin(SLOW ? 600_000 : 15_000);

    const status = await client.status();
    assert.equal(status.backend, BACKEND);
    assert.equal(status.protocol_version, 2);
    assert.equal(status.paused, true);
    assert.equal(status.capabilities?.hot_edit_topology, "rebuild_on_pause");
    assert.equal(status.instances.length, 1);
    assert.equal(status.instances[0].ns, "r1");

    // Fast pose update while paused
    await client.request("update_object_pose", { name: "wall", position: [2.5, 0.5, 0.5] });
    assert.deepEqual((await client.status()).objects?.wall?.position, [2.5, 0.5, 0.5]);

    // Full reload_world with a second robot (tests MjSpec multi-robot recompile over protocol v2)
    const updatedIR = {
      ...worldIR,
      robots: {
        ...worldIR.robots,
        r2: { robot_yaml: ROVER_YAML, position: [0, 1.5, 0.15], yaw: 90 },
      },
    };
    const reloaded = await client.request<{ instances: unknown[] }>("reload_world", { world: updatedIR });
    assert.equal(reloaded.instances.length, 2);

    // Open view and receive a real rendered frame (H.264 when PyAV is installed, else JPEG/PNG fallback)
    const opened = await client.request<{
      url: string;
      transport: string;
    }>("open_view", { name: "overview", width: 160, height: 120 });
    if (opened.transport === "h264_http") {
      h264 = new H264HttpClient(opened.url);
      const gotAu = new Promise<AccessUnit>((resolve) => h264!.once("au", resolve));
      await h264.start(FRAME_MS);
      const au = await Promise.race([
        gotAu,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`no H.264 frame from ${NAME} within ${FRAME_MS} ms`)), FRAME_MS),
        ),
      ]);
      assert.equal(au.key, true);
      assert.ok(au.data.length > 0);
      h264.close();
    } else {
      assert.equal(opened.transport, "mjpeg_http");
      mjpeg = new MjpegClient(opened.url);
      const gotFrame = new Promise<ImageFrame>((resolve) => mjpeg!.once("frame", resolve));
      await mjpeg.start(FRAME_MS);
      const frame = await Promise.race([
        gotFrame,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`no image frame from ${NAME} within ${FRAME_MS} ms`)), FRAME_MS),
        ),
      ]);
      assert.ok(frame.mime === "image/png" || frame.mime === "image/jpeg");
      assert.ok(frame.data.length > 0);
      mjpeg.close();
    }
    await client.request("close_view", { name: "overview" });

    // Resume, verify physics advances, then quit cleanly
    await client.request("resume");
    await new Promise((r) => setTimeout(r, SLOW ? 3000 : 80));
    const stepped = await client.status();
    assert.ok(stepped.k > 0, `expected ${NAME} to step, got k=${stepped.k}`);
    await client.request("quit");
  } finally {
    h264?.close();
    mjpeg?.close();
    client.close();
    await rt.stop(cfg);
  }
});
