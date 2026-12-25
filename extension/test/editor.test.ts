// Unit tests for World Editor model (Undo/Redo, BBox estimation, lossless YAML sync, snapshot) and webview HTML.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { importSingleAsset } from "../src/assets/installer";
import { arrayObject, backAgainst, createPaletteObject, pullObject, resizeObject } from "../src/editor/editor_geometry";
import { EditorHistory } from "../src/editor/editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot, sceneOf } from "../src/editor/editor_model";
import { worldEditorPage } from "../src/editor/editor_page";
import { type EditorSceneState, nextUniqueName, SceneTree } from "../src/editor/scene_tree";
import { assemble, sizeOf } from "../src/shared/assembly";
import { snapValue } from "../src/shared/format";
import { poseOf } from "../src/shared/pose";
import { DEFAULT_CAPABILITIES, type WorldObject } from "../src/shared/types";
import { type EditorSnapshot, type ThingRef } from "../src/shared/webview_protocol";
import { defaultWorldText, loadWorld } from "../src/world/io";
import { type AssetInfo } from "../src/world/lint";

const scene = (some: Partial<EditorSceneState>): EditorSceneState => ({
  objects: {},
  robots: {},
  layout: {},
  views: {},
  ...some,
});
const things = (...names: string[]): ThingRef[] => names.map((name) => ({ kind: "object", name }));
const NOW: Pick<EditorSnapshot, "runtime" | "canUndo" | "canRedo" | "options"> = {
  runtime: { running: false, paused: false, backend: "mock", hotEditPose: false, hotEditTopology: "rebuild_on_pause" },
  canUndo: false,
  canRedo: false,
  options: { viewOnly: false, childrenFollow: true },
};

test("the history of edits: undone and redone in order, a new edit ends the redo, and only so many are kept", () => {
  const history = new EditorHistory(2);
  const step = (n: number) => ({ before: `${n}`, after: `${n + 1}` });
  assert.deepEqual([history.last("undo"), history.last("redo")], [undefined, undefined]);
  for (const n of [0, 1, 2]) history.record(step(n)); // the first is dropped
  history.gone("undo");
  assert.deepEqual([history.last("undo"), history.last("redo")], [step(1), step(2)]);
  history.gone("undo");
  history.gone("undo"); // nothing more
  assert.deepEqual([history.last("undo"), history.last("redo")], [undefined, step(1)]);
  history.gone("redo");
  assert.deepEqual([history.last("undo"), history.last("redo")], [step(1), step(2)]);
  history.record(step(7));
  assert.deepEqual([history.last("undo"), history.last("redo")], [step(7), undefined]);
});

test("a new name is free, a place goes on the grid, and a size is that of the shape with its scale", () => {
  assert.equal(nextUniqueName("Box", { box: true, box_1: true }), "box_2");
  assert.equal(snapValue(1.37, 0.25), 1.25);
  assert.equal(snapValue(1.37, 0), 1.37);
  const size = (o: Partial<WorldObject>) => sizeOf({ position: [0, 0, 0], ...o }, () => [1.4, 0.7, 0.75]);
  assert.deepEqual(size({ box: [2, 3, 4], scale: [1, 2, 0.5] }), [2, 6, 2]);
  assert.deepEqual(size({ cylinder: { radius: 0.5, height: 2 }, scale: [1, 2, 1] }), [2, 2, 2]);
  assert.deepEqual(size({ sphere: { radius: 0.25 } }), [0.5, 0.5, 0.5]);
  assert.deepEqual(size({ asset: "props/desk", scale: [2, 1, 1] }), [2.8, 0.7, 0.75]);
});

