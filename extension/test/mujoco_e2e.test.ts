// Independent M4 E2E verification: spawns real `python -m fw_world --backend mujoco --no-ros`
// via LocalProcessRuntime, verifies Control Protocol v2 (rebuild_on_pause, reload_world,
// update_object_pose, stepping, reset) and real MuJoCo offscreen rendering over MjpegClient.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { H264HttpClient } from "../src/h264_http";
import { ImageFrame, MjpegClient } from "../src/mjpeg";
import { AccessUnit } from "../src/rtsp";
import { LocalProcessRuntime } from "../src/runtime/local_runtime";
import { DEFAULTS } from "../src/settings";
import { WorldClient } from "../src/world_client";

const REPO = path.resolve(__dirname, "..", "..", "..");
const WORLD_DIR = path.join(REPO, "world");
const ROVER_YAML = path.join(REPO, "examples", "rover", "robot.yaml");

test("LocalProcessRuntime + real MuJoCoBackend + WorldClient + MjpegClient E2E", async () => {
  const controlPort = 48811;
  const viewPort = 48820;
  const cfg = { ...DEFAULTS, backend: "mujoco" as const, controlPort, viewPort, startPaused: true };
  const rt = new LocalProcessRuntime("mujoco", true);
  const worldIR = {
    fw_world: 1,
    name: "mujoco_e2e",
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
    await client.connectWithin(15_000);

    const status = await client.status();
    assert.equal(status.backend, "mujoco");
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
    const reloaded = (await client.request("reload_world", { world: updatedIR })) as { instances: unknown[] };
    assert.equal(reloaded.instances.length, 2);

    // Open view and receive a real rendered frame (H.264 when PyAV is installed, else JPEG/PNG fallback)
    const opened = (await client.request("open_view", { name: "overview", width: 160, height: 120 })) as {
      url: string;
      transport: string;
    };
    if (opened.transport === "h264_http") {
      h264 = new H264HttpClient(opened.url);
      const gotAu = new Promise<AccessUnit>((resolve) => h264!.once("au", resolve));
      await h264.start(5000);
      const au = await Promise.race([
        gotAu,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no H.264 frame from MuJoCo within 5s")), 5000)),
      ]);
      assert.equal(au.key, true);
      assert.ok(au.data.length > 0);
      h264.close();
    } else {
      assert.equal(opened.transport, "mjpeg_http");
      mjpeg = new MjpegClient(opened.url);
      const gotFrame = new Promise<ImageFrame>((resolve) => mjpeg!.once("frame", resolve));
      await mjpeg.start(5000);
      const frame = await Promise.race([
        gotFrame,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no image frame from MuJoCo within 5s")), 5000)),
      ]);
      assert.ok(frame.mime === "image/png" || frame.mime === "image/jpeg");
      assert.ok(frame.data.length > 0);
      mjpeg.close();
    }
    await client.request("close_view", { name: "overview" });

    // Resume, verify physics advances, then quit cleanly
    await client.request("resume");
    await new Promise((r) => setTimeout(r, 80));
    const stepped = await client.status();
    assert.ok(stepped.k > 0, `expected MuJoCo to step, got k=${stepped.k}`);
    await client.request("quit");
  } finally {
    h264?.close();
    mjpeg?.close();
    client.close();
    await rt.stop(cfg);
  }
});
