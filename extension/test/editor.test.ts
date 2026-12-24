// Unit tests for World Editor model (Undo/Redo, BBox estimation, lossless YAML sync, snapshot) and webview HTML.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { importSingleAsset } from "../src/assets/installer";
import {
  arrangeObjects,
  arrayObject,
  createPaletteObject,
  type EditorSceneState,
  estimateObjectBBox,
  flattenPieces,
  nextUniqueName,
  snapToWall,
  wallSegments,
} from "../src/editor/editor_geometry";
import { EditorHistory } from "../src/editor/editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot } from "../src/editor/editor_model";
import { worldEditorPage } from "../src/editor/editor_page";
import { snapValue } from "../src/shared/format";
import { DEFAULT_CAPABILITIES, type Vec3, type WorldObject } from "../src/shared/types";
import { defaultWorldText, loadWorld } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";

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

test("estimateObjectBBox, nextUniqueName, and snapValue work across all v2 object shapes", () => {
  assert.deepEqual(estimateObjectBBox({ box: [2, 3, 4], position: [0, 0, 2], scale: [1, 2, 0.5] }), [2, 6, 2]);
  assert.deepEqual(estimateObjectBBox({ cylinder: { radius: 0.5, height: 2 }, position: [0, 0, 1] }), [1, 1, 2]);
  assert.deepEqual(estimateObjectBBox({ sphere: { radius: 0.25 }, position: [0, 0, 0.25] }), [0.5, 0.5, 0.5]);
  assert.deepEqual(
    estimateObjectBBox(
      { asset: "props/desk", position: [0, 0, 0] },
      new Map<string, Vec3>([["props/desk", [1.4, 0.7, 0.75]]]),
    ),
    [1.4, 0.7, 0.75],
  );
  const groupObj: WorldObject = {
    position: [0, 0, 0],
    group: {
      a: { box: [1, 1, 1], position: [-1, 0, 0.5] },
      b: { box: [1, 1, 2], position: [1, 0, 1] },
    },
  };
  assert.deepEqual(estimateObjectBBox(groupObj), [3, 1, 2]);

  assert.equal(nextUniqueName("Box", { box: true, box_1: true }), "box_2");
  assert.equal(snapValue(1.37, 0.25), 1.25);
  assert.equal(snapValue(1.37, 0), 1.37);
});

