// The World Editor used at random (npm run test:explore [seconds]): Bombadil clicks, types and drags on its page and
// checks what must hold whatever is done (editor.properties.ts). What only this end can see is checked here: world.yaml
// stays a world, undo and redo bring back what was there, nothing goes elsewhere that an edit is not about, and what is
// refused is refused for a reason. Every other time the (mock) world runs along: it refuses nothing it is asked, and in
// the end has what world.yaml says.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { chromium } from "@playwright/test";
import { assetInfos } from "../../src/assets/store";
import { sceneOf } from "../../src/editor/editor_model";
import { SceneTree } from "../../src/editor/scene_tree";
import { compose, HERE, type Pose } from "../../src/shared/pose";
import type { WorldView } from "../../src/shared/types";
import { holderOf, pointsOf } from "../../src/shared/views";
import { asHolder, type EditorToHostMessage, type Staying, type ThingRef } from "../../src/shared/webview_protocol";
import type { WorldStatus } from "../../src/world_client";
import { parseWorld } from "../../src/world/io";
import { inStep, objectKey } from "../../src/world/world_sync";
import { type Block, glb, png } from "../model_files";
import { freePort, mockProblem, PageServer, TestWorld } from "./host";

const WORLD = `fw_world: 1
name: explored
objects:
  a: { box: [1, 1, 1], position: [-2, 0, 0.5] }
  b: { cylinder: { radius: 0.5, height: 1 }, position: [2, 1, 0.5], color: [0.9, 0.2, 0.2] }
  desk: { asset: fixlib/desk, position: [0, 2] }
  lamp: { cylinder: { radius: 0.1, height: 0.4 }, position: [0.5, 0.1], parent: desk }
  bell: { sphere: { radius: 0.1 }, position: [0.3, -0.2, 0], parent: door/leaf }
  cart: { box: [0.8, 0.6, 0.4], position: [3, 3, 0.2], static: false }
  crate: { box: [0.4, 0.4, 0.4], position: [0, 0], yaw: 20, parent: cart }
  wall: { box: [3, 0.2, 2], position: [0, -3.5, 1], locked: true, openings: { hole: { at: [1, 0], size: [0.4, 0.4] } } }
  plank: { box: [1, 0.3, 0.1], position: [0, 0, 1.3], rotation: [0, 20, 30], parent: wall }
  door:
    position: [-3, 2, 0]
    group:
      frame: { box: [0.2, 0.2, 2], position: [-0.1, 0, 1] }
      leaf:
        box: [1, 0.2, 2]
        position: [0.5, 0, 1]
        joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 110] }
      bolt: { box: [0.2, 0.1, 0.1], position: [0, 0.3, 1], joint: { type: slide, axis: [1, 0, 0] } }
  side:
    box: [2.4, 0.1, 2]
    position: [-4.5, -2, 1]
    yaw: 90
    openings:
      gate: { at: [0.3, -0.25], size: [0.9, 1.5] }
      window: { at: [-0.7, 0.2], size: [0.6, 0.6] }
  leaf:
    parent: side/gate
    box: [0.9, 0.05, 1.5]
    position: [0, 0, 0]
    joint: { type: hinge, at: [-0.45, 0, 0], range: [0, 90], start: 60 }
  sign: { box: [0.4, 0.05, 0.2], position: [0, 0, 1.2], parent: hall/door_s_1 }
  shelf: { file: shelf.glb, position: [-0.5, 3.6, 0], yaw: 180 }
  chest: { asset: fixlib/crate, position: [0.2, 0], parent: shelf, color: [0.2, 0.6, 0.3], scale: [0.5, 0.5, 1] }
  post: { cylinder: { radius: 0.1, height: 1 }, position: [0.2, 0.3], parent: fence/gap }
  cab: { asset: madelib/cabinet, position: [-5.4, 2.8], parts: { door: { joint: { start: -30 } } } }
  hook: { sphere: { radius: 0.05 }, position: [0.2, -0.1, 0.5], parent: cab/door }
  nook: { asset: madelib/kitchen, position: [-2.8, -1], parts: { desk: { yaw: 10 }, left/frame: { color: [0, 1, 0] } } }
  back: { asset: madelib/wall, position: [-2, 4.4], openings: { window: { at: [1.4, 0.3], size: [0.7, 0.7] } } }
  flap: { box: [0.6, 0.05, 0.6], position: [0, 0], parent: back/window, joint: { type: hinge, at: [-0.3, 0, 0] } }
  pair:
    group:
      one: { asset: madelib/cabinet, position: [0, 0], joint: { type: slide, axis: [1, 0, 0], range: [0, 0.5] } }
      two: { asset: madelib/cabinet, position: [0, 0.8], yaw: 180, parts: { door: { joint: null } } }
    position: [-5.4, 0.2]
layout:
  hall:
    room: { size: [3, 3], doors: [{ wall: s, at: 0.5 }, { wall: e, at: -0.6, width: 0.7, height: 1.8 }] }
    position: [5.5, 2.5, 0]
  fence:
    along:
      object: { box: [1, 0.1, 0.8] }
      path: [[0, 0], [2, 0], [2, 1.5]]
      stretch: true
      openings: { gap: { at: [1.2, 0], size: [0.6, 0.8] } }
    position: [3.5, -2.5, 0]
  row:
    along: { object: { box: [0.3, 0.3, 0.6], position: [0, 0, 0.3] }, path: [[0, 0], [2, 0]], every: 1 }
    position: [2, -1.5, 0]
  cabinets: { grid: { origin: [0, 0], count: [2, 1], step: [0.8, 1], asset: madelib/cabinet }, position: [1, -0.6] }
robots:
  r1: { robot: rover, position: [0, -2, 0], yaw: 0 }
  r2: { robot: rover, position: [0, 0, 0.5], yaw: 0, parent: a }
views:
  top: { position: [0, 0, 8], look_at: [0, 0, 0] }
  wide: { position: [-5.5, -3.8, 3], look_at: [-2, 0, 0.5], free: true }
  on_desk: { position: [0.6, -0.4, 1.5], look_at: [0, 0, 0.7], up: [0, 1, 1], parent: desk }
  in_cart: { position: [0, 0, 1], look_at: [1, 0, 0.6], parent: cart }
  on_leaf: { position: [0, -1, 0.4], look_at: [0, 0, 0], parent: door/leaf }
  chase: { follow: r1, offset: [-1.5, 0, 1], look_at: [1, 0, 0] }
  aboard: { follow: r2, mode: full, offset: [0.3, 0.5, 0.3], look_at: [2, 0.5, 0.3], smooth: 0 }
  lost: { follow: r9 }
`;

