// The viewer's panels (src/viewer.ts) without VS Code: a world that opens and closes views, a real HTTP stream, and a
// page that is the test ("vscode" is the stand-in, test/vscode_stub.ts).

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import type * as net from "node:net";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { Viewers } from "../src/viewer";
import type { WorldController } from "../src/world_controller";
import { type FakePanel, panels } from "./vscode_stub";

const wait = setTimeout; // the real one: the viewer's is the tests' to move
async function until(what: string, f: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (f()) return;
    await new Promise((r) => wait(r, 5));
  }
  assert.fail(`not within 2 s: ${what}`);
}

/** The world's streams (core/frame_streamer.py): /h264 sends two access units at once, /png a picture when told. */
class Streams {
  readonly open = new Set<http.ServerResponse>();
  status = 200;
  private readonly server = http.createServer((req, res) => {
    if (this.status !== 200) {
      res.writeHead(this.status).end();
      return;
    }
    this.open.add(res);
    res.on("close", () => this.open.delete(res));
    res.writeHead(200, { "X-Video-Codec": "avc1.4d401f" }).flushHeaders();
    if (req.url === "/h264") res.write(Buffer.concat([this.accessUnit(true, 1), this.accessUnit(false, 2)]));
  });

  listen = () => new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));

  url(path: string) {
    return `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/${path}`;
  }

  private accessUnit(key: boolean, ts: number) {
    const header = Buffer.alloc(13);
    header.writeUInt8(key ? 1 : 0, 0);
    header.writeBigUInt64BE(BigInt(ts), 1);
    header.writeUInt32BE(3, 9);
    return Buffer.concat([header, Buffer.from([0, 0, 1])]);
  }

  picture(n: number) {
    for (const res of this.open) {
      res.write(`--frame\r\nContent-Type: image/png\r\nContent-Length: 1\r\n\r\n${n}\r\n`);
    }
  }

  close() {
    this.server.closeAllConnections();
    this.server.close();
  }
}

/** A world that opens every view at `url`, and keeps what it was asked. */
class World extends EventEmitter {
  running = true;
  readonly state = { phase: "running", compiling: false, status: { paused: false } };
  readonly asked: string[] = [];
  transport = "h264_http";
  url = streams.url("h264");
  /** What an open_view waits for before it is answered. */
  answer: Promise<void> = Promise.resolve();

  async request(cmd: string, fields: { name: string; width?: number; height?: number }) {
    this.asked.push(`${cmd} ${fields.name}`);
    if (cmd !== "open_view") return {};
    await this.answer;
    return { url: this.url, transport: this.transport, width: fields.width ?? 64, height: fields.height ?? 48 };
  }
}

const streams = new Streams();
let world: World;
let viewers: Viewers;

function open(name: string): FakePanel {
  viewers.open(name);
  const page = panels[panels.length - 1];
  void page.say({ type: "ready" });
  return page;
}
const lastStatus = (page: FakePanel) => page.of("status").at(-1)?.text;

before(streams.listen);
after(() => streams.close());
beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
  streams.status = 200;
  world = new World();
  viewers = new Viewers(
    world as unknown as WorldController,
    () => {},
    async () => {},
  );
});
afterEach(async () => {
  viewers.dispose();
  mock.timers.reset();
  await until("every stream is let go", () => streams.open.size === 0);
});

test("a view: the stream's codec, then its access units as they were sent; its panel closed, the view is closed", async () => {
  const page = open("overview");
  await until("two access units", () => page.of("au").length === 2);
  assert.deepEqual(page.of("stream"), [
    { type: "stream", codec: "avc1.4d401f", width: 640, height: 360, pixelated: false },
  ]);
  const got = page.of("au").map((m) => [m.key, m.ts, [...(m.data as Uint8Array)]]);
  assert.deepEqual(got, [
    [true, 1, [0, 0, 1]],
    [false, 2, [0, 0, 1]],
  ]);
  assert.deepEqual(world.asked, ["open_view overview"]);
  page.dispose();
  assert.deepEqual(world.asked, ["open_view overview", "close_view overview"]);
});

test("a view whose stream cannot be had is asked for again until it can", async () => {
  streams.status = 503;
  const page = open("overview");
  await until("the refusal is said", () => /HTTP 503/.test(String(lastStatus(page))));
  world.url = "http://127.0.0.1:1/h264"; // nothing listens there
  mock.timers.tick(3000);
  await until("the refused connection is said", () => /ECONNREFUSED/.test(String(lastStatus(page))));
  streams.status = 200;
  world.url = streams.url("h264");
  mock.timers.tick(3000);
  await until("the stream plays", () => page.of("au").length === 2);
});

test("a stream that ends is said, and opened again", async () => {
  const page = open("overview");
  await until("the stream plays", () => page.of("au").length === 2);
  for (const res of streams.open) res.end();
  await until("its end is said", () => /stream ended/.test(String(lastStatus(page))));
  mock.timers.tick(3000);
  await until("it plays again", () => page.of("au").length === 4);
});

test("a hidden panel closes its view; shown again before the world has answered, it opens it anew", async () => {
  let answer = () => {};
  world.answer = new Promise((r) => (answer = r));
  const page = open("overview");
  await until("the view is asked for", () => world.asked.length === 1);
  page.show(false);
  page.show(true);
  void page.say({ type: "ready" }); // the page loaded again
  answer();
  await until("the stream plays", () => page.of("au").length === 2);
  assert.deepEqual(world.asked, ["open_view overview", "close_view overview", "open_view overview"]);
  page.show(false);
  assert.equal(world.asked.at(-1), "close_view overview");
});

test("pictures over a slow link: one on its way at a time, then the latest, not every one", async () => {
  world.transport = "mjpeg_http";
  world.url = streams.url("png");
  const page = open("r1/front");
  await until("the stream is there", () => streams.open.size === 1);
  let taken = () => {};
  page.take = () => new Promise((r) => (taken = () => r(true)));
  const shown = () => page.of("frame").map((m) => String.fromCharCode((m.data as Uint8Array)[0]));
  streams.picture(1);
  await until("the first picture", () => shown().length === 1);
  const panel = viewers.panels.get("r1/front")!;
  for (const n of [2, 3, 4]) streams.picture(n);
  await until("all four came in", () => panel.aus === 4);
  assert.deepEqual(shown(), ["1"]);
  taken();
  await until("the next one is sent", () => shown().length === 2);
  assert.deepEqual(shown(), ["1", "4"]);
});

test("the world is not running: the panel says so and plays once it is", async () => {
  world.running = false;
  world.state.phase = "stopped";
  const page = open("overview");
  assert.equal(lastStatus(page), "the world is not running");
  assert.deepEqual(world.asked, []);
  world.running = true;
  world.state.phase = "running";
  world.emit("change");
  await until("the stream plays", () => page.of("au").length === 2);
  world.emit("view", { name: "overview", open: false, why: "gone from world.yaml" });
  assert.equal(lastStatus(page), "closed by the world: gone from world.yaml");
});