test("a size that is pulled: a box side by side, what is round stays round, a model keeps its proportions", () => {
  const pulled = (o: Partial<WorldObject>, size: [number, number], was: [number, number]) => {
    const all: WorldObject = { position: [0, 0, 0], ...o };
    resizeObject(all, size, was);
    const { position: _p, ...rest } = all;
    return rest;
  };
  assert.deepEqual(pulled({ box: [1, 2, 3] }, [1.5, 2], [1, 2]), { box: [1.5, 2, 3] });
  assert.deepEqual(pulled({ box: [1, 2, 3], scale: [2, 1, 1] }, [3, 1], [2, 2]), {
    box: [1.5, 1, 3],
    scale: [2, 1, 1],
  });
  assert.deepEqual(pulled({ plane: [2, 2] }, [3, 1], [2, 2]), { plane: [3, 1] });
  assert.deepEqual(pulled({ cylinder: { radius: 0.5, height: 1 } }, [2, 2], [1, 1]), {
    cylinder: { radius: 1, height: 1 },
  });
  assert.deepEqual(pulled({ sphere: { radius: 0.5 } }, [0.5, 0.5], [1, 1]), { sphere: { radius: 0.25 } });
  assert.deepEqual(pulled({ asset: "lib/chair" }, [1, 2], [0.5, 1]), { asset: "lib/chair", scale: [2, 2, 2] });
  // a hinge at its left edge is there still; what is scaled has its joint scaled with it
  const joint = { type: "hinge", at: [-0.5, 0, 1] } as const;
  const hinged = (at: [number, number, number]) => ({ ...joint, at });
  assert.deepEqual(pulled({ box: [1, 0.1, 2], joint: hinged([-0.5, 0, 1]) }, [1.2, 0.1], [1, 0.1]), {
    box: [1.2, 0.1, 2],
    joint: hinged([-0.6, 0, 1]),
  });
  assert.deepEqual(pulled({ asset: "lib/door", joint: hinged([-0.5, 0, 1]) }, [2, 2], [1, 1]).joint, joint);
  assert.throws(() => pulled({ box: [1, 1, 1] }, [0, 1], [1, 1]), /above 0/);
});

test("an object that is pulled stands as high as it did, and what is in its frame stays where it is", () => {
  const s = scene({
    objects: {
      ball: { sphere: { radius: 0.5 }, position: [1, 0, 0.7] }, // 0.2 above the floor
      desk: { box: [2, 1, 0.8], position: [0, 0, 0.4], yaw: 90 },
      cup: { cylinder: { radius: 0.05, height: 0.1 }, position: [0.5, 0, 0.45], parent: "desk" },
      chair: { asset: "lib/chair", position: [4, 0, 0], autoZ: true },
    },
  });
  const infos = new Map<string, AssetInfo>([["lib/chair", { bbox: [0.5, 0.5, 1], placement: "floor", static: true }]]);
  const tree = new SceneTree(s, infos);
  const pull = (name: string, position: [number, number, number], size: [number, number], yaw = 0) =>
    pullObject(tree, { kind: "object", name, position, yaw }, size);
  pull("ball", [1.25, 0.25, 0.7], [1.5, 1.5]);
  assert.deepEqual(s.objects.ball, { sphere: { radius: 0.75 }, position: [1.25, 0.25, 0.95] });
  const cup = tree.pose({ kind: "object", name: "cup" })?.p;
  pull("desk", [0, 0.5, 0.4], [3, 1], 90);
  assert.deepEqual([s.objects.desk.box, s.objects.desk.position], [[3, 1, 0.8], [0, 0.5, 0.4]]); // prettier-ignore
  assert.deepEqual(s.objects.cup.position, [0, 0, 0.45]); // in its frame, which went half a metre
  assert.deepEqual(tree.pose({ kind: "object", name: "cup" })?.p.map((v) => snapValue(v, 0)), cup?.map((v) => snapValue(v, 0))); // prettier-ignore
  pull("chair", [4, 0, 0], [1, 1]);
  assert.deepEqual([s.objects.chair.scale, s.objects.chair.autoZ], [[2, 2, 2], true]);
});