/** What is in shelf.glb, y up; fixlib/desk's model cannot be read, that of fixlib/crate can. */
const SHELF: Block[] = [
  { from: [-0.4, 0, -0.15], to: [0.4, 0.05, 0.15], look: [0.8, 0.5, 0.2] },
  { from: [-0.4, 0.05, -0.15], to: [-0.35, 1, 0.15], look: png([200, 120, 60]) },
];

/** Seconds one browser is used for, before another begins with the world as it was. After 6000 to 10000 looks at a page,
 * be it only a button, Chrome's debugger keeps Bombadil waiting for many seconds, after 15000 for so long that it gives
 * up. */
const ONE_BROWSER = 20; // some 3500 looks

/** What says nothing of the world (excluding `unread`, which is explicitly checked below). */
const ASIDE = ["ready", "previewMove", "previewJoint", "options", "openCommand", "togglePause", "wantFile"];
/** Expected validation refusals strictly from user-typed Inspector form edits (`update`) or `arrayObject`. */
const FORM_REASONS = new RegExp(
  [
    ...["must be", "must not be", "must have", "above 0", "stands on", "given by itself", "made of itself"],
    ...["give every", "cannot be stretched", "only roll it", "goes along the path", "are called so"],
    ...["leave nothing", "does not fit"],
  ].join("|"),
);
const ARRAY_REASONS = /needs 2 or more|give the step|stands on/;
/** Only known fixture asset whose model is intentionally unreadable in tests/fixtures. */
const KNOWN_UNREADABLE = new Set(["fixlib/desk"]);

