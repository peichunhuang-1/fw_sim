// Things of a world saved as an asset: what it says it is made of, the models that are copied into it, and that it can
// be placed like any other then, with nothing else installed.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { type SaveAs, saveAsset } from "../src/assets/save_asset";
import { assetInfos, listLibraries, resolveAsset } from "../src/assets/store";
import { registerSaveAssetCommand } from "../src/commands/save_asset_command";
import type { ThingRef } from "../src/shared/webview_protocol";
import { ui } from "../src/ui/dialogs";
import { checkWorldFile } from "../src/world/check";
import { loadWorld, setEntry } from "../src/world/io";
import { expandWorld, framesOf } from "../src/world/layout_expand";
import { settings } from "./vscode_stub";

const LIBRARIES = path.resolve(__dirname, "../../../tests/fixtures/assets/libraries");
const CUBE = "v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\nf 1 3 4\nf 2 3 4\n";

/** The folder of a world of these entries, with the fixture libraries installed for every world. */
function worldOf(t: TestContext, yaml: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-save-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const [file, root, own] = ["world.yaml", "global", "libraries"].map((name) => path.join(folder, name));
  fs.writeFileSync(file, `fw_world: 1\n${yaml}`);
  fs.cpSync(LIBRARIES, root, { recursive: true });
  const refs = (names: string[]): ThingRef[] => names.map((name) => ({ kind: "object", name }));
  return {
    folder,
    file,
    root,
    /** Saves some of its things in the world's own library `mine`. */
    save: (names: string[], id: string, more: Partial<SaveAs> = {}) =>
      saveAsset(loadWorld(file), refs(names), { library: path.join(own, "mine"), id, ...more }, root),
    asset: (id: string, file = "asset.yaml") => path.join(own, "mine", "assets", id, file),
    place: (name: string, entry: object) => setEntry(file, "objects", name, entry as never),
    wrong: () => {
      const { errors = [], warnings = [] } = checkWorldFile(file, { assetsRoot: root, robotsRoot: "" });
      return [...errors, ...warnings].map(({ message }) => message);
    },
    frames: () => {
      const world = loadWorld(file);
      return framesOf(world, assetInfos(world.folder, root));
    },
  };
}

const DOORWAY = `objects:
  wall: { box: [3, 0.1, 2.5], position: [2, 1], yaw: 90, openings: { door: { size: [0.9, 2.1], at: [0, -0.2] } } }
  leaf:
    { parent: wall/door, box: [0.88, 0.04, 2.08], position: [0, 0], color: [0.6, 0.4, 0.2], mass: 15,
      joint: { type: hinge, at: [-0.44, 0, 0], range: [0, 100] } }
  knob: { parent: leaf, sphere: 0.03, position: [0.38, -0.05, 0] }
`;

test("a door that was made in the editor is an asset, and two more of it stand there", (t) => {
  const world = worldOf(t, DOORWAY);
  const before = fs.readFileSync(world.file, "utf8");
  const { ref, left } = world.save(["wall"], "Doorway");
  assert.deepEqual([ref, left], ["mine/doorway", []]);
  assert.equal(fs.readFileSync(world.file, "utf8"), before, "the world stays as it is");
  assert.equal(
    fs.readFileSync(world.asset("doorway"), "utf8"),
    `# fw_sim asset (fw_asset: 2, spec/asset.schema.json), saved from a world. It is made of what object says, as
# world.yaml writes an object; its models are the assets in parts/.

fw_asset: 2
name: Doorway
category: general
tags: []
front: -Y
placement: floor
object:
  group:
    wall: { box: [3, 0.1, 2.5], openings: { door: { at: [0, -0.2], size: [0.9, 2.1] } }, position: [0, 0, 1.25] }
    leaf:
      joint: { type: hinge, at: [-0.44, 0, 0], range: [0, 100] }
      position: [0, 0, 1.04]
      group:
        leaf: { box: [0.88, 0.04, 2.08], color: [0.6, 0.4, 0.2], mass: 15 }
        knob: { sphere: { radius: 0.03 }, position: [0.38, -0.05, 0] }
`,
  );

  world.place("second", { asset: ref, position: [6, 1], yaw: 90 });
  world.place("third", { asset: ref, position: [9, 1], parts: { leaf: { joint: { start: 45 } } } });
  assert.deepEqual(world.wrong(), []);
  const frames = world.frames();
  const [was, is] = [frames.assembly("leaf"), frames.assembly("second")];
  assert.deepEqual(
    is.joints.map(({ name, start }) => [name, start]),
    [["second/leaf", 0]],
  );
  assert.deepEqual(
    is.frames["second/leaf"].p.map((v, i) => Math.round((v - was.frames.leaf.p[i]) * 1e4) / 1e4),
    [4, 0, 0],
  );
  assert.deepEqual(
    frames.assembly("third").joints.map(({ name, start }) => [name, start]),
    [["third/leaf", 45]],
  );
});

