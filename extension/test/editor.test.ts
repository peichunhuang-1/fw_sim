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
  estimateObjectBBox,
  flattenPieces,
  nextUniqueName,
  snapToWall,
  wallSegments,
} from "../src/editor/editor_geometry";
import { EditorHistory, type EditorSceneState } from "../src/editor/editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot } from "../src/editor/editor_model";
import { worldEditorPage } from "../src/editor/editor_page";
import { snapValue } from "../src/shared/format";
import { DEFAULT_CAPABILITIES, type Vec3, type WorldObject } from "../src/shared/types";
import { defaultWorldText, loadWorld } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";

test("EditorHistory supports undo, redo, branch reset, and bounded capacity", () => {
  const hist = new EditorHistory(2);
  const s0 = { objects: {}, robots: {} };
  const s1 = { objects: { a: createPaletteObject("box", 1, 0) }, robots: {} };
  const s2 = { objects: { a: createPaletteObject("box", 2, 0) }, robots: {} };
  const s3 = { objects: { a: createPaletteObject("box", 3, 0) }, robots: {} };

  assert.equal(hist.canUndo, false);
  assert.equal(hist.canRedo, false);

  hist.record(s0);
  hist.record(s1);
  hist.record(s2); // bounded to 2 -> drops s0
  assert.equal(hist.canUndo, true);

  const u1 = hist.undo(s3);
  assert.deepEqual(u1?.objects.a.position, [2, 0, 0.5]);
  assert.equal(hist.canRedo, true);

  const u2 = hist.undo(u1);
  assert.deepEqual(u2?.objects.a.position, [1, 0, 0.5]);
  assert.equal(hist.canUndo, false); // s0 was evicted by capacity=2

  const r1 = hist.redo(u2);
  assert.deepEqual(r1?.objects.a.position, [2, 0, 0.5]);

  // New mutation clears redo branch
  hist.record(r1);
  assert.equal(hist.canRedo, false);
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
    assert.match(text, /lamp: \{[^}]*position: \[ 0\.3, 0\.1 \][^}]*on: desk/);
    assert.doesNotMatch(text, /autoZ/);
    // a new asset dropped from the palette gets [x, y]
    assert.deepEqual(createPaletteObject("asset", 1, 2, "lib/rug").autoZ, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