const nameOf = ({ kind, name }: ThingRef): string => `${kind} ${name}`;

/** What an edit is about, and what of all that stands in the frames of that it leaves alone; of the others (a new one, a
 * copy, another parent, a lock, one less, a row of what was one) nothing goes elsewhere. */
function aboutWhat(m: EditorToHostMessage): { things: ThingRef[]; stays: Staying } {
  const stays = "alone" in m && !m.alone ? "none" : "all";
  if (m.type === "move") return { things: m.places, stays };
  if (m.type === "update") return { things: [m.ref], stays: m.stays };
  if (m.type === "backAgainst") return { things: [m.ref], stays };
  if (m.type === "arrange") return { things: m.things, stays };
  return { things: [], stays };
}

/** A world in the editor, and what is looked at of it at this end. */
class Explored {
  readonly world = new TestWorld(WORLD, true);
  /** What went wrong at this end. */
  readonly broken: string[] = [];
  /** How many of each kind of edit gave another world.yaml; of all of them. */
  readonly made: Record<string, number> = {};
  edits = 0;
  private over = false;
  /** world.yaml's texts as undo and redo go through them, and where it is among them. */
  private texts = [this.world.yaml];
  private at = 0;
  private readonly editor = this.world.editor();
  readonly server = new PageServer(
    () => this.editor.open(),
    (said) => this.heard(said as unknown as EditorToHostMessage),
  );

  /** `runs`: its world does, paused. */
  constructor(private readonly runs = false) {
    fs.writeFileSync(path.join(this.world.folder, "shelf.glb"), glb(SHELF));
  }

  async open(): Promise<string> {
    if (this.runs) await this.world.start(freePort(10));
    return (await this.server.listen()).url;
  }

  private checkChain = Promise.resolve();

  private publishTestState(): void {
    const { broken, edits, world, server } = this;
    try {
      const names = (all: object = {}) => Object.keys(all);
      const { objects, layout, robots, views } = world.now;
      const all = { objects: names(objects), layout: names(layout), robots: names(robots), views: names(views) };
      server.test({ broken, edits, ...all });
    } catch (e) {
      broken.push(`world.now invalid: ${String(e)}`);
      server.test({ broken, edits, objects: [], layout: [], robots: [], views: [] });
    }
    server.forget();
  }

  private heard(m: EditorToHostMessage): void {
    if (this.over) return;
    if (m.type === "ready") {
      setImmediate(() => this.publishTestState());
      return;
    }
    if (m.type === "unread") {
      if (!KNOWN_UNREADABLE.has(m.ref)) {
        this.broken.push(`unexpected unread ${m.kind} for ${m.ref}: ${m.why}`);
      }
      return;
    }
    if (ASIDE.includes(m.type)) return;
    this.edits++;
    // Serialize checks and wait for async live-world operations (`pauseFor` / `bringInLine`) so `this.check()`
    // runs in BOTH offline and live-world modes instead of being skipped when `this.runs` is true.
    this.checkChain = this.checkChain.then(async () => {
      if (this.over) return;
      await new Promise((r) => setImmediate(r));
      if (this.runs) await this.world.idle();
      try {
        this.check(m, this.world.yaml);
      } catch (e) {
        this.broken.push(`after ${JSON.stringify(m)}: world.yaml: ${String(e)}`);
      }
      this.publishTestState();
    });
  }