test("all that it is made of is copied into it: it needs no other library, and no file of the world's", (t) => {
  const world = worldOf(
    t,
    `objects:
  cab: { asset: madelib/cabinet, position: [0, 0], parts: { door: { joint: { start: -30 } } } }
  other: { asset: madelib/cabinet, position: [2, 0] }
  desk: { asset: fixlib/desk, position: [0, 2], scale: [1, 1, 0.5] }
  post: { file: ./meshes/Post.obj, position: [3, 3, 0], collision: box }
  tile: { file: meshes/Post.obj, position: [4, 3, 0] }
`,
  );
  fs.mkdirSync(path.join(world.folder, "meshes"));
  fs.writeFileSync(path.join(world.folder, "meshes", "Post.obj"), `mtllib Post.mtl\n${CUBE}`);
  fs.writeFileSync(path.join(world.folder, "meshes", "Post.mtl"), "newmtl red\nKd 1 0 0\n");
  const names = ["cab", "other", "desk", "post", "tile"];
  const { ref, dir } = world.save(names, "room");
  assert.deepEqual(fs.readdirSync(path.join(dir, "parts")).sort(), ["desk", "door", "frame", "post"], "each once");
  assert.deepEqual(fs.readdirSync(path.join(dir, "parts", "post")).sort(), ["Post.mtl", "asset.yaml", "model.obj"]);
  const { object } = parse(fs.readFileSync(path.join(dir, "asset.yaml"), "utf8"));
  assert.deepEqual(object.group.cab.group.door, {
    asset: "./parts/door",
    position: [0, -0.21, 0],
    color: [0.8, 0.3, 0.2],
    joint: { type: "hinge", at: [-0.3, 0, 0], range: [-110, 0], start: -30 },
  });
  assert.deepEqual([object.group.desk.scale, object.group.post.collision], [[1, 1, 0.5], "box"]);

  // the library alone, somewhere else
  const elsewhere = worldOf(t, `objects:\n  it: { asset: ${ref}, position: [0, 0] }\n`);
  fs.rmSync(elsewhere.root, { recursive: true });
  fs.renameSync(path.join(world.folder, "libraries"), path.join(elsewhere.folder, "libraries"));
  assert.deepEqual(elsewhere.wrong(), []);
  const { objects } = expandWorld(loadWorld(elsewhere.file), assetInfos(elsewhere.folder, elsewhere.root));
  assert.deepEqual(Object.keys(objects.it.group ?? {}), names);
  for (const backend of ["isaac", "mujoco", "mock"]) {
    for (const part of ["desk", "door", "frame", "post"]) {
      const { modelPath } = resolveAsset(`${ref}/parts/${part}`, elsewhere.folder, elsewhere.root, backend);
      assert.ok(fs.existsSync(modelPath), modelPath);
    }
  }
});

test("an asset takes the place of another only where that is said, also of the one that it is made of", (t) => {
  const world = worldOf(t, "objects:\n  cab: { asset: madelib/cabinet, position: [1, 1] }\n");
  const { ref } = world.save(["cab"], "cab");
  const saved = () => parse(fs.readFileSync(world.asset("cab"), "utf8")).object.group;
  world.place("cab", { asset: ref, parts: { door: { color: [0, 0, 1] } } });
  assert.throws(() => world.save(["cab"], "cab"), /there is an asset mine\/cab already/);
  assert.deepEqual(saved().door.color, [0.8, 0.3, 0.2]);
  world.save(["cab"], "cab", { replace: true });
  assert.deepEqual(
    [Object.keys(saved()), saved().door.color],
    [
      ["frame", "door"],
      [0, 0, 1],
    ],
  );
  assert.deepEqual(world.wrong(), []);

  // with what stands in its frame, and touches its door as before: beside it
  world.place("lamp", { box: [0.1, 0.1, 0.3], position: [0, 0], parent: "cab" });
  world.save(["cab"], "cab", { replace: true });
  assert.deepEqual(Object.keys(saved()), ["cab", "lamp"]);
  assert.deepEqual(saved().lamp, { box: [0.1, 0.1, 0.3], position: [0, 0, 0.95] });
  assert.match(
    world.wrong()[0],
    /cab\.parts\.door: mine\/cab has no such part; there are cab, cab\/frame, cab\/door, lamp$/,
  );
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(world.asset("cab")))), ["cab"], "nothing is left over");
  assert.ok(fs.existsSync(world.asset("cab", "parts/door/model.obj")));
});