test("applySceneStateToWorldFile updates objects/robots losslessly and preserves comments", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-editor-"));
  try {
    const file = path.join(tmp, "world.yaml");
    fs.writeFileSync(file, `# custom header comment\n${defaultWorldText("editor_demo")}`);

    const updated = applySceneStateToWorldFile(file, {
      objects: {
        crate: createPaletteObject("box", 2.25, -1.5),
        pillar: createPaletteObject("cylinder", -2, 1),
      },
      robots: {
        r1: { robot: "rover", position: [0, 1, 0], yaw: 90 },
      },
    });
    assert.equal(Object.keys(updated.objects).length, 2);
    assert.deepEqual(updated.objects.crate.position, [2.25, -1.5, 0.5]);
    assert.equal(updated.robots.r1.yaw, 90);

    const rawText = fs.readFileSync(file, "utf8");
    assert.ok(rawText.includes("# custom header comment"));
    assert.ok(rawText.includes("# a ground plane at z = 0"));

    // Deleting an object removes it cleanly
    const afterDelete = applySceneStateToWorldFile(file, {
      objects: { pillar: updated.objects.pillar },
      robots: updated.robots,
    });
    assert.deepEqual(Object.keys(afterDelete.objects), ["pillar"]);

    // Invalid object must throw and leave world.yaml untouched
    assert.throws(() =>
      applySceneStateToWorldFile(file, {
        objects: { bad: { box: [-1, 1, 1], position: [0, 0, 0] } },
        robots: {},
      }),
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
      const scene: EditorSceneState = structuredClone(loadWorld(file));
      const names = Object.keys(scene.objects);
      const last = names.at(-1);
      if (last) scene.objects[last].position[0] += 0.25;
      else scene.robots.r1 = { robot: "rover", position: [0, 0, 0], yaw: 0 };
      applySceneStateToWorldFile(file, scene);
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
    const { objects, robots } = loadWorld(file);
    const { color: _color, ...table } = objects.table;
    applySceneStateToWorldFile(file, {
      objects: { ...objects, table: { ...table, position: [1, 3, 0.35], static: false } },
      robots,
    });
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
    const snap = buildEditorSnapshot(
      w,
      globalRoot,
      {
        running: true,
        paused: true,
        backend: "mujoco",
        hotEditPose: DEFAULT_CAPABILITIES.hot_edit_pose,
        hotEditTopology: "rebuild_on_pause",
      },
      { canUndo: true, canRedo: false },
    );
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

test("snapToWall backs an object against the nearest wall, its front (-Y) facing away", () => {
  // a room's south wall along x at y = -3 (0.1 m thick) and east wall along y at x = 4
  const walls = wallSegments(
    {
      south: { box: [8, 0.1, 2.5], position: [0, -3, 1.25] },
      east: { box: [0.1, 6, 2.5], position: [4, 0, 1.25] },
      table: { box: [1, 1, 0.8], position: [0, 0, 0.4] }, // not a wall
    },
    [],
  );
  assert.equal(walls.length, 2);
  const s = snapToWall([1, -2, 0], [1.2, 0.6, 2], walls);
  assert.deepEqual(s, { position: [1, -2.64, 0], yaw: 180 }); // back on the wall: 3 - 0.05 - 0.3 - 0.01, faces +y
  const e = snapToWall([3.2, 1, 0], [1.2, 0.6, 2], walls);
  assert.deepEqual(e, { position: [3.64, 1, 0], yaw: -90 }); // front (-Y) turned to -x, into the room
  assert.equal(snapToWall([0, 0, 0], [1, 1, 1], []), undefined);
});

test("arrangeObjects aligns on the first and spaces evenly between the outermost", () => {
  const objects: Record<string, WorldObject> = {
    a: { box: [1, 1, 1], position: [0, 0, 0.5] },
    b: { box: [1, 1, 1], position: [3, 1, 0.5] },
    c: { box: [1, 1, 1], position: [1, 2, 0.5] },
  };
  arrangeObjects(objects, ["a", "b", "c"], "alignY");
  assert.deepEqual([objects.b.position[1], objects.c.position[1]], [0, 0]);
  arrangeObjects(objects, ["a", "b", "c"], "distributeX");
  assert.deepEqual([objects.a.position[0], objects.c.position[0], objects.b.position[0]], [0, 1.5, 3]);
});

test("arrayObject makes an along: row that expands to the copies, in the object's place and yaw", () => {
  const scene: EditorSceneState = {
    objects: {
      chair: { asset: "lib/chair", position: [1, 2, 0], yaw: 90, autoZ: true },
      crate: { box: [0.5, 0.5, 0.5], position: [0, 0, 0.25], color: [1, 0, 0] },
    },
    robots: {},
    layout: {},
  };
  arrayObject(scene, "chair", 3, [0, 1.5]);
  arrayObject(scene, "crate", 2, [1, 0]);
  assert.deepEqual(Object.keys(scene.objects), []);
  const w = expandWorld(
    { objects: {}, layout: scene.layout, file: "/w/world.yaml", folder: "/w" } as unknown as Parameters<
      typeof expandWorld
    >[0],
    new Map(),
  );
  const chairs = Object.values(w.objects.chair.group ?? {});
  assert.deepEqual(
    chairs.map((c) => [c.position[0], c.position[1], c.yaw]),
    [
      [1, 2, 90],
      [1, 3.5, 90],
      [1, 5, 90],
    ],
  );
  assert.equal(chairs[0].asset, "lib/chair");
  const crates = Object.values(w.objects.crate.group ?? {});
  assert.deepEqual(
    crates.map((c) => c.position),
    [
      [0, 0, 0.25],
      [1, 0, 0.25],
    ],
  );
  assert.deepEqual(crates[0].color, [1, 0, 0]);
  const pieces = flattenPieces("crate", w.objects.crate, new Map());
  assert.deepEqual(
    pieces.map((p) => p.name),
    ["n1", "n2"],
  );
  assert.throws(() =>
    arrayObject({ objects: { a: { box: [1, 1, 1], position: [0, 0, 0] } }, robots: {} }, "a", 1, [1, 0]),
  );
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
    const snap = buildEditorSnapshot(
      w,
      path.join(tmp, "g"),
      { running: false, paused: false, backend: "mock", hotEditPose: false, hotEditTopology: "rebuild_on_pause" },
      { canUndo: false, canRedo: false },
    );
    assert.equal(snap.objects.desk.position[2], 0.4); // a box on the floor: half its height
    assert.equal(snap.objects.lamp.position[2], 0.8); // on the desk's top
    assert.ok(snap.layoutPieces.some((p) => p.layout === "hall" && p.name.startsWith("wall")));
    // the editor moves the lamp: [x, y] and on: stay; the desk, unchanged, keeps its comment
    const scene = { objects: JSON.parse(JSON.stringify(w.objects)), robots: {} };
    scene.objects.lamp.position = [0.3, 0.1, 0.8];
    applySceneStateToWorldFile(file, scene);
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
