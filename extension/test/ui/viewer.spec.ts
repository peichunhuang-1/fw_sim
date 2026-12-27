// A view's panel as a user has it: the mock world's pictures and its free camera, and H.264 the browser decodes itself.

import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import type { Page } from "@playwright/test";
import type { FixedView } from "../../src/shared/types";
import { drag, expect, test } from "./fixtures";
import { freePort, mockProblem, type PageServer, type TestWorld, viewerPage } from "./host";

const WORLD = `fw_world: 1
name: views
objects:
  wall: { box: [0.2, 2, 1], position: [2, 0, 0.5], yaw: 30 }
views:
  orbit: { position: [5, 0, 2], look_at: [0, 0, 0], parent: wall, free: true }
  fixed: { position: [5, 0, 2], look_at: [0, 0, 0] }
`;
const status = (page: Page) => page.locator("#status");

/** The colours of the canvas, one of every few pixels. */
const colours = (page: Page) =>
  page.locator("#c").evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
    const seen = new Set<string>();
    for (let i = 0; i < data.length; i += 4 * 7) seen.add(data.slice(i, i + 3).join());
    return seen.size;
  });

test.describe("a view of the mock world", () => {
  test.skip(mockProblem !== undefined, mockProblem);
  let world: TestWorld;
  test.beforeEach(async ({ makeWorld }, info) => {
    world = makeWorld(WORLD);
    await world.start(freePort(info.parallelIndex));
  });

  test("shows its pictures and how fast they come, in short or in full, as it was left", async ({ page, show }) => {
    const server = await show(viewerPage(world, "fixed"));
    await expect.poll(() => colours(page)).toBeGreaterThan(3);
    await expect(status(page)).toHaveText("paused");
    await world.ctl.request("resume");
    await expect(status(page)).toBeHidden();
    const stats = page.locator("#stats");
    await expect(stats).toHaveText(/^\d+ fps/);
    await stats.click();
    await expect(stats).toHaveText(/^world .* render .*\nreceived .*\nshown .* fps · 1280×720/);
    await page.reload(); // hidden and shown again
    await expect(stats).toHaveText(/received/);
    expect(server.of("error")).toEqual([]);
    await page.setViewportSize({ width: 500, height: 300 });
    await expect(stats).toHaveText(/640×360/); // the world renders what the panel can show
  });

  test("the mouse moves a free camera, and only that one", async ({ page, show }) => {
    const free = await show(viewerPage(world, "orbit"));
    await expect(page.locator("#hint")).toHaveText(/Drag: orbit/);
    const camera = async () =>
      world.ctl.request<{ camera: Record<"position" | "look_at", number[]> }>("open_view", {
        name: "orbit",
        width: 1280, // as it is open: another size would open it anew
        height: 720,
      });
    const away = (c: Record<"position" | "look_at", number[]>) =>
      Math.hypot(...c.position.map((v, i) => v - c.look_at[i]));

    await drag(page, [600, 400], [700, 450]);
    await expect.poll(async () => (await camera()).camera.position[1]).toBeLessThan(-1);
    const turned = (await camera()).camera;
    expect(turned.look_at).toEqual([0, 0, 0]);
    expect(away(turned)).toBeCloseTo(Math.hypot(5, 2), 2);

    await drag(page, [600, 400], [700, 400], "right");
    await expect.poll(async () => (await camera()).camera.look_at).not.toEqual([0, 0, 0]);
    expect(away((await camera()).camera)).toBeCloseTo(Math.hypot(5, 2), 2);

    await page.mouse.wheel(0, 500);
    await expect.poll(async () => away((await camera()).camera)).toBeGreaterThan(8);

    await page.mouse.dblclick(600, 400);
    await expect.poll(async () => (await camera()).camera.position).toEqual([5, 0, 2]);
    await expect(page.locator("#hint")).not.toHaveClass(/on/); // it goes by itself
    const moves = free.of("move").length;

    const fixed = await show(viewerPage(world, "fixed"));
    await expect.poll(() => colours(page)).toBeGreaterThan(3);
    await drag(page, [600, 400], [700, 450]);
    await page.mouse.wheel(0, 500);
    expect([free.of("move").length, fixed.of("move").length]).toEqual([moves, 0]);
  });

  test("where the mouse moved a free camera is saved to world.yaml, and then it is back there", async ({
    page,
    show,
  }) => {
    await show(viewerPage(world, "orbit"));
    const save = page.locator("#save");
    await expect.poll(() => colours(page)).toBeGreaterThan(3);
    await expect(save).toBeHidden(); // it is where world.yaml has it
    await drag(page, [600, 400], [700, 450]);
    await expect(save).toBeVisible();
    await page.reload(); // hidden and shown again: the world has it there still
    await expect(save).toBeVisible();
    expect(world.yaml).toBe(WORLD);
    await save.click();
    await expect(save).toBeHidden();
    const { orbit, fixed } = world.now.views;
    expect(orbit).toMatchObject({ look_at: [0, 0, 0], free: true });
    const [x, y, z] = (orbit as FixedView).position;
    expect([x < 5, y < -1, z > 2.5]).toEqual([true, true, true]);
    expect(world.yaml).toBe(WORLD.replace("[5, 0, 2]", `[${x}, ${y}, ${z}]`));
    expect(fixed).toMatchObject({ position: [5, 0, 2] });

    await drag(page, [600, 400], [500, 400]);
    await expect(save).toBeVisible();
    await page.mouse.dblclick(600, 400);
    await expect(save).toBeHidden();
    const { camera } = await world.ctl.request<{ camera: object }>("open_view", {
      name: "orbit",
      width: 1280,
      height: 720,
    });
    expect(camera).toMatchObject({ position: [x, y, z], moved: false });
  });

  test("one that cannot be saved says why, and is asked for again", async ({ page, show }) => {
    await show(viewerPage(world, "orbit"));
    await expect.poll(() => colours(page)).toBeGreaterThan(3);
    await drag(page, [600, 400], [700, 450]);
    fs.writeFileSync(world.file, WORLD.replace("orbit:", "other:"));
    await page.locator("#save").click();
    await expect
      .poll(() => world.told.splice(0))
      .toEqual(["error: fw sim: world.yaml has no fixed view orbit any more"]);
    await expect(page.locator("#save")).toBeVisible();
  });

  test("says when the world stops, and plays again when it runs again", async ({ page, show }, info) => {
    await show(viewerPage(world, "fixed"));
    await expect(status(page)).toHaveText("paused");
    await world.ctl.stop();
    await expect(status(page)).toHaveText("the world is not running");
    await expect(page.locator("#c")).toHaveClass(/idle/);
    await world.start(freePort(info.parallelIndex));
    await expect(status(page)).toHaveText("paused");
    await expect(page.locator("#c")).not.toHaveClass(/idle/);
  });
});

