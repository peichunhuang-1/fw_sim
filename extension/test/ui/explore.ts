// The World Editor used at random (npm run test:explore [seconds]): Bombadil clicks, types and drags on its page and
// checks what must hold whatever is done (editor.properties.ts). What only this end can see is checked here: world.yaml
// stays a world, undo and redo bring back what was there, and what is refused is refused for a reason.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { chromium } from "@playwright/test";
import { PageServer, TestWorld } from "./host";

const WORLD = `fw_world: 1
name: explored
objects:
  a: { box: [1, 1, 1], position: [-2, 0, 0.5] }
  b: { cylinder: { radius: 0.5, height: 1 }, position: [2, 1, 0.5], color: [0.9, 0.2, 0.2] }
  desk: { asset: fixlib/desk, position: [0, 2] }
  door:
    position: [-3, 2, 0]
    group:
      frame: { box: [0.2, 0.2, 2], position: [-0.1, 0, 1] }
      leaf:
        box: [1, 0.2, 2]
        position: [0.5, 0, 1]
        joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 110] }
      bolt: { box: [0.2, 0.1, 0.1], position: [0, 0.3, 1], joint: { type: slide, axis: [1, 0, 0] } }
robots:
  r1: { robot: rover, position: [0, -2, 0], yaw: 0 }
`;

/** Seconds one browser is used for, before another goes on with the same world. After 6000 to 10000 looks at a page, be
 * it only a button, Chrome's debugger keeps Bombadil waiting for many seconds, after 15000 for so long that it gives up. */
const ONE_BROWSER = 20; // some 3500 looks

const world = new TestWorld(WORLD, true);
const editor = world.editor();
/** What went wrong at this end. */
const broken: string[] = [];
let edits = 0;

/** world.yaml's texts as undo and redo go through them, and where it is among them. */
let texts = [world.yaml];
let at = 0;

const server = new PageServer(
  () => editor.open(),
  (m) => {
    if (["ready", "previewPose", "previewJoint", "openCommand", "togglePause"].includes(m.type)) return;
    edits++;
    // the panel has dealt with it by the next turn: the world does not run
    setImmediate(() => {
      try {
        check(m.type, world.yaml);
      } catch (e) {
        broken.push(`after ${JSON.stringify(m)}: world.yaml: ${String(e)}`);
      }
      server.test({ broken, edits, objects: Object.keys(world.now.objects), robots: Object.keys(world.now.robots) });
      server.forget();
    });
  },
);

function check(what: string, now: string): void {
  const refused = world.told.splice(0).filter((text) => text.startsWith("error:"));
  for (const text of refused) {
    if (!/must be|must have|above 0|needs 2 or more|give the step|stands on/.test(text))
      broken.push(`${what}: ${text}`);
  }
  if (what === "undo" || what === "redo") {
    const to = at + (what === "undo" ? -1 : 1);
    if (to < 0 || to >= texts.length) {
      if (now !== texts[at]) broken.push(`${what} with nothing to ${what} changed the world`);
      return;
    }
    if (now !== texts[to]) broken.push(`${what} gave\n${now}\nnot\n${texts[to]}`);
    at = to;
  } else if (refused.length) {
    if (now !== texts[at]) broken.push(`${what} was refused, and yet changed the world`);
  } else if (now !== texts[at]) {
    texts = [...texts.slice(0, at + 1), now].slice(-51); // the editor remembers 50
    at = texts.length - 1;
  }
}

/** Playwright's Chromium, as npx playwright install --only-shell chromium puts it there; $CHROME: another. */
function browser(): string {
  if (process.env.CHROME) return process.env.CHROME;
  const browsers = path.resolve(chromium.executablePath(), "../../..");
  const shell = fs
    .readdirSync(browsers, { recursive: true, encoding: "utf8" })
    .find((f) => path.basename(f) === "chrome-headless-shell");
  if (!shell) throw new Error("no Chromium: npx playwright install --only-shell chromium");
  return path.join(browsers, shell);
}

const root = path.resolve(__dirname, "../../..");
const trace = path.join(root, "dist", "test", "explored.trace");
/** The browser with WebGL, drawn by the processor, as Playwright starts it: without, the 3D preview is only a note.
 * Bombadil knows it by this name. */
const chrome = path.join(root, "dist", "test", "ui", "chrome-headless-shell");

/** Bombadil in a browser of its own for so long; what it exits with. */
function explore(seconds: number): Promise<number> {
  const run = spawn(
    path.join(root, "node_modules", ".bin", "bombadil"),
    [
      ...[
        "browser",
        "test",
        "--headless",
        "--chrome-variant",
        "headless-shell",
        "--no-sandbox",
        "--no-screenshots",
        "--exit-on-violation",
      ],
      ...["--time-limit", `${seconds}s`, "--width", "1280", "--height", "800"],
      ...["--output-path", trace, "--output-path-overwrite"],
      ...[server.url, path.join(root, "test", "ui", "editor.properties.ts")],
    ],
    { env: { ...process.env, CHROME: chrome }, stdio: "inherit" },
  );
  return new Promise((r) => run.on("exit", (c) => r(c ?? 1)));
}

async function main(): Promise<number> {
  await server.listen();
  const seconds = Number(process.argv[2] ?? 60);
  if (!(seconds > 0)) {
    console.log(`the World Editor on ${world.file}: ${server.url}`); // by hand
    return new Promise(() => {});
  }
  fs.writeFileSync(chrome, `#!/bin/sh\nexec "${browser()}" --enable-unsafe-swiftshader "$@"\n`, { mode: 0o755 });
  let code = 0;
  for (let left = seconds; left > 0 && !code; left -= ONE_BROWSER) code = await explore(Math.min(left, ONE_BROWSER));
  for (const text of broken) console.error(`BROKEN ${text}`);
  console.log(`${edits} edits of world.yaml, ${texts.length} of its texts remembered; npx bombadil trace ${trace}`);
  return code || (broken.length ? 1 : 0);
}

void main().then(async (code) => {
  server.close();
  await world.close();
  process.exit(code);
});
