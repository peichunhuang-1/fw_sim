// What the extension does often, or on much, timed (npm run bench [words ...]: only those whose names have one of them).
// To compare two versions, run it on each, one after the other on the same machine.

import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Bench } from "tinybench";
import { listLibraries } from "../src/assets/store";
import { loadRobotFolder } from "../src/robot_yaml";
import { editWorldFile, parseWorld } from "../src/world/io";
import { type AssetInfo } from "../src/shared/types";
import { lintWorld } from "../src/world/lint";
import { wire } from "../src/world/wire";
import { WorldClient } from "../src/world_client";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-bench-"));
const OBJECTS = 300;

/** A furnished floor: boxes with a colour, and assets of a library that is linked to the world. */
function worldText(): string {
  const objects = Array.from({ length: OBJECTS }, (_, i) => {
    const at = `position: [${(i % 20) * 1.5}, ${Math.floor(i / 20) * 1.5}, 0.5]`;
    return i % 3
      ? `  box${i}: { box: [0.5, 0.5, 1], ${at}, color: [0.8, 0.${i % 10}, 0.2] } # number ${i}`
      : `  asset${i}:\n    asset: lib/a${i}\n    ${at}\n    yaw: ${i % 360}`;
  });
  return `fw_world: 1\nname: floor\nobjects:\n${objects.join("\n")}\nrobots:\n  r1: { robot: rover, position: [0, -2, 0] }\n`;
}

function library(): void {
  const dir = path.join(tmp, "libraries", "lib");
  for (let i = 0; i < OBJECTS; i++) {
    const asset = path.join(dir, "assets", `a${i}`);
    fs.mkdirSync(asset, { recursive: true });
    fs.writeFileSync(path.join(asset, "model.usda"), "");
    fs.writeFileSync(
      path.join(asset, "asset.yaml"),
      `fw_asset: 2\nname: a${i}\ncategory: furniture\ntags: [wood, kitchen]\nmodel: { default: model.usda }\n` +
        `bbox: [0.5, 0.5, 1]\nplacement: floor\nclearance: { front: 0.6 }\nstatic: true\nmass: ${i + 1}\n` +
        `license: CC0-1.0\nsource: { url: "https://example.com/a${i}", author: somebody }\n`,
    );
  }
  fs.writeFileSync(path.join(dir, "library.yaml"), "fw_asset_lib: 1\nname: lib\n");
}

/** A world server's end of the control channel, that says `text` to whoever connects and hangs up. */
async function says(text: string): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((s) => s.end(text));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

async function main(): Promise<void> {
  const file = path.join(tmp, "world.yaml");
  const text = worldText();
  fs.writeFileSync(file, text);
  library();
  const world = parseWorld(text, file);
  const info: AssetInfo = { bbox: [0.5, 0.5, 1], placement: "floor" };
  const assets = new Map(Object.values(world.objects).flatMap((o) => (o.asset ? [[o.asset, info] as const] : [])));
  const views = { chase: { fps: 30, shown: 30, sent: 30, dropped: 0 } };
  const tick = { event: "tick", k: 1, t_ns: 1, rtf: 1, paused: false, waiting: [], step_ms: 1, render_ms: 1, views };
  const channel = await says(`${JSON.stringify(tick)}\n`.repeat(20_000));
  let x = 0;

  const bench = new Bench({ time: 1000, warmupTime: 200 });
  const words = process.argv.slice(2);
  const add = (name: string, run: () => unknown): void => {
    if (!words.length || words.some((w) => name.includes(w))) bench.add(name, run);
  };
  add(`world.yaml of ${OBJECTS} objects read`, () => parseWorld(text, file));
  add(`one of its objects moved`, () => editWorldFile(file, (d) => d.setIn(["objects", "box1", "position", 0], ++x)));
  add(`it linted`, () => lintWorld(world, assets));
  add(`it as the world server gets it`, () => JSON.stringify(wire(world, (robot) => robot)));
  add(`a library of ${OBJECTS} assets listed`, () => listLibraries(tmp, path.join(tmp, "none")));
  add(`a robot.yaml read and checked`, () => loadRobotFolder(path.resolve(__dirname, "../../../examples/rover")));
  add(`20,000 lines of the control channel read`, async () => {
    const client = new WorldClient("127.0.0.1", channel.port);
    const over = new Promise((done) => client.on("close", done));
    await client.connect();
    await over;
  });
  await bench.run();
  console.table(
    bench.tasks.map((t) => {
      const r = t.result;
      if (r.state !== "completed")
        throw new Error(`${t.name}: ${r.state}`, { cause: "error" in r ? r.error : undefined });
      return { what: t.name, "median ms": +r.latency.p50.toFixed(3), "99% ms": +r.latency.p99.toFixed(3) };
    }),
  );
  channel.close();
}

void main().finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