test("applySceneStateToWorldFile updates objects/robots losslessly and preserves comments", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-editor-"));
  try {
    const file = path.join(tmp, "world.yaml");
    fs.writeFileSync(file, `# custom header comment\n${defaultWorldText("editor_demo")}`);

    const updated = applySceneStateToWorldFile(
      file,
      scene({
        objects: {
          crate: createPaletteObject("box", 2.25, -1.5),
          pillar: createPaletteObject("cylinder", -2, 1),
        },
        robots: { r1: { robot: "rover", position: [0, 1, 0], yaw: 90 } },
      }),
    );
    assert.equal(Object.keys(updated.objects).length, 2);
    assert.deepEqual(updated.objects.crate.position, [2.25, -1.5, 0.5]);
    assert.equal(updated.robots.r1.yaw, 90);

    const rawText = fs.readFileSync(file, "utf8");
    assert.ok(rawText.includes("# custom header comment"));
    assert.ok(rawText.includes("# a ground plane at z = 0"));

    // Deleting an object removes it cleanly
    const afterDelete = applySceneStateToWorldFile(
      file,
      scene({ objects: { pillar: updated.objects.pillar }, robots: updated.robots }),
    );
    assert.deepEqual(Object.keys(afterDelete.objects), ["pillar"]);

    // Invalid object must throw and leave world.yaml untouched
    assert.throws(() =>
      applySceneStateToWorldFile(file, scene({ objects: { bad: { box: [-1, 1, 1], position: [0, 0, 0] } } })),
    );
    assert.deepEqual(Object.keys(loadWorld(file).objects), ["pillar"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an edit changes its own line of world.yaml and no other, in every template", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-editor-"));
  const templates = path.resolve(__dirname, "../../../world/fw_world/authoring/templates");
  try {
    for (const template of fs.readdirSync(templates)) {
      const file = path.join(tmp, "world.yaml");
      const text = fs.readFileSync(path.join(templates, template, "world.yaml"), "utf8");
      fs.writeFileSync(file, text);
      const next = sceneOf(loadWorld(file));
      const names = Object.keys(next.objects);
      const last = names.at(-1);
      if (last) next.objects[last].position[0] += 0.25;
      else next.robots.r1 = { robot: "rover", position: [0, 0, 0], yaw: 0 };
      applySceneStateToWorldFile(file, next);
      const [before, after] = [text.split("\n"), fs.readFileSync(file, "utf8").split("\n")];
      const changed = after.filter((line) => !before.includes(line));
      assert.equal(changed.length, names.length ? 1 : 2, `${template}:\n${changed.join("\n")}`); // robots:, r1
      assert.match(changed.at(-1)!, new RegExp(`^ {2}${last ?? "r1"}: \\{ .* \\}`));
      assert.equal(before.length + (names.length ? 0 : 1), after.length, template);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an entry written over several lines keeps its keys' order and its comments when some of it changes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-editor-"));
  const file = path.join(tmp, "world.yaml");
  const text = `fw_world: 1
objects:
  table:
    box: [1.2, 0.8, 0.7]
    # from the door
    position: [1, 2, 0.35] # metres
    color: [0.5, 0.4, 0.3]
  lamp: { sphere: { radius: 0.1 }, position: [1, 2, 0.8] }
`;
  try {
    fs.writeFileSync(file, text);
    const { objects } = loadWorld(file);
    const { color: _color, ...table } = objects.table;
    applySceneStateToWorldFile(
      file,
      scene({ objects: { ...objects, table: { ...table, position: [1, 3, 0.35], static: false } } }),
    );
    assert.equal(
      fs.readFileSync(file, "utf8"),
      text
        .replace("position: [1, 2, 0.35]", "position: [1, 3, 0.35]")
        .replace("color: [0.5, 0.4, 0.3]", "static: false"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildEditorSnapshot merges dual-scope assets with project precedence and worldEditorPage has offline CSP", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-snap-"));
  try {
    const worldDir = path.join(tmp, "w");
    const globalRoot = path.join(tmp, "g");
    fs.mkdirSync(worldDir, { recursive: true });
    const worldFile = path.join(worldDir, "world.yaml");
    fs.writeFileSync(worldFile, defaultWorldText("snap_world"));

    const objFile = path.join(tmp, "item.obj");
    fs.writeFileSync(objFile, "v 0 0 0\n");
    importSingleAsset(objFile, { scope: "global", globalRoot, libraryName: "pack", assetId: "chair" });
    importSingleAsset(objFile, {
      scope: "project",
      worldFolder: worldDir,
      globalRoot,
      libraryName: "pack",
      assetId: "chair",
    });

    const w = loadWorld(worldFile);
    const snap = buildEditorSnapshot(w, globalRoot, {
      ...NOW,
      runtime: {
        running: true,
        paused: true,
        backend: "mujoco",
        hotEditPose: DEFAULT_CAPABILITIES.hot_edit_pose,
        hotEditTopology: "rebuild_on_pause",
      },
      canUndo: true,
    });
    assert.equal(snap.assets.length, 1);
    assert.equal(snap.assets[0].ref, "pack/chair");
    assert.equal(snap.assets[0].scope, "project");
    assert.equal(snap.canUndo, true);
    assert.equal(snap.runtime.backend, "mujoco");

    const html = worldEditorPage("TEST_NONCE_123", "vscode-webview://test", "Editor <Test>");
    assert.ok(html.includes('nonce="TEST_NONCE_123"'));
    assert.ok(html.includes("Editor &lt;Test&gt;"));
    assert.ok(html.includes("2D Top-Down"));
    assert.ok(html.includes("3D Preview"));
    assert.ok(!/https?:\/\/cdn/i.test(html)); // zero external CDN scripts
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a thing is backed against the nearest side of what is as high up as it is, its front (-Y) facing away", () => {
  const parts = (objects: Record<string, WorldObject>) =>
    Object.entries(objects).flatMap(([name, o]) => assemble(name, o, (it) => sizeOf(it, () => [1, 1, 1])).parts);
  const others = parts({
    south: { box: [8, 0.1, 2.5], position: [0, -3, 1.25] },
    east: { box: [0.1, 6, 2.5], position: [4, 0, 1.25] },
    floor: { box: [8, 6, 0.1], position: [0, 0, -0.05] }, // it stands on that
    lamp: { box: [1, 1, 0.1], position: [1, -1.5, 2.4] }, // over it
  });
  const back = (o: Partial<WorldObject>, all = others) => {
    const it: WorldObject = { box: [1.2, 0.6, 2], position: [0, 0, 1], ...o };
    return backAgainst(poseOf(it), parts({ it }), all);
  };
  assert.deepEqual(back({ position: [1, -2, 1] }), { position: [1, -2.64, 1], yaw: 180 }); // 3 - 0.05 - 0.3 - 0.01
  assert.deepEqual(back({ position: [3.2, 1, 1] }), { position: [3.64, 1, 1], yaw: -90 }); // its front into the room
  assert.deepEqual(back({ position: [3.2, 1, 1], yaw: 33 }), { position: [3.64, 1, 1], yaw: -90 }); // however it stood
  // of a group whose origin is at its left end it is still the back that goes there
  const group = { a: { box: [1, 0.6, 2], position: [0.5, 0, 1] } } as Record<string, WorldObject>;
  assert.deepEqual(back({ box: undefined, group, position: [1, -2, 0] }), { position: [1.5, -2.64, 0], yaw: 180 });
  assert.equal(back({}, []), undefined);
  assert.equal(back({}, parts({ low: { box: [1, 1, 0.1], position: [2, 0, -0.05] } })), undefined);
});

test("things are lined up on the middle of the first one and spaced evenly between the outermost", () => {
  const box = (x: number, y: number): WorldObject => ({ box: [1, 1, 1], position: [x, y, 0.5] });
  const objects: Record<string, WorldObject> = {
    a: box(0, 0),
    b: box(3, 1),
    c: box(1, 2),
    // its origin at its corner
    group: { position: [5, 5, 0], group: { x: { box: [2, 2, 1], position: [1, 1, 0.5] } } },
  };
  const robots = { r1: { robot: "rover", position: [7, 7, 0] as [number, number, number], yaw: 0 } };
  const tree = new SceneTree(scene({ objects, robots }), new Map());
  const all = [...things("a", "b", "c", "group"), { kind: "robot", name: "r1" } as const];
  tree.arrange(all, "alignY", false);
  assert.deepEqual(
    [objects.b, objects.c, objects.group, robots.r1].map((o) => o.position[1]),
    [0, 0, -1, 0],
  );
  tree.arrange(things("a", "b", "c"), "distributeX", false);
  assert.deepEqual(
    [objects.a, objects.c, objects.b].map((o) => o.position[0]),
    [0, 1.5, 3],
  );
  objects.b.locked = true;
  tree.arrange(things("a", "b", "c"), "alignX", false);
  assert.deepEqual(
    [objects.a, objects.b, objects.c].map((o) => o.position[0]),
    [0, 3, 0],
  );
});

test("a row of an object expands to its copies, in its place, turn and frame", () => {
  const infos = new Map<string, AssetInfo>([["lib/chair", { bbox: [0.5, 0.5, 1], placement: "floor", static: true }]]);
  const s = scene({
    objects: {
      chair: { asset: "lib/chair", position: [1, 2, 0], yaw: 90, autoZ: true },
      crate: { box: [0.5, 0.5, 0.5], position: [0, 0, 0.25], color: [1, 0, 0], parent: "table", locked: true },
      cup: { sphere: { radius: 0.05 }, position: [0, 0, 0.3], parent: "crate" },
      table: { box: [2, 1, 1], position: [5, 5, 0.5], yaw: 90 },
    },
  });
  const tree = new SceneTree(s, infos);
  arrayObject(tree, "chair", 3, [0, 1.5]);
  arrayObject(tree, "crate", 2, [1, 0]);
  assert.deepEqual(Object.keys(s.objects), ["cup", "table"]);
  const place = (name: string) => {
    const { parts } = tree.frames().assembly(name);
    return parts.map(({ pose: { p } }) => p.map((v) => Math.round(v * 1000) / 1000));
  };
  assert.deepEqual(place("chair"), [
    [1, 2, 0],
    [1, 3.5, 0],
    [1, 5, 0],
  ]);
  assert.deepEqual(place("crate"), [
    [5, 5, 0.75],
    [5, 6, 0.75],
  ]);
  assert.deepEqual(place("cup"), [[5, 5, 1.05]]); // it stays where it is
  const { crate } = tree.frames().things;
  assert.deepEqual([crate.parent, crate.locked, crate.group?.n1.color], ["table", true, [1, 0, 0]]);
  assert.equal(tree.frames().things.chair.group?.n1.yaw, 90);
  assert.throws(() => arrayObject(tree, "table", 1, [1, 0]), /2 or more/);
});

test("the editor keeps [x, y] and on: as written, rewrites only what changed, and shows worked-out heights", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-autoz-"));
  try {
    const file = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      file,
      `${defaultWorldText("autoz")}`.replace(/^objects:.*$/m, "") +
        "objects:\n  desk:\n    box: [1.2, 0.6, 0.8]  # by hand\n    position: [0, 0]\n  lamp: { box: [0.2, 0.2, 0.4], position: [0, 0], on: desk }\n" +
        "layout:\n  hall: { room: { size: [6, 4], height: 2.5 } }\n",
    );
    const w = loadWorld(file);
    const snap = buildEditorSnapshot(w, path.join(tmp, "g"), NOW);
    assert.equal(snap.objects.desk.position[2], 0.4); // a box on the floor: half its height
    assert.equal(snap.objects.lamp.position[2], 1); // it stands on the desk's top
    assert.ok(snap.layout.hall.group?.wall_n);
    assert.deepEqual([snap.written.objects.lamp.on, Object.keys(snap.objects)], ["desk", ["desk", "lamp"]]);
    // the editor moves the lamp: [x, y] and on: stay; the desk, unchanged, keeps its comment
    const next = sceneOf(w);
    next.objects.lamp.position = [0.3, 0.1, 0.8];
    applySceneStateToWorldFile(file, next);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /# by hand/);
    assert.match(text, /lamp: \{[^}]*position: \[0\.3, 0\.1\][^}]*on: desk/);
    assert.doesNotMatch(text, /autoZ/);
    // a new asset dropped from the palette gets [x, y]
    assert.deepEqual(createPaletteObject("asset", 1, 2, "lib/rug").autoZ, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