test.describe("H.264", () => {
  // 64 x 48, two access units in red and two in green, a key frame first in each pair
  const RED = [
    "AAAAAWdCwAqmERHoQAAAAwBAAAAPI8SJhGAAAAABaMhCBEsgAAAAAWWIggJeIxQABG5jgACF7HAAEnK+++uuuuuuuvA=",
    "AAAAAUGaHAY8bA==",
  ].map((s) => Buffer.from(s, "base64"));
  const GREEN = [
    "AAAAAWdCwAqmERHoQAAAAwBAAAAPI8SJhGAAAAABaMhCBEsgAAAAAWWIgQCfiI4UY4AAhTxwABDbk5OTqFa6666668A=",
    "AAAAAUGaHAV8bA==",
  ].map((s) => Buffer.from(s, "base64"));

  /** A world with one view, whose stream is the test's to write. */
  class Stream {
    codec = "avc1.42c00a";
    private readonly watching = new Set<http.ServerResponse>();
    private readonly server = http.createServer((_req, res) => {
      res.writeHead(200, { "X-Video-Codec": this.codec }).flushHeaders();
      this.watching.add(res);
    });
    private ts = 0n;

    async listen(world: TestWorld): Promise<this> {
      await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/stream`;
      const { ctl } = world;
      Object.defineProperty(ctl, "running", { value: true });
      ctl.request = async <T>(cmd: string): Promise<T> =>
        (cmd === "open_view" ? { url, transport: "h264_http", width: 64, height: 48 } : {}) as T;
      return this;
    }

    async send(key: boolean, data: Buffer): Promise<void> {
      await expect.poll(() => this.watching.size).toBeGreaterThan(0);
      const header = Buffer.alloc(13);
      header.writeUInt8(key ? 1 : 0, 0);
      header.writeBigUInt64BE((this.ts += 33_333n), 1);
      header.writeUInt32BE(data.length, 9);
      for (const res of this.watching) res.write(Buffer.concat([header, data]));
    }

    close(): void {
      this.server.closeAllConnections();
      this.server.close();
    }
  }

  let stream: Stream;
  let world: TestWorld;
  let server: PageServer;
  test.beforeEach(async ({ makeWorld }) => {
    world = makeWorld(WORLD);
    stream = await new Stream().listen(world);
    server = viewerPage(world, "fixed");
  });
  test.afterEach(() => stream.close());

  /** The colour in the middle: "red", "green" or neither. */
  const colour = (page: Page) =>
    page.locator("#c").evaluate((c: HTMLCanvasElement) => {
      const [r, g] = c.getContext("2d")!.getImageData(c.width / 2, c.height / 2, 1, 1).data;
      return r > 150 && g < 100 ? "red" : g > 150 && r < 100 ? "green" : `${r},${g}`;
    });

  test("is decoded and drawn from the first key frame on", async ({ page, show }) => {
    await show(server);
    await stream.send(false, GREEN[1]); // of a key frame sent before this page watched
    await stream.send(true, RED[0]);
    await stream.send(false, RED[1]);
    await expect.poll(() => colour(page)).toBe("red");
    await stream.send(true, GREEN[0]);
    await expect.poll(() => colour(page)).toBe("green");
    await expect.poll(() => server.of("stats").at(-1)).toMatchObject({ decoded: 3, errors: 0 });
  });

  test("goes on at the next key frame after one that is broken", async ({ page, show }) => {
    await show(server);
    await stream.send(true, RED[0]);
    await expect.poll(() => colour(page)).toBe("red");
    await stream.send(true, Buffer.concat([RED[0].subarray(0, 30), Buffer.alloc(40, 0xff)]));
    await expect.poll(() => server.of("error").length).toBe(1);
    await stream.send(false, GREEN[1]);
    await stream.send(true, GREEN[0]);
    await expect.poll(() => colour(page)).toBe("green");
    expect(server.of("error").length).toBe(1);
  });

  test("that the browser cannot decode is said once, not tried without end", async ({ page, show }) => {
    stream.codec = "hvc1.1.6.L93.B0";
    await show(server);
    await expect(status(page)).toContainText("video (hvc1.1.6.L93.B0) cannot be decoded here");
    await page.waitForTimeout(500);
    expect(server.of("error").length).toBe(3);
  });
});