  private check(m: EditorToHostMessage, now: string): void {
    const { broken, texts, at } = this;
    const what = m.type;
    const refused = this.world.told.splice(0).filter((text) => text.startsWith("error:"));
    const allowed = what === "update" ? FORM_REASONS : what === "arrayObject" ? ARRAY_REASONS : undefined;
    for (const text of refused) {
      if (!allowed?.test(text)) broken.push(`unexpected refusal for ${what}: ${text}`);
    }
    if (what === "undo" || what === "redo") {
      const to = at + (what === "undo" ? -1 : 1);
      if (to < 0 || to >= texts.length) {
        if (now !== texts[at]) broken.push(`${what} with nothing to ${what} changed the world`);
        return;
      }
      if (now !== texts[to]) broken.push(`${what} gave\n${now}\nnot\n${texts[to]}`);
      this.at = to;
    } else if (refused.length) {
      if (now !== texts[at]) broken.push(`${what} was refused, and yet changed the world`);
    } else if (now !== texts[at]) {
      this.othersStay(m, texts[at], now);
      this.texts = [...texts.slice(0, at + 1), now].slice(-51); // the editor remembers 50
      this.at = this.texts.length - 1;
    } else return;
    this.made[what] = (this.made[what] ?? 0) + 1;
  }

  /** All that an edit is not about is where it was, to 2 mm: what is written has 0.1 mm, in its own frame. */
  private othersStay(m: EditorToHostMessage, before: string, now: string): void {
    const about = aboutWhat(m);
    const [was, is] = [before, now].map((text) => this.placesOf(text));
    const all = (ref: ThingRef): string[] => [nameOf(ref), ...(was.get(nameOf(ref))?.children ?? []).flatMap(all)];
    /** What goes with it: all that is in its frame, or only what is in the frame of a part of it. */
    const along = (ref: ThingRef): ThingRef[] =>
      (was.get(nameOf(ref))?.children ?? []).filter((it) => about.stays === "none" || it.inPart);
    const may = new Set(
      about.things.flatMap((ref) => [nameOf(ref), ...(about.stays === "all" ? [] : along(ref).flatMap(all))]),
    );
    for (const [name, { at }] of is) {
      const there = was.get(name)?.at ?? [];
      if (may.has(name)) continue;
      for (let i = 0; i < there.length; i++) {
        const off = Math.hypot(...there[i].p.map((v, axis) => v - (at[i]?.p[axis] ?? NaN)));
        const dot = Math.abs(there[i].q.reduce((sum, v, axis) => sum + v * (at[i]?.q[axis] ?? NaN), 0));
        if (!(off <= 2e-3) || !(dot >= 1 - 1e-3)) {
          this.broken.push(`${JSON.stringify(m)} moved ${name} (${off} m, dot=${dot})\n${before}\n${now}`);
        }
      }
    }
    if (m.type !== "delete" && m.type !== "arrayObject") {
      for (const name of was.keys()) {
        if (!is.has(name)) this.broken.push(`${JSON.stringify(m)} unexpectedly deleted ${name}`);
      }
    }
  }

  /** Where the things of a world are, and what a view looks at, and what goes with each; one that follows a robot that is
   * not there is nowhere. */
  private placesOf(text: string): Map<string, { at: Pose[]; children: (ThingRef & { inPart: boolean })[] }> {
    const w = parseWorld(text, this.world.file);
    const tree = new SceneTree(sceneOf(w), assetInfos(w.folder, path.join(w.folder, "no-global-libraries")));
    const frames = tree.frames();
    const placeOf = (ref: ThingRef): Pose[] => {
      const frame = tree.frameOf(ref, frames);
      if (!frame) return [];
      if (ref.kind !== "view") return [tree.pose(ref, frames)!];
      return pointsOf(tree.entry(ref) as WorldView).map((p) => compose(frame, { p, q: HERE.q }));
    };
    const childrenOf = (ref: ThingRef) =>
      tree.children(ref).map((it) => ({ ...it, inPart: !isDeepStrictEqual(holderOf(tree.entry(it)), asHolder(ref)) }));
    return new Map(tree.all().map((ref) => [nameOf(ref), { at: placeOf(ref), children: childrenOf(ref) }]));
  }