test("what cannot be saved is refused with the reason, and leaves nothing behind", (t) => {
  const world = worldOf(
    t,
    `objects:
  arm: { file: ./arm.urdf }
  gone: { asset: nolib/chair }
  cab: { asset: madelib/cabinet, parts: { lid: null } }
  box: { box: [1, 1, 1] }
`,
  );
  assert.throws(() => world.save(["box", "arm"], "x"), /\.\/arm\.urdf: a \.urdf file can be made of others: import it/);
  assert.throws(() => world.save(["gone"], "x"), /asset nolib\/chair is not installed/);
  assert.throws(() => world.save(["cab"], "x"), /objects\.cab\.parts\.lid: madelib\/cabinet has no such part/);
  assert.equal(fs.existsSync(path.join(world.folder, "libraries")), false);
  world.save(["box"], "x");
  assert.throws(() => world.save(["box", "arm"], "x", { replace: true }), /import it/);
  assert.deepEqual(parse(fs.readFileSync(world.asset("x"), "utf8")).object, { box: [1, 1, 1] });
  assert.deepEqual(fs.readdirSync(path.join(world.folder, "libraries", "mine", "assets")), ["x"]);
});

test("one asset saved as another is found by what the first says, unless told otherwise", (t) => {
  const world = worldOf(
    t,
    "objects:\n  desk: { asset: fixlib/desk, scale: [2, 1, 1] }\n  cup: { sphere: 0.1, parent: desk }\n",
  );
  const about = (id: string) => {
    const [{ assets }] = listLibraries(world.folder, world.root);
    const { name, category, front, placement, clearance } = assets.find(({ manifest }) => manifest.id === id)!.manifest;
    return { name, category, front, placement, clearance };
  };
  const { manifest: desk } = listLibraries(undefined, world.root)[0].assets.find((it) => it.ref === "fixlib/desk")!;
  world.save(["cup", "desk"], "long_desk");
  const { category, front, placement, clearance } = desk;
  assert.deepEqual(about("long_desk"), { name: "Long Desk", category, front, placement, clearance });
  world.save(["desk"], "other", { about: { name: "Mine", placement: "wall" } });
  assert.deepEqual(about("other"), { name: "Mine", category, front, placement: "wall", clearance });
});

/** The command, on a world: `run` it with these answers to what it asks, by what each question begins with; gives what it
 * asked, with what it offers, and what it told. */
function command(t: TestContext, world: { folder: string; file: string; root: string }) {
  const [dialogs, before, home] = [{ ...ui }, { ...settings }, process.env.HOME];
  process.env.HOME = world.folder; // whoever runs this may have the authoring tools
  t.after(() => {
    Object.assign(ui, dialogs);
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, before);
    process.env.HOME = home;
  });
  settings.assetsRoot = world.root;
  let save: (arg?: unknown) => Promise<unknown> = async () => undefined;
  let shown = 0;
  const ctl = { worldFile: () => world.file };
  const out = { appendLine: () => undefined, append: () => undefined };
  const deps = { ctl, worldDir: path.join(world.folder, "dist"), out, refreshWorldUi: () => shown++ };
  registerSaveAssetCommand((_id, _what, f) => (save = f), deps as never);

  return async (arg: unknown, answers: Record<string, unknown>) => {
    const asked: Record<string, unknown> = {};
    const answer = (question: string, offered: unknown): unknown => {
      asked[question] = offered;
      const known = Object.keys(answers).find((it) => question.startsWith(it));
      assert.ok(known !== undefined, `nobody expected to be asked: ${question}`);
      return answers[known];
    };
    const labels = (rows: { label: string }[]) => rows.map(({ label }) => label);
    const rowsOf = (rows: { label: string }[], title: string) => {
      const chosen = [answer(title, labels(rows)) ?? []].flat();
      return rows.filter(({ label }) => chosen.includes(label));
    };
    Object.assign(ui, {
      ask: async ({ title, value }: { title: string; value: string }) => answer(title, value),
      confirm: async (text: string, yes: string) => answer(text, yes),
      pickItem: async (rows: { label: string }[], { title }: { title: string }) => rowsOf(rows, title)[0],
      pickItems: async (rows: { label: string }[], { title }: { title: string }) => rowsOf(rows, title),
      info: async (text: string, ...offered: string[]) => void (asked[text] = offered),
    });
    shown = 0;
    await save(arg);
    return { asked, shown };
  };
}

