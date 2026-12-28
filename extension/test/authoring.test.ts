// The authoring tools from the extension: the bridge to `fw-sim` (answers, errors, the MCP entry), the import
// dialog's flags against the real CLI parser and its size preview, and the World Editor's undo of a row it made.
// "vscode" is the stand-in (test/vscode_stub.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { listLibraries } from "../src/assets/store";
import { authoringArgs, AuthoringError, mcpServerEntry, runAuthoring } from "../src/authoring/cli_bridge";
import { importArgs, type ImportChoice, sizeAfter } from "../src/authoring/import_args";
import { importPage } from "../src/authoring/import_panel";
import { registerAuthoringCommands } from "../src/commands/authoring_commands";
import { registerImportAssetCommand } from "../src/commands/import_asset_command";
import { WorldEditor } from "../src/editor/world_editor";
import { Robots } from "../src/robots";
import { managedPythonPath } from "../src/runtime/env_manager";
import { ASSET_MODEL_SUFFIXES } from "../src/shared/constants";
import type { World, WorldObject, WorldView } from "../src/shared/types";
import { compose, HERE, poseOf } from "../src/shared/pose";
import { pointsOf } from "../src/shared/views";
import type { EditorToHostMessage, ThingRef } from "../src/shared/webview_protocol";
import { ui } from "../src/ui/dialogs";
import { lateText, missingText, unratedText, waitingText } from "../src/world_client";
import { bootError, WorldController } from "../src/world_controller";
import { loadWorld, setEntry } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";
import { worldKey } from "../src/world/wire";
import { setupWorldWatcher } from "../src/world/world_watcher";
import { panels, registered, settings, watchers } from "./vscode_stub";

const REPO = path.resolve(__dirname, "../../..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fw-authoring-"));

/** A stand-in for python, which has every module: prints `stdout` and exits with `code` (its arguments: args.txt). */
function fakePython(dir: string, stdout: string, code: number, stderr = ""): string {
  const p = path.join(dir, "python");
  fs.writeFileSync(path.join(dir, "out.txt"), stdout);
  fs.writeFileSync(path.join(dir, "err.txt"), stderr);
  fs.writeFileSync(
    p,
    `#!/bin/sh\n[ "$1" = -c ] && echo "[]" && exit\nprintf '%s\\n' "$@" > "${dir}/args.txt"\nenv > "${dir}/env.txt"\ncat "${dir}/out.txt"\ncat "${dir}/err.txt" >&2\nexit ${code}\n`,
  );
  fs.chmodSync(p, 0o755);
  return p;
}

/** A stand-in for python and the tools, with an answer for each of their commands. */
function fakeTools(dir: string, answers: Record<string, unknown>): string {
  for (const [name, answer] of Object.entries(answers)) {
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(answer));
  }
  const p = path.join(dir, "python");
  const find = `for it; do [ -f "${dir}/$it.json" ] && cat "${dir}/$it.json" && exit; done`;
  fs.writeFileSync(p, `#!/bin/sh\n[ "$1" = -c ] && echo "[]" && exit\n${find}\nexit 1\n`);
  fs.chmodSync(p, 0o755);
  return p;
}