  /** Whether the world that ran along has come to be what world.yaml says. */
  private async checkWorld(): Promise<void> {
    await this.world.idle();
    const { ctl, now, refused, folder } = this.world;
    // Only tolerate genuine stale-preview target races (object/joint deleted or moved to a parent mid-drag),
    // never blanket-ignore NaN, out-of-range, protocol, or timeout errors.
    const stalePreview =
      /^(update_object_pose|set_object_joint): .*(unknown|no such|not found|not movable|in another)/i;
    const edits = refused.filter((text) => !stalePreview.test(text));
    this.broken.push(...edits.map((text) => `the world refused: ${text}`));
    const compiled = ctl.compile(now, path.join(folder, "assets", "robots"));
    const status = await ctl.request<WorldStatus>("status");
    const [has, views] = [status.views as Record<string, object>, compiled.ir.views];
    const isSo = ([name, v]: [string, object]) => isDeepStrictEqual({ ...has[name], ...v }, has[name]); // it has defaults
    if (Object.keys(has).length !== Object.keys(views).length || !Object.entries(views).every(isSo))
      this.broken.push(`the world's views are ${JSON.stringify(has)}, not ${JSON.stringify(views)}`);
    if (inStep(compiled, status)) return;
    const should = compiled.ir.objects;
    const is = status.objects ?? {};
    for (const name of new Set([...Object.keys(should), ...Object.keys(is)])) {
      const [a, b] = [should, is].map((all) => (all[name] ? objectKey(all[name]) : "nothing"));
      if (a !== b) this.broken.push(`${name}: world.yaml has ${a}, the world ${b}`);
    }
    this.broken.push("the world is not what world.yaml says");
  }

  async close(): Promise<void> {
    this.over = true; // the browser is gone: what is still on its way from it counts no more
    this.server.close();
    await this.checkChain;
    if (this.runs) await this.checkWorld();
    await this.world.close();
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
function explore(url: string, seconds: number): Promise<number> {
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
      ...[url, path.join(root, "test", "ui", "editor.properties.ts")],
    ],
    { env: { ...process.env, CHROME: chrome }, stdio: "inherit" },
  );
  return new Promise((r) => run.on("exit", (c) => r(c ?? 1)));
}

async function main(): Promise<number> {
  const seconds = Number(process.argv[2] ?? 60);
  if (!(seconds > 0)) {
    const explored = new Explored(!mockProblem); // by hand
    console.log(`the World Editor on ${explored.world.file}: ${await explored.open()}`);
    return new Promise(() => {});
  }
  fs.writeFileSync(chrome, `#!/bin/sh\nexec "${browser()}" --enable-unsafe-swiftshader "$@"\n`, { mode: 0o755 });
  const made: Record<string, number> = {};
  let [code, edits] = [0, 0];
  if (mockProblem) {
    if (process.env.CI) throw new Error(`mock backend required for explore in CI: ${mockProblem}`);
    console.log(`the world does not run along: ${mockProblem}`);
  }
  let runs = false;
  for (let left = seconds; left > 0 && !code; left -= ONE_BROWSER) {
    const explored = new Explored(runs);
    code = await explore(await explored.open(), Math.min(left, ONE_BROWSER));
    await explored.close();
    for (const text of explored.broken) console.error(`BROKEN ${text}`);
    if (explored.broken.length) code ||= 1;
    edits += explored.edits;
    for (const [what, n] of Object.entries(explored.made)) made[what] = (made[what] ?? 0) + n;
    runs = !runs && !mockProblem;
  }
  if (!code && edits === 0) {
    console.error("BROKEN explore ran with 0 edits recorded");
    code = 1;
  }
  const kinds = Object.entries(made).map(([what, n]) => `${what} ${n}`);
  console.log(`${edits} edits; those that gave another world.yaml: ${kinds.join(", ")}; npx bombadil trace ${trace}`);
  return code;
}

void main().then((code) => process.exit(code));
