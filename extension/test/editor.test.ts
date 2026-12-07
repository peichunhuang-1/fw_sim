// Unit tests for World Editor model (Undo/Redo, BBox estimation, lossless YAML sync, snapshot) and webview HTML.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { importSingleAsset } from "../src/assets/installer";
import {
  applySceneStateToWorldFile,
  buildEditorSnapshot,
  createPaletteObject,
  EditorHistory,
  estimateObjectBBox,
  nextUniqueName,
  snapValue,
} from "../src/editor/editor_model";
import { worldEditorPage } from "../src/editor/editor_page";
import { DEFAULT_CAPABILITIES, Vec3, WorldObject } from "../src/shared/types";
import { defaultWorldText, loadWorld } from "../src/world_file";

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

  const u2 = hist.undo(u1!);
  assert.deepEqual(u2?.objects.a.position, [1, 0, 0.5]);
  assert.equal(hist.canUndo, false); // s0 was evicted by capacity=2

  const r1 = hist.redo(u2!);
  assert.deepEqual(r1?.objects.a.position, [2, 0, 0.5]);

  // New mutation clears redo branch
  hist.record(r1!);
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