test("runAuthoring: the JSON answer; ok:false is an AuthoringError; exit codes; what it is run with", async () => {
  const d = tmp();
  settings.assetsRoot = "/libs";
  const assetsEnv = process.env.FW_ASSETS_DIR;
  process.env.FW_ASSETS_DIR = "/assets"; // the robots root is its robots/
  try {
    const py = fakePython(d, '{"ok": true, "objects": 3}', 0);
    assert.deepEqual(await runAuthoring(py, "/ext/dist/world", ["world", "check", "w.yaml"]), { ok: true, objects: 3 });
    const args = fs.readFileSync(path.join(d, "args.txt"), "utf8").trim().split("\n");
    assert.deepEqual(args, [
      "-m",
      "fw_world.authoring",
      "--json",
      "--assets-root",
      "/libs",
      "world",
      "check",
      "w.yaml",
    ]);
    const env = fs.readFileSync(path.join(d, "env.txt"), "utf8");
    assert.match(env, /^PYTHONPATH=\/ext\/dist\/world/m);
    assert.match(env, /^FW_SIM_ROBOTS_ROOT=\/assets\/robots$/m);
    assert.match(env, /^ELECTRON_RUN_AS_NODE=1$/m);
    assert.match(env, /^FW_SIM_NODE=.+/m);

    const refused = fakePython(d, '{"ok": false, "error": "asset lib/x exists"}', 2);
    await assert.rejects(runAuthoring(refused, "/w", ["asset", "import"]), (e: Error) => {
      return e instanceof AuthoringError && e.message === "asset lib/x exists";
    });
    // world check exits 1 with its problems: an answer when 1 is expected, an error otherwise
    const problems = fakePython(d, '{"ok": false, "errors": [{"code": "overlap"}]}', 1);
    assert.deepEqual(await runAuthoring(problems, "/w", ["world", "check"], { okCodes: [1] }), {
      ok: false,
      errors: [{ code: "overlap" }],
    });
    await assert.rejects(runAuthoring(problems, "/w", ["world", "check"]), /exited 1/);
    const crashed = fakePython(d, "", 1, "Traceback ...\nImportError: no module named trimesh");
    await assert.rejects(runAuthoring(crashed, "/w", ["asset", "inspect", "a.glb"]), /no module named trimesh/);
  } finally {
    delete settings.assetsRoot;
    if (assetsEnv === undefined) delete process.env.FW_ASSETS_DIR;
    else process.env.FW_ASSETS_DIR = assetsEnv;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("the MCP entry runs `fw-sim mcp` (no --json) with fw_world importable", () => {
  settings.assetsRoot = "/libs";
  try {
    const e = mcpServerEntry("/env/bin/python", "/ext/dist/world") as {
      command: string;
      args: string[];
      env: Record<string, string>;
    };
    assert.equal(e.command, "/env/bin/python");
    assert.deepEqual(e.args, ["-m", "fw_world.authoring", "--assets-root", "/libs", "mcp"]);
    assert.match(e.env.PYTHONPATH, /^\/ext\/dist\/world/);
    assert.equal(e.env.PYTHONUNBUFFERED, undefined);
    assert.deepEqual(authoringArgs(["guide"]).slice(-1), ["guide"]);
  } finally {
    delete settings.assetsRoot;
  }
});

test("the size the dialog shows is what the importer makes (turned to the front, then scaled)", () => {
  // the box `fw-sim asset import --front +X --scale-to height=0.9` made 0.54 x 0.36 x 0.9 (upright 0.4 x 0.6 x 1)
  const near = (a: number[], b: number[]) =>
    assert.ok(
      a.every((v, i) => Math.abs(v - b[i]) < 1e-9),
      `${a} ≈ ${b}`,
    );
  near(sizeAfter([0.4, 0.6, 1], "+X", { side: "height", meters: 0.9 }).size, [0.54, 0.36, 0.9]);
  near(sizeAfter([0.4, 0.6, 1], "-Y", { side: "width", meters: 0.8 }).size, [0.8, 1.2, 2]);
  near(sizeAfter([0.4, 0.6, 1], "-X", { side: "depth", meters: 0.2 }).size, [0.3, 0.2, 0.5]);
  near(sizeAfter([0.4, 0.6, 1], "+Y", { side: "max", meters: 2 }).size, [0.8, 1.2, 2]);
  near(sizeAfter([0.4, 0.6, 1], "+Y", { factor: 2.5 }).size, [1, 1.5, 2.5]);
  assert.equal(sizeAfter([0.4, 0.6, 1], "-Y", { side: "height", meters: 0 }).factor, 0);
  assert.equal(sizeAfter([0, 0, 0], "-Y", { side: "height", meters: 1 }).factor, 0);
  // the page uses this very function: its script compiles with it inside
  const html = importPage("N", "csp", {
    file: "/m/chair.glb",
    faces: 12,
    raw_size: [0.4, 1, 0.6],
    up: "Y",
    up_from: "the file",
    meters_per_unit: 1,
    unit_from: "the file",
    size_m: [0.4, 0.6, 1],
    colors: 1,
  });
  const script = /<script nonce="N">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  assert.match(script, /function sizeAfter\(/);
  assert.doesNotThrow(() => new Function(script));
});

test("the dialog's choices are flags the real `fw-sim asset import` parser takes, with the same values", (t) => {
  const python = ["python3", "python"].find((p) => spawnSync(p, ["--version"]).status === 0);
  if (!python) {
    if (process.env.CI) assert.fail("no python available in CI");
    return t.skip("no python");
  }
  const choice: ImportChoice = {
    front: "+X",
    up: "Y",
    unit: 0.01,
    scaleTo: "height=0.75",
    placement: "on_top",
    collision: "convex_hull",
    joints: true,
    category: "furniture",
    surfaceAuto: true,
    dynamic: true,
    mass: 4.5,
  };
  const parse = (args: string[]) => {
    const r = spawnSync(
      python,
      [
        "-c",
        "import json, sys; from fw_world.authoring.cli import build_parser; " +
          "a = build_parser().parse_args(json.loads(sys.argv[1])); print(json.dumps(vars(a)))",
        JSON.stringify(args),
      ],
      { env: { ...process.env, PYTHONPATH: path.join(REPO, "world") }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  };
  const a = parse(importArgs("/m/chair.glb", { world: "/w" }, "local_assets", "chair", choice));
  assert.deepEqual(
    [a.file, a.world, a.lib, a.id, a.front, a.up, a.unit, a.scale_to, a.scale, a.placement, a.collision, a.category],
    [
      "/m/chair.glb",
      "/w",
      "local_assets",
      "chair",
      "+X",
      "Y",
      0.01,
      "height=0.75",
      null,
      "on_top",
      "convex_hull",
      "furniture",
    ],
  );
  assert.deepEqual([a.surface_height, a.dynamic, a.mass, a.global_scope], ["auto", true, 4.5, false]);
  assert.equal(a.joints, null); // kept, as without a word
  const g = parse(
    importArgs("/m/rug.obj", "global", "lib", "rug", {
      ...choice,
      scaleTo: undefined,
      scale: 2,
      surfaceAuto: false,
      dynamic: false,
      placement: "ground",
      collision: "none",
      joints: false,
    }),
  );
  const own = parse(importArgs("/m/a.glb", "global", "l", "a", { ...choice, scaleTo: undefined }));
  assert.deepEqual([own.scale, own.scale_to], [null, null], "as large as the file says");
  for (const front of ["-Y", "+X", "+Y", "-X"] as const) {
    assert.equal(parse(importArgs("/m/a.glb", "global", "l", "a", { ...choice, front })).front, front);
  }
  assert.deepEqual(
    [g.global_scope, g.world, g.scale, g.scale_to, g.surface_height, g.dynamic, g.mass, g.joints],
    [true, null, 2, null, null, false, null, false],
  );
});

const object = (name: string): ThingRef => ({ kind: "object", name });

/** Does what the World Editor's page asks for. */
const sending = (editor: WorldEditor) => (m: EditorToHostMessage) =>
  (editor as unknown as { handleMessage(m: EditorToHostMessage): Promise<void> }).handleMessage(m);

/** The World Editor on a world that does not run: `send` does what its page asks for, `lines` is what went wrong. */
function stoppedEditor(world: { file: string }) {
  const ctl = {
    running: false,
    capabilities: { hot_edit_pose: false, hot_edit_topology: "rebuild_on_pause" },
    state: { status: undefined, backend: "mock" },
    worldFile: () => world.file,
    on: () => undefined,
  };
  const lines: string[] = [];
  const editor = new WorldEditor(ctl as never, {} as never, { appendLine: (s: string) => lines.push(s) } as never);
  const send = sending(editor);
  return { send, lines };
}

/** The World Editor on a world that runs: `asked` is what the world was asked for, and with what. */
function runningEditor(file: string) {
  const asked: [cmd: string, fields: object][] = [];
  const state = { worldFile: file, status: { paused: false }, backend: "mock", applied: worldKey(loadWorld(file)) };
  const ctl = {
    running: true,
    capabilities: { hot_edit_pose: true, hot_edit_topology: "in_place" },
    state,
    worldFile: () => file,
    on: () => undefined,
    log: () => undefined,
    expand: (w: World) => expandWorld(w, new Map()),
    inTurn: (turn: () => unknown) => turn(),
    noteApplied: (w: World) => void (state.applied = worldKey(w)),
    request: async (cmd: string, fields: object = {}) => {
      await new Promise((r) => setTimeout(r, 5));
      asked.push([cmd, fields]);
      if (cmd === "pause") state.status.paused = true;
    },
  };
  const lines: string[] = [];
  const robots = { apply: async () => (asked.push(["apply", {}]), []) };
  const editor = new WorldEditor(ctl as never, robots as never, { appendLine: (s: string) => lines.push(s) } as never);
  return { send: sending(editor), lines, asked };
}

test("World Editor: Repeat in a row, then Undo, gives the object back and takes the layout entry away", async () => {
  const d = tmp();
  const file = path.join(d, "world.yaml");
  fs.writeFileSync(file, "fw_world: 1\nname: row\nobjects:\n  crate: { box: [0.5, 0.5, 0.5], position: [1, 2] }\n");
  const { send, lines } = stoppedEditor({ file });
  try {
    await send({ type: "arrayObject", name: "crate", count: 3, step: [1, 0] });
    let w = loadWorld(file);
    assert.deepEqual(Object.keys(w.objects), []);
    assert.deepEqual(Object.keys(w.layout ?? {}), ["crate"]);
    await send({ type: "undo" });
    w = loadWorld(file);
    assert.deepEqual(Object.keys(w.objects), ["crate"]);
    assert.deepEqual(Object.keys(w.layout ?? {}), []);
    assert.match(fs.readFileSync(file, "utf8"), /crate: \{[^}]*position: \[1, 2\]/); // [x, y] as written
    await send({ type: "redo" });
    assert.deepEqual(Object.keys(loadWorld(file).layout ?? {}), ["crate"]);
    // align / space evenly through the same path
    fs.writeFileSync(
      file,
      "fw_world: 1\nname: row\nobjects:\n  a: { box: [1, 1, 1], position: [0, 0, 0.5] }\n  b: { box: [1, 1, 1], position: [3, 2, 0.5] }\n",
    );
    await send({ type: "arrange", op: "alignY", things: [object("a"), object("b")], alone: false });
    assert.deepEqual(loadWorld(file).objects.b.position, [3, 0, 0.5]);
    assert.deepEqual(lines, []); // no handler failed
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("World Editor: Undo gives world.yaml back to the letter, and takes back no more than its own edit", async () => {
  const d = tmp();
  const world = { file: path.join(d, "world.yaml") };
  const text = `fw_world: 1
name: w
objects:
  # by the door
  a: { box: [1, 1, 1], position: [0, 0, 0.5] } # heavy
  b: { sphere: { radius: 0.5 }, position: [3, 0, 0.5] }
`;
  fs.writeFileSync(world.file, text);
  const { send, lines } = stoppedEditor(world);
  const now = () => fs.readFileSync(world.file, "utf8");
  try {
    await send({ type: "delete", things: [object("a")] });
    assert.doesNotMatch(now(), /heavy/);
    await send({ type: "undo" });
    assert.equal(now(), text);

    // what the sidebar and a text editor wrote meanwhile stays
    await send({ type: "move", places: [{ ...object("a"), position: [1, 1, 0.5], yaw: 0 }], alone: false });
    await send({ type: "add", piece: "box", x: 5, y: 5 });
    setEntry(world.file, "robots", "r1", { robot: "rover", position: [0, 1, 0], yaw: 0 });
    fs.writeFileSync(world.file, now().replace("radius: 0.5", "radius: 0.7").replace("name: w", "name: mine"));
    await send({ type: "undo" });
    await send({ type: "undo" });
    let w = loadWorld(world.file);
    assert.deepEqual([w.name, Object.keys(w.objects), Object.keys(w.robots)], ["mine", ["a", "b"], ["r1"]]);
    assert.deepEqual([w.objects.a.position, w.objects.b.sphere], [[0, 0, 0.5], { radius: 0.7 }]);
    assert.match(now(), /# by the door\n {2}a: .* # heavy\n/);
    await send({ type: "redo" });
    await send({ type: "redo" });
    w = loadWorld(world.file);
    assert.deepEqual(
      [w.objects.a.position, Object.keys(w.objects)],
      [
        [1, 1, 0.5],
        ["a", "b", "box"],
      ],
    );

    // another folder's world.yaml has edits of its own
    const first = now();
    const other = { file: path.join(d, "other.yaml") };
    fs.writeFileSync(other.file, text);
    const back = world.file;
    world.file = other.file;
    await send({ type: "undo" });
    assert.equal(now(), text);
    world.file = back;
    assert.equal(now(), first);
    await send({ type: "undo" });
    assert.deepEqual(Object.keys(loadWorld(world.file).objects), ["a", "b"]);
    assert.deepEqual(lines, []);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("World Editor: what world.yaml refuses, and what changes nothing, is no step for Undo; a new name is free in the layout too", async () => {
  const d = tmp();
  const file = path.join(d, "world.yaml");
  // as a hand writes it: an edit that changes nothing does not put the spaces right either
  fs.writeFileSync(file, "fw_world: 1\nobjects:\n  box: {box: [1,1,1], position: [0, 0]}\n");
  const { send, lines } = stoppedEditor({ file });
  const now = () => fs.readFileSync(file, "utf8");
  const text = now();
  try {
    // Apply, nothing touched: the page has the height that was worked out, and world.yaml leaves it to be
    const update = (name: string, entry: WorldObject) =>
      send({ type: "update", ref: object(name), entry, stays: "none" });
    await update("box", { ...loadWorld(file).objects.box, position: [0, 0, 0.5] });
    await send({ type: "undo" });
    assert.equal(now(), text);

    await send({ type: "arrayObject", name: "box", count: 3, step: [2, 0] });
    await send({ type: "arrayObject", name: "box", count: 3, step: [2, 0] }); // a second click on Make row
    await send({ type: "add", piece: "box", x: 0, y: 5 }); // not box: the row has that name
    await send({ type: "duplicate", things: [object("box_1")] });
    let w = loadWorld(file);
    assert.deepEqual([Object.keys(w.layout ?? {}), Object.keys(w.objects)], [["box"], ["box_1", "box_1_1"]]);
    assert.deepEqual(lines, []);

    const good = now();
    const box = w.objects.box_1;
    await update("box_1", { ...box, box: [0, 1, 1] });
    assert.match(lines.splice(0).join(), /objects\.box_1\.box/);
    await update("box_1", box); // Apply, nothing touched
    await update("gone", box); // Apply on what Delete took away
    for (const type of ["duplicate", "delete"] as const) await send({ type, things: [object("gone")] });
    await send({ type: "setParent", things: [object("gone")], to: { parent: "box" } });
    await send({ type: "backAgainst", ref: object("gone"), alone: false });
    assert.equal(now(), good);
    await send({ type: "undo" });
    w = loadWorld(file);
    assert.deepEqual([Object.keys(w.layout ?? {}), Object.keys(w.objects)], [["box"], ["box_1"]]);
    assert.deepEqual(lines, []);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("World Editor: edits made while the world is being paused for the first one are all kept, and undone one by one", async () => {
  const d = tmp();
  const file = path.join(d, "world.yaml");
  fs.writeFileSync(file, "fw_world: 1\nname: w\nobjects:\n  a: { box: [1, 1, 1], position: [0, 0, 0.5] }\n");
  const { send, lines, asked } = runningEditor(file);
  try {
    await Promise.all([
      send({ type: "move", places: [{ ...object("a"), position: [2, 0, 0.5], yaw: 0 }], alone: false }),
      send({ type: "add", piece: "sphere", x: 1, y: 1 }),
      send({ type: "duplicate", things: [object("a")] }),
    ]);
    const objects = loadWorld(file).objects;
    assert.deepEqual(Object.keys(objects), ["a", "sphere", "a_1"]);
    assert.deepEqual(objects.a.position, [2, 0, 0.5]);
    assert.deepEqual(objects.a_1.position, [2.5, 0.5, 0.5]);
    for (const left of [["a", "sphere"], ["a"], ["a"]]) {
      await send({ type: "undo" });
      assert.deepEqual(Object.keys(loadWorld(file).objects), left);
    }
    assert.equal(loadWorld(file).objects.a.position[0], 0);
    assert.deepEqual(loadWorld(file).objects.a.position, [0, 0, 0.5]);
    assert.equal(asked[0]?.[0], "pause"); // nothing before it was paused
    assert.deepEqual(
      asked.slice(0, 4).map(([cmd]) => cmd),
      ["pause", "update_object_pose", "apply", "apply"],
    );
    assert.deepEqual(lines, []);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("World Editor: a running world gets views and locks as it runs, and is paused for what it simulates", async () => {
  const d = tmp();
  const file = path.join(d, "world.yaml");
  const text = `fw_world: 1
name: w
objects:
  desk: { box: [1, 1, 1], position: [0, 0, 0.5] }
robots:
  r1: { robot: rover, position: [2, 0, 0], yaw: 90 }
views:
  over: { position: [0, 0, 2], look_at: [1.5, 0, 0], parent: desk }
  behind: { follow: r1, offset: [-2, 0, 1], look_at: [1, 0, 0] }
`;
  fs.writeFileSync(file, text);
  const { send, lines, asked } = runningEditor(file);
  const view = (name: string): ThingRef => ({ kind: "view", name });
  const where = (v: WorldView): string => {
    const frame = "frame" in v && v.frame ? poseOf(v.frame) : HERE;
    return pointsOf(v)
      .map((p) => compose(frame, { p, q: HERE.q }).p)
      .join(" to ");
  };
  /** What it was asked for since, and where that puts the views. */
  const since = () =>
    asked.splice(0).map(([cmd, f]) => {
      const { views = {} } = f as { views?: Record<string, WorldView> };
      return [cmd, ...Object.entries(views).map(([name, v]) => `${name} ${where(v)}`)];
    });
  try {
    await send({ type: "setLocked", things: [object("desk"), view("behind")], locked: true });
    assert.deepEqual(since(), []);
    await send({ type: "undo" });
    assert.deepEqual([since(), fs.readFileSync(file, "utf8")], [[], text]);

    await send({ type: "move", places: [{ ...view("over"), position: [0, 1, 2.5], yaw: 90 }], alone: false });
    const [behind, over] = ["behind -2,0,1 to 1,0,0", "over 0,1,2.5 to 0,3.5,2.5"]; // as far off as it was, level
    assert.deepEqual(since(), [["set_views", over, behind]]);
    await send({ type: "add", piece: "view", x: 5, y: 0 });
    assert.deepEqual(since(), [["set_views", over, behind, "view 5,0,1.6 to 8,0,0.8"]]);
    await send({ type: "setParent", things: [view("view")], to: { follow: "r1" } });
    assert.deepEqual(since(), [["set_views", over, behind, "view 0,-3,1.6 to 0,-6,0.8"]]);
    await send({ type: "delete", things: [view("view")] });
    assert.deepEqual(since(), [["set_views", over, behind]]);
    for (let step = 0; step < 4; step++) await send({ type: "undo" });
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.deepEqual(since().at(-1), ["set_views", "over 0,0,2.5 to 1.5,0,0.5", behind]);

    // what a view stands still on goes elsewhere, and it along
    await send({ type: "move", places: [{ ...object("desk"), position: [3, 0, 0.5], yaw: 0 }], alone: false });
    const along = ["set_views", "over 3,0,2.5 to 4.5,0,0.5", behind];
    assert.deepEqual(since(), [["pause"], along, ["update_object_pose"]]);
    assert.deepEqual(lines, []);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("a world server that dies while booting: the start error quotes why, not 'did not answer'", () => {
  assert.equal(
    bootError([
      "starting fw_sim_world from fw-sim-mujoco:humble-1",
      "Traceback (most recent call last):",
      '  File "/fw_sim/world/fw_world/core/asset_cache.py", line 140, in prepare_mujoco_asset',
      "    raise RuntimeError(",
      "RuntimeError: MuJoCo cannot load the USD model /scene/libraries/k/assets/bed/model.usda",
    ]),
    "RuntimeError: MuJoCo cannot load the USD model /scene/libraries/k/assets/bed/model.usda",
  );
  assert.match(
    bootError([
      "starting fw_sim_world",
      "[ERROR] [1796805387.8] [rcl]: Error getting RMW implementation identifier / RMW implementation not installed",
    ]) ?? "",
    /RMW implementation not installed/,
  );
  assert.equal(bootError(["starting fw_sim_world", "[fw_sim] world up"]), undefined);
});

test("a world left running when its window closed: the window of its folder takes it back; another window can stop it", async () => {
  const dir = tmp();
  const [a, b, c] = ["a", "b", "c"].map((n) => {
    fs.mkdirSync(path.join(dir, n));
    fs.writeFileSync(path.join(dir, n, "world.yaml"), `fw_world: 1\nname: ${n}\n`);
    return path.join(dir, n);
  });
  const backend = String(settings.backend ?? "isaac");
  let stopped = 0;
  // the container fw_sim_world runs, started from folder a (its label)
  const runtime = {
    kind: backend,
    label: "fake",
    usesDocker: true,
    requiresRobotsRoot: false,
    inspect: async (_c: unknown, mine: string) =>
      fs.realpathSync(mine || dir) === fs.realpathSync(a)
        ? { available: true, needsPrepare: false, running: true, containerState: "running" }
        : {
            available: true,
            needsPrepare: false,
            running: false,
            containerState: "running",
            elsewhereFolder: a,
            detail: `the world of ${a} is running`,
          },
    stop: async () => {
      stopped++;
    },
  };
  const out = { appendLine: () => undefined, append: () => undefined, show: () => undefined };
  const window = (folders: string[]) => {
    const ctl = new WorldController(dir, out as never, () => folders, runtime as never);
    let attached = 0;
    (ctl as unknown as { attach: () => Promise<void> }).attach = async () => {
      attached++;
    };
    return { ctl, attached: () => attached };
  };

  // reopened with a and b (none picked yet): a's world is this window's, attached to, not "another folder's"
  const reopened = window([a, b]);
  await reopened.ctl.refresh();
  assert.equal(reopened.ctl.state.phase === "elsewhere", false);
  assert.equal(reopened.ctl.state.worldFile, path.join(a, "world.yaml"));
  assert.equal(reopened.attached(), 1);

  // attached, and its world.yaml is gone: a's world is still this window's
  const attached = window([a]);
  await attached.ctl.refresh();
  Object.assign(attached.ctl, { client: { connected: true, close: () => assert.fail("it let go of the world") } });
  Object.assign(attached.ctl.state, { phase: "running", started: loadWorld(path.join(a, "world.yaml")) });
  fs.renameSync(path.join(a, "world.yaml"), path.join(a, "kept"));
  await attached.ctl.refresh();
  assert.deepEqual([attached.ctl.running, attached.ctl.state.worldFile], [true, undefined]);
  fs.renameSync(path.join(a, "kept"), path.join(a, "world.yaml"));
  await attached.ctl.refresh();
  assert.deepEqual([attached.ctl.running, attached.ctl.state.worldFile], [true, path.join(a, "world.yaml")]);
  Object.assign(attached.ctl, { client: undefined });

  // b picked in that window: a's world is another folder's
  const picked = window([a, b]);
  picked.ctl.chosen = path.join(b, "world.yaml");
  await picked.ctl.refresh();
  assert.equal(picked.ctl.state.phase, "elsewhere");
  assert.equal(picked.attached(), 0);

  // a window of c only: another folder's; Stop (shown for it now) stops it
  const other = window([c]);
  await other.ctl.refresh();
  assert.deepEqual([other.ctl.state.phase, other.ctl.state.elsewhere], ["elsewhere", a]);
  assert.equal(await other.ctl.otherWorld(), a); // so Start asks before it takes the place of a's world
  await other.ctl.stop();
  assert.equal(stopped, 1);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
  const stopMenu = pkg.contributes.menus["view/title"].find((m: { command: string }) => m.command === "fwSim.stop");
  assert.match(stopMenu.when, /elsewhere/);

  // a's world ends by itself: the window sees it without being asked to look
  const waits = window([c]);
  const look = setTimeout(() => {}, 20_000); // the controller's own timer keeps no process alive
  await waits.ctl.refresh();
  assert.equal(waits.ctl.state.phase, "elsewhere");
  runtime.inspect = async () => ({ available: true, needsPrepare: false, running: false, containerState: "exited" });
  await new Promise<void>((r) => waits.ctl.on("change", (s: { phase: string }) => s.phase === "stopped" && r()));
  assert.equal(waits.ctl.state.elsewhere, undefined);
  clearTimeout(look);
  waits.ctl.dispose();
  [reopened, attached, picked, other].forEach((w) => w.ctl.dispose());
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the editor's apply and the watcher's of the same world.yaml: one after the other, one object placed; Resume waits", async () => {
  const dir = tmp();
  const file = path.join(dir, "world.yaml");
  fs.writeFileSync(
    file,
    "fw_world: 1\nname: w\nobjects:\n  desk: { box: [1, 0.6, 0.75], position: [0, 0, 0.375] }\n" +
      "  plant: { cylinder: { radius: 0.2, height: 0.6 }, position: [1, 1, 0.3] }\n",
  );
  // a world server that keeps its objects as protocol.object_spec does, slowly, and refuses one it lacks
  const objects: Record<string, unknown> = {
    desk: { position: [0, 0, 0.375], box: [1, 0.6, 0.75] },
  };
  const calls: string[] = [];
  const state = { instances: [], config: settings, status: { paused: true } };
  const ctl = {
    running: true,
    state,
    capabilities: { hot_edit_pose: true, hot_edit_topology: "in_place" },
    turn: Promise.resolve(),
    inTurn: WorldController.prototype.inTurn,
    resume: WorldController.prototype.resume,
    log: () => undefined,
    worldFile: () => file,
    ensureSensorData: async () => undefined,
    compile: (w: World) => ({ world: w, ir: { objects: w.objects } }),
    async request(cmd: string, f: Record<string, unknown> = {}) {
      await new Promise((r) => setTimeout(r, 5));
      const { name, physicsDt, geoOrigin, ground, light } = loadWorld(file);
      const built = { name, physics_dt: physicsDt, geo_origin: geoOrigin, ground, light, instances: [] };
      if (cmd === "status") return { ...built, objects: { ...objects } };
      calls.push([cmd, f.name].join(" ").trim());
      if (cmd === "pause" || cmd === "resume") return (state.status = { paused: cmd === "pause" });
      if (!state.status.paused) throw new Error("the world changes only while it is paused");
      const which = String(f.name);
      if (cmd.startsWith("remove")) {
        if (!(which in objects)) throw new Error(`no box '${which}'`);
        delete objects[which];
      } else objects[which] = { ...(f.spec as object) };
      return {};
    },
  };
  const warnings: string[] = [];
  const robots = new Robots(ctl as never, (text) => warnings.push(text));
  const [a, , b] = await Promise.all([robots.apply(), ctl.resume(), robots.apply()]);
  assert.deepEqual(calls.splice(0), ["upsert_object plant", "resume"]); // and is not paused again for nothing
  assert.deepEqual([a.length, b, warnings], [1, [], []]);
  setEntry(file, "objects", "desk", undefined);
  await Promise.all([ctl.resume(), robots.apply()]);
  assert.deepEqual(calls, ["resume", "pause", "remove_object desk"]);
  assert.match(warnings.join(), /automatically paused to apply world\.yaml/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("world.yaml written over, replaced by a new file, or gone for a moment: applied once, however often VS Code tells of it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const file = path.join(tmp(), "world.yaml");
  const write = (name: string) => fs.writeFileSync(file, `fw_world: 1\nobjects:\n  ${name}: { box: [1, 1, 1] }\n`);
  const applied: string[][] = [];
  const state = { worldFile: file as string | undefined, status: { paused: true }, applied: "" };
  const ctl = Object.assign(new EventEmitter(), {
    running: true,
    state,
    refresh: async () => void (state.worldFile = fs.existsSync(file) ? file : undefined),
    request: async () => ({}),
    expand: (w: unknown) => w,
    noteWorldChanged: () => undefined,
    noteApplied: (w: World) => void (state.applied = worldKey(w)),
  });
  const robots = { apply: async () => (applied.push(Object.keys(loadWorld(file).objects)), []) };
  setupWorldWatcher({
    ctx: { subscriptions: [] },
    ctl,
    robots,
    onWorldChanged: () => undefined,
    out: { appendLine: () => undefined },
    run: (_what: string, f: () => Promise<void>) => f,
  } as never);
  const say = async (events: ("change" | "create" | "delete")[], fsPath = file) => {
    for (const e of events) watchers.at(-1)![e]({ fsPath });
    await new Promise(setImmediate);
    t.mock.timers.tick(150);
    await new Promise(setImmediate);
  };
  write("over");
  await say(["change", "change"]);
  write("anew");
  await say(["create", "create", "change"]);
  fs.rmSync(file);
  await say(["delete"]);
  assert.equal(state.worldFile, undefined);
  write("back");
  await say(["create"]);
  await say(["change"]); // nothing new in it
  await say(["create"], "/another/world.yaml");
  assert.deepEqual(applied, [["over"], ["anew"], ["back"]]);
});

test("lockstep that stands still says what it waits for, and a box that ended is not one that never came", async () => {
  let send: (m: unknown) => void = () => undefined;
  const server = net.createServer((s) => {
    send = (m) => s.write(`${JSON.stringify(m)}\n`);
    s.on("error", () => undefined);
    s.on("data", (d) => {
      for (const l of d.toString().split("\n").filter(Boolean)) {
        const r = JSON.parse(l) as { id: number };
        const world = { mode: "lockstep", rtf_target: 1, instances: [], launches: [], refused: [], paused: false };
        send({ id: r.id, ok: true, ...world });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const runtime = {
    kind: "isaac",
    label: "fake",
    usesDocker: true,
    endpoint: () => ({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port }),
    followLogs: () => undefined,
    isRunning: async () => true,
    inspect: async () => ({ available: true, needsPrepare: false, running: true, containerState: "running" }),
  };
  const ctl = new WorldController("", { appendLine: () => undefined } as never, () => [], runtime as never);
  const got = async (m: unknown) => {
    const changed = new Promise((r) => ctl.once("change", r));
    send(m);
    await changed;
  };
  try {
    await ctl.refresh();
    const tick = { event: "tick", k: 1, t_ns: 1, rtf: 0, paused: false };
    await got({ ...tick, waiting: ["drive (it has ended)", "io (no hello yet)"] });
    assert.equal(waitingText(ctl.state.status), "waiting for drive (it has ended), io (no hello yet)");
    await got({ ...tick, paused: true, waiting: [] });
    assert.equal(waitingText(ctl.state.status), "");
    await got({ ...tick, waiting: ["an fw launch"], unrated: ["r1/encoders", "r2/imu"] });
    assert.equal(
      unratedText(ctl.state.status),
      "lockstep waits for fw at every step for r1/encoders, r2/imu: no rate in robot.yaml",
    );
    await got({ event: "mode", mode: "realtime" });
    assert.equal(ctl.state.status?.mode, "realtime");
    assert.deepEqual([waitingText(ctl.state.status), unratedText(ctl.state.status)], ["", ""]);
    await got(tick); // a world from before: it does not say
    assert.deepEqual(
      [waitingText, unratedText, lateText].map((text) => text(ctl.state.status)),
      ["", "", ""],
    );
    await got({ ...tick, late_ms: 0.43 });
    assert.equal(lateText(ctl.state.status), "the latest step of the last second began 0.4 ms late");
    await got({ ...tick, late_ms: 0.43, paused: true });
    assert.equal(lateText(ctl.state.status), "");
  } finally {
    ctl.dispose();
    server.close();
  }
  const l = { launch: "L", ns: "r1", boxes: ["drive", "io"], joined: [], missing: ["drive", "io"] };
  assert.equal(missingText(l), "No hello yet from drive, io.");
  assert.equal(
    missingText({ ...l, left: ["drive"] }),
    "drive said hello and has ended: fw's output says why.\nNo hello yet from io.",
  );
});

test("Upgrade Asset Library: asks which assets, for the library of a row or one that is picked, and says what stayed", async () => {
  const d = tmp();
  const fixlib = path.join(REPO, "tests", "fixtures", "assets", "libraries", "fixlib"); // a crate of v1, two of v2
  for (const name of ["fixlib", "other"]) fs.cpSync(fixlib, path.join(d, "libraries", name), { recursive: true });
  const [log, told, asked]: [string[], string[], string[][]] = [[], [], []];
  let [answer, redrawn] = [1 as number | undefined, 0];
  const dialogs = { ...ui };
  const before = { ...settings };
  const say = async (text: string) => void told.push(text);
  Object.assign(ui, {
    info: say,
    warn: async (text: string) => say(`warning: ${text}`),
    pickItem: async (rows: { label: string }[]) => rows.find((row) => row.label === "other"),
    confirmChoice: async (text: string, ...choices: string[]) => {
      asked.push([text.split("\n").at(-1) ?? "", ...choices]);
      return answer === undefined ? undefined : choices[answer];
    },
  });
  const args = path.join(d, "args.txt");
  const upgrade = async (res: object, row?: object) => {
    fs.rmSync(args, { force: true });
    Object.assign(settings, { assetsRoot: "", pythonPath: fakePython(d, JSON.stringify(res), 0) });
    await registered.get("fwSim.upgradeLibrary")?.(row);
    return fs.existsSync(args) ? fs.readFileSync(args, "utf8").trim().split("\n").slice(3) : undefined;
  };
  try {
    registerAuthoringCommands(
      { subscriptions: [], extensionPath: d } as never,
      { state: { worldFile: path.join(d, "world.yaml") } } as never,
      {} as never,
      { appendLine: (line: string) => log.push(line), append: () => undefined } as never,
      (_what, f) =>
        async (...a) =>
          void (await f(...a)),
      () => redrawn++,
    );
    const dirOf = (name: string) => path.join(d, "libraries", name);
    const library = listLibraries(d, path.join(d, "none")).find((lib) => lib.name === "fixlib");
    const v2 = ["desk", "road"].map((asset) => ({ asset, why: "already fw_asset: 2" }));

    const some = await upgrade({ upgraded: [{}], skipped: v2, failed: [] }, { library });
    assert.deepEqual(some, ["asset", "upgrade", dirOf("fixlib")]);
    assert.deepEqual(asked.pop(), [dirOf("fixlib"), "Rebuild all 3", "Only the 1 in the old format"]);
    assert.deepEqual([told.pop(), redrawn], ["fw sim: rebuilt 1 asset of fixlib", 1]);

    answer = 0;
    const failed = [{ asset: "crate", why: "ValueError: no model file" }];
    const all = await upgrade({ upgraded: [{}, {}], skipped: [], failed });
    assert.deepEqual(all, ["asset", "upgrade", dirOf("other"), "--overwrite"]);
    assert.equal(told.pop(), "warning: fw sim: rebuilt 2 assets of other, but not crate");
    assert.equal(log.at(-1), "not crate: ValueError: no model file");
    const warnings = ["string is of a kind that does not move here: a ball joint"];
    await upgrade({ upgraded: [{ ref: "other/lamp", warnings }], skipped: [], failed: [] });
    assert.equal(told.pop(), "warning: fw sim: rebuilt 1 asset of other, with 1 warning");
    assert.equal(log.at(-1), `other/lamp: ${warnings[0]}`);
    const own = ["a", "b", "c", "d", "e", "f"].map((asset) => ({ asset, why: "its own" }));
    await upgrade({ upgraded: [], skipped: own, failed: [] });
    assert.equal(told.pop(), "fw sim: rebuilt 0 assets of other, but not a, b, c, d, e and 1 more");

    answer = undefined;
    assert.equal(await upgrade({}, { library }), undefined, "nothing is run");
    assert.deepEqual([told, redrawn], [[], 4]);
  } finally {
    Object.assign(ui, dialogs);
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, before);
  }
});

test("without the tools a model is copied as it is, with a warning if it can be made of others", async () => {
  const d = tmp();
  const told: string[] = [];
  const dialogs = { ...ui };
  const before = { ...settings };
  const envs = process.env.FW_SIM_ENVS_DIR;
  const say = async (...words: string[]) => void told.push(words.join(" | "));
  let picked = "";
  Object.assign(ui, {
    info: say,
    warn: (...words: string[]) => say("warning", ...words),
    pickFile: async () => path.join(d, picked),
    pickItem: async (rows: unknown[]) => rows[0],
    ask: async ({ value }: { value: string }) => value,
  });
  registerImportAssetCommand((id, _what, f) => void registered.set(id, f), {
    ctl: { state: {} } as never,
    worldDir: d,
    out: { appendLine: () => undefined } as never,
    refreshWorldUi: () => undefined,
    currentWorldFolder: () => d,
  });
  const importIt = async (file: string) => {
    fs.writeFileSync(path.join(d, (picked = file)), "<robot/>");
    await registered.get("fwSim.importAssetFile")?.();
    return told.splice(0);
  };
  try {
    process.env.FW_SIM_ENVS_DIR = path.join(d, "envs");
    for (const key of Object.keys(settings)) delete settings[key];
    const [all, urdf] = await importIt("arm.urdf");
    assert.match(all, /need their own Python environment \(.*150 MB to download.* \| Install$/);
    assert.match(
      urdf,
      /^warning \| fw sim: imported 'local_assets\/arm' \(project\): a \.urdf file can be made of others/,
    );
    assert.ok(fs.existsSync(path.join(d, "libraries", "local_assets", "assets", "arm", "model.urdf")));

    // an environment of an earlier version, which has all but two of the packages of this one
    const python = managedPythonPath("authoring");
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, `#!/bin/sh\necho '["collada", "mujoco"]'\n`, { mode: 0o755 });
    const [more, stl] = await importIt("cube.stl");
    assert.match(more, /need packages that are not in their Python environment yet \(collada, mujoco\).* \| Install$/);
    assert.equal(stl, "fw sim: imported 'local_assets/cube' (project)");
  } finally {
    Object.assign(ui, dialogs);
    Object.assign(settings, before);
    if (envs === undefined) delete process.env.FW_SIM_ENVS_DIR;
    else process.env.FW_SIM_ENVS_DIR = envs;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("Import 3D Asset File and a kit: what an import warns of, and what it leaves out, is told once and is in the log", async () => {
  const d = tmp();
  const [log, told]: [string[], string[]] = [[], []];
  const dialogs = { ...ui };
  const before = { ...settings };
  const say = async (...words: string[]) => void told.push(words.join(" | "));
  let picked = "lamp.usda";
  Object.assign(ui, {
    info: say,
    warn: (...words: string[]) => say("warning", ...words),
    pickFile: async () => path.join(d, picked),
    pickItem: async (rows: unknown[]) => rows[0],
    ask: async ({ value }: { value: string }) => value,
  });
  const out = { appendLine: (line: string) => log.push(line), append: () => undefined } as never;
  const ctl = {
    state: { worldFile: path.join(d, "world.yaml") },
    worldFile: () => path.join(d, "world.yaml"),
  } as never;
  registerImportAssetCommand((id, _what, f) => void registered.set(id, f), {
    ctl,
    worldDir: d,
    out,
    refreshWorldUi: () => undefined,
    currentWorldFolder: () => d,
  });
  const string = "string is of a kind that does not move here: a ball joint";
  const filled = "what is hollow collides as if it were filled: CoACD is not installed (pip install coacd)";
  const made = (warnings: string[]) => ({ ref: "local_assets/lamp", dir: d, bbox: [1, 1, 1], warnings });
  const inspected = { file: "lamp.usda", faces: 1, up: "Z", up_from: "", meters_per_unit: 1, unit_from: "", colors: 1 };
  const choice = { front: "-Y", up: "Z", unit: 1, scale: 1, placement: "floor", collision: "coacd", category: "lamps" };
  const importIt = async (warnings: string[]) => {
    const inspect = { ...inspected, size_m: [1, 1, 1], raw_size: [1, 1, 1], warnings: [string] };
    Object.assign(settings, { assetsRoot: "", pythonPath: fakeTools(d, { inspect, import: made(warnings) }) });
    const seen = panels.length;
    const done = registered.get("fwSim.importAssetFile")?.();
    while (panels.length === seen) await new Promise((r) => setTimeout(r, 5));
    void panels[seen].say({ type: "import", choice });
    await done;
    return told.pop();
  };
  try {
    const news = "fw sim: imported 'local_assets/lamp' (project)";
    assert.equal(await importIt([string]), `${news} | Place in world`, "the dialog has said it");
    assert.equal(log.at(-1), `local_assets/lamp: ${string}`);
    assert.equal(await importIt([string, filled]), `warning | ${news}: ${filled} | Place in world`);
    for (const suffix of ASSET_MODEL_SUFFIXES) {
      picked = `lamp${suffix}`;
      assert.equal(await importIt([]), `${news} | Place in world`, "by the tools, whatever it is written as");
    }

    registerAuthoringCommands(
      { subscriptions: [], extensionPath: d } as never,
      ctl,
      {} as never,
      out,
      (_what, f) =>
        async (...a) =>
          void (await f(...a)),
      () => undefined,
    );
    const skipped = [{ file: "bad.glb", why: "ValueError: no triangles in it" }];
    const kit = { presets: { "my-kit": {} }, "import-pack": { imported: [made([]), made([filled])], skipped } };
    Object.assign(settings, { pythonPath: fakeTools(d, kit) });
    await registered.get("fwSim.importAssetPack")?.();
    const all = "fw sim: imported 2 models into my_kit, but not bad.glb, with 1 warning";
    assert.deepEqual(told, [`warning | ${all} | Show log`]);
    assert.deepEqual(log.slice(-2), [`local_assets/lamp: ${filled}`, "not bad.glb: ValueError: no triangles in it"]);
  } finally {
    Object.assign(ui, dialogs);
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, before);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("while the first pictures compile their shaders the state says so and a request waits instead of failing", async () => {
  let send: (m: unknown) => void = () => undefined;
  const held: number[] = []; // requests the world, busy compiling, has not answered
  const server = net.createServer((s) => {
    send = (m) => s.write(`${JSON.stringify(m)}\n`);
    s.on("error", () => undefined);
    s.on("data", (d) => {
      for (const l of d.toString().split("\n").filter(Boolean)) {
        const r = JSON.parse(l) as { id: number; cmd: string };
        if (r.cmd === "status") {
          send({ id: r.id, ok: true, mode: "realtime", instances: [], launches: [], refused: [], paused: false });
        } else held.push(r.id);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  let noted = 0;
  const runtime = {
    kind: "isaac",
    label: "fake",
    usesDocker: true,
    endpoint: () => ({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port }),
    followLogs: () => undefined,
    isRunning: async () => true,
    inspect: async () => ({ available: true, needsPrepare: false, running: true, containerState: "running" }),
    shadersPending: async () => true,
    noteShadersDone: async () => {
      noted++;
    },
  };
  const out = { appendLine: () => undefined };
  const ctl = new WorldController("", out as never, () => [], runtime as never);
  try {
    await ctl.refresh();
    assert.equal(ctl.state.phase, "running");
    assert.equal(ctl.state.compiling, false, "no picture asked for yet");
    const view = ctl.request("open_view", { name: "v" }, 50);
    const pause = ctl.request("pause", {}, 50);
    assert.equal(ctl.state.compiling, true);
    assert.match(ctl.state.detail ?? "", /only the first time/);
    await new Promise((r) => setTimeout(r, 200)); // four times what they would have waited
    for (const id of held) send({ id, ok: true });
    await Promise.all([view, pause]);
    const seen = async (fps: number) => {
      const got = new Promise((r) => ctl.once("viewStats", r));
      send({ event: "tick", k: 1, t_ns: 1, rtf: 1, paused: false, views: { v: { fps } } });
      await got;
    };
    for (const fps of [0, 5, 5]) await seen(fps);
    assert.equal(ctl.state.compiling, true, "the first pictures alone do not say it is over");
    await seen(5);
    assert.equal(ctl.state.compiling, false);
    assert.equal(ctl.state.detail, undefined);
    assert.equal(noted, 1);
    await assert.rejects(ctl.request("pause", {}, 50), /no answer from the world/);
  } finally {
    ctl.dispose();
    server.close();
  }
});