test("Save as Asset: asks into which library and by what name, and draws its picture", async (t) => {
  const world = worldOf(t, `${DOORWAY}views:\n  eye: { parent: wall, position: [0, -3, 0], look_at: [0, 0, 0] }\n`);
  const save = command(t, world);
  const python = path.join(world.folder, "python"); // one that has every module, and notes what it is asked
  const args = path.join(world.folder, "args.txt");
  fs.writeFileSync(python, `#!/bin/sh\n[ "$1" = -c ] && echo "[]" && exit\nprintf '%s ' "$@" > "${args}"\necho "{}"\n`);
  fs.chmodSync(python, 0o755);
  const ask = {
    "Into which asset library": "$(add) New library…",
    "Where the new library is": "$(folder) Project library",
  };
  const names = { "Name of the new library": "mine", "Name of the asset": "My Doorway" };

  // from the World Editor, or an item of the Objects list; into a new library
  settings.pythonPath = python;
  const { asked, shown } = await save([{ kind: "object", name: "wall" }], { ...ask, ...names });
  assert.deepEqual(asked, {
    "Into which asset library": ["fixlib", "madelib", "$(add) New library…"],
    "Where the new library is": ["$(folder) Project library", "$(globe) Global library"],
    "Name of the new library": "local_assets",
    "Name of the asset": "wall",
    "fw sim: saved mine/my_doorway, without eye: no robot or view can be part of an asset": [],
  });
  assert.equal(shown, 2, "once it is there, and once it has a picture");
  assert.match(fs.readFileSync(args, "utf8"), /asset draw mine\/my_doorway --world \S+ $/);
  assert.ok(fs.existsSync(world.asset("my_doorway")));

  fs.writeFileSync(
    python,
    `#!/bin/sh\n[ "$1" = -c ] && echo "[]" && exit\necho '{"ok": false, "error": "no room"}'\nexit 2\n`,
  );
  const pictured = { "Into which asset library": "mine", "Name of the asset": "knob" };
  const { asked: told } = await save("knob", { ...pictured, "fw sim: saved mine/knob": undefined });
  assert.deepEqual(Object.keys(told).at(-1), "fw sim: saved mine/knob. Its picture could not be drawn: no room");

  // one that is of that asset is saved as that again, if it is to be; without the tools there is no picture
  delete settings.pythonPath;
  world.place("second", { asset: "mine/my_doorway", position: [6, 1], parts: { leaf: { joint: { start: 45 } } } });
  const again = { "Into which asset library": "mine", "Name of the asset": "my_doorway" };
  const question = "mine/my_doorway is there already. Replace it?";
  const saved = () => fs.readFileSync(world.asset("my_doorway"), "utf8");
  const was = saved();
  const no = await save({ ref: { kind: "object", name: "second" } }, { ...again, [question]: undefined });
  assert.deepEqual([no.asked["Name of the asset"], no.shown, saved()], ["my_doorway", 0, was]);
  const yes = await save({ ref: { kind: "object", name: "second" } }, { ...again, [question]: "Replace" });
  assert.deepEqual(yes.asked["fw sim: saved mine/my_doorway. It has no picture yet"], ["Draw it"]);
  assert.match(saved(), /start: 45/);

  // from the Command Palette: of all that there is in the world
  const what = "What the asset is made of: these, with all that is in their frames";
  const none = await save(undefined, { [what]: undefined });
  assert.deepEqual(none.asked, { [what]: ["wall", "leaf", "knob", "second"] });
  await save(undefined, { [what]: ["leaf", "second"], ...again, "Name of the asset": "two" });
  assert.deepEqual(Object.keys(parse(fs.readFileSync(world.asset("two"), "utf8")).object.group), ["leaf", "second"]);
  for (const stop of [ask, { "Into which asset library": undefined }, { ...again, "Name of the asset": undefined }]) {
    const answers = {
      ...stop,
      ...("Where the new library is" in stop ? { "Where the new library is": undefined } : {}),
    };
    assert.equal((await save("wall", answers)).shown, 0);
  }
});
