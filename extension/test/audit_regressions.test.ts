// Reproducing regression tests for verified bugs, races, leaks, check bypasses, and shortcuts in extension/src/.
// Written Red-first before production fixes so every fix is verified objectively.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { checkoutAsset } from "../src/asset_repos";
import { importSingleAsset } from "../src/assets/installer";
import { saveAsset } from "../src/assets/save_asset";
import { assetInfos, listLibraries } from "../src/assets/store";
import { runAuthoring } from "../src/authoring/cli_bridge";
import { arrayObject } from "../src/editor/editor_geometry";
import { buildEditorSnapshot } from "../src/editor/editor_model";
import { SceneTree } from "../src/editor/scene_tree";
import { WorldEditor } from "../src/editor/world_editor";
import { checkRobot } from "../src/robot_yaml";
import { Robots } from "../src/robots";
import { DEFAULTS, configProblems } from "../src/settings";
import { assemble, gapsOf } from "../src/shared/assembly";
import { mapContainerAssetPath } from "../src/shared/paths";
import { samePose, yawIn } from "../src/shared/pose";
import { errorMessage } from "../src/shared/format";
import { execProcess } from "../src/shared/process";
import type { AlongSpec, WorldObject } from "../src/shared/types";
import { WorldView } from "../src/views/world_view";
import { viewAt, WorldClient } from "../src/world_client";
import { WorldController } from "../src/world_controller";
import { BACKEND_FORMATS, checkWorldFile } from "../src/world/check";
import { loadWorld } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";
import { lintWorld } from "../src/world/lint";
import { autoZ } from "../src/world/tree";
import { panels, settings } from "./vscode_stub";

const mkTmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("WorldClient.close() rejects pending requests immediately and clears long timers", async () => {
  const srv = net.createServer(() => {
    // intentionally never reply
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  const client = new WorldClient("127.0.0.1", port);
  try {
    await client.connectWithin(2000);
    const pending = client.request("status", {}, 2_000);
    client.close();
    const settled = await Promise.race([
      pending.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise<string>((r) => setTimeout(() => r("hung"), 300)),
    ]);
    assert.equal(settled, "rejected", "close() must reject pending requests and clear their timers immediately");
  } finally {
    client.close();
    srv.close();
  }
});

test("execProcess does not treat stripAnsi=true as skipBlank=true", async () => {
  const lines: string[] = [];
  await execProcess(process.execPath, ["-e", 'process.stdout.write("a\\n\\nb\\n")'], {
    stripAnsi: true,
    onLine: (line) => lines.push(line),
  });
  assert.deepEqual(lines, ["a", "", "b"], "blank lines must not be silently dropped when stripAnsi is enabled");
});

test("samePose treats q and -q as the same orientation, and yawIn stays finite at 90-degree tilt", () => {
  assert.equal(
    samePose({ p: [1, 2, 3], q: [0, 0, 1, 0] }, { p: [1, 2, 3], q: [0, 0, -1, 0] }),
    true,
    "quaternion double-cover q and -q represent the same rotation",
  );
  // Parent frame pitched 90° around Y so its local Z axis lies horizontal (up[2] === 0)
  const q90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number, number];
  const angle = yawIn({ p: [0, 0, 0], q: q90 }, 0);
  assert.ok(Number.isFinite(angle) && Math.abs(angle) <= 180, `yawIn at 90° tilt gave ${angle}`);
  // Rotating world yaw by 90° should not produce arbitrary garbage from 1e9 Z division
  const angle90 = yawIn({ p: [0, 0, 0], q: q90 }, 90);
  assert.ok(Math.abs(angle - angle90) > 1, `yawIn degenerated at 90° tilt: ${angle} vs ${angle90}`);
});

test("gapsOf preserves room/group gaps even when another box in the same assembly has openings", () => {
  const mixed: WorldObject = {
    position: [0, 0, 0],
    group: {
      wallWithWindow: {
        box: [4, 0.2, 2.5],
        position: [0, 2, 1.25],
        openings: { win: { at: [0, 0], size: [1, 1] } },
      },
      roomLike: {
        position: [0, -2, 0],
        group: {
          south: { box: [4, 0.2, 2.5], position: [0, 0, 1.25] },
        },
        gaps: {
          door_s_1: { size: [0.9, 0.2, 2.1], position: [0, 0, 1.05] },
        },
      },
    },
  };
  const built = assemble("m", mixed, () => [0, 0, 0]);
  const gapNames = gapsOf(built).map((g) => g.name);
  assert.ok(
    gapNames.some((n) => n.endsWith("/door_s_1")),
    `room/group gap was dropped by spec.box shortcut: got ${JSON.stringify(gapNames)}`,
  );
  assert.ok(
    gapNames.some((n) => n.endsWith("/win")),
    `box opening should also be kept: got ${JSON.stringify(gapNames)}`,
  );
});

test("saveAsset preserves surface_height and layer when inheriting placement: ground", () => {
  const tmp = mkTmp("fw-save-ground-");
  try {
    const globalRoot = path.join(tmp, "libs");
    const libDir = path.join(globalRoot, "kit");
    const assetDir = path.join(libDir, "assets", "road_tile");
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, "library.yaml"), "name: kit\n");
    fs.writeFileSync(path.join(assetDir, "model.glb"), "x");
    fs.writeFileSync(
      path.join(assetDir, "asset.yaml"),
      [
        "fw_asset: 2",
        "name: Road Tile",
        "model: model.glb",
        "bbox: [2, 2, 0.2]",
        "placement: ground",
        "surface_height: 0.05",
        "layer: 2",
        "collision: none",
      ].join("\n") + "\n",
    );
    const worldFile = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      worldFile,
      [
        "fw_world: 1",
        "name: w",
        "objects:",
        "  tile: { asset: kit/road_tile, position: [0, 0] }",
        "  lamp: { cylinder: [0.05, 2], position: [0.8, 0.8, 1], parent: tile }",
      ].join("\n") + "\n",
    );
    const world = loadWorld(worldFile);
    const outLib = path.join(globalRoot, "out");
    fs.mkdirSync(outLib, { recursive: true });
    fs.writeFileSync(path.join(outLib, "library.yaml"), "name: out\n");
    saveAsset(
      world,
      [{ kind: "object", name: "tile" }],
      { library: outLib, id: "lit_road", about: { name: "Lit Road" } },
      globalRoot,
    );
    const infos = assetInfos(tmp, globalRoot);
    const info = infos.get("out/lit_road");
    assert.ok(info, "saved asset must be indexed");
    // Placing the saved asset at autoZ must NOT sink it below -0.25 m (which happens if placement=ground lost surface_height)
    const z = autoZ(info);
    assert.ok(
      z >= -0.25,
      `saved ground assembly sank to z=${z} (placement=${info.placement}, surfaceHeight=${info.surfaceHeight})`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("assets/store surfaces corrupt asset.yaml, invalid collision, non-positive bbox, and missing backend models as flaws", () => {
  const tmp = mkTmp("fw-store-flaws-");
  try {
    const globalRoot = path.join(tmp, "libs");
    const lib = path.join(globalRoot, "my_lib");
    const mkAsset = (id: string, yamlText: string, files: string[] = ["model.glb"]) => {
      const dir = path.join(lib, "assets", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "asset.yaml"), yamlText);
      for (const f of files) fs.writeFileSync(path.join(dir, f), "dummy");
    };
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, "library.yaml"), "name: my_lib\n");
    mkAsset("bad_yaml", "name: [unterminated\n");
    mkAsset("bad_collision", "fw_asset: 2\nname: Bad\nmodel: model.glb\nbbox: [1, 1, 1]\ncollision: bogus_mode\n");
    mkAsset("zero_bbox", "fw_asset: 2\nname: Zero\nmodel: model.glb\nbbox: [1, 0, 1]\n");
    mkAsset(
      "missing_isaac",
      "fw_asset: 2\nname: Missing\nmodel:\n  default: model.glb\n  isaac: does_not_exist.usdc\nbbox: [1, 1, 1]\n",
    );

    const libs = listLibraries(tmp, globalRoot);
    const byId = new Map(libs.flatMap((l) => l.assets).map((a) => [a.manifest.id, a]));
    assert.ok(byId.get("bad_yaml")?.manifest.flaw, "corrupt asset.yaml must record a flaw instead of silent fallback");
    assert.ok(byId.get("bad_collision")?.manifest.flaw, "invalid collision mode must record a flaw");
    assert.ok(byId.get("zero_bbox")?.manifest.flaw, "non-positive bbox must record a flaw");
    assert.ok(byId.get("missing_isaac")?.manifest.flaw, "missing backend model file must record a flaw");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkWorldFile and buildEditorSnapshot flag backend-incompatible file: models (USD on MuJoCo, MJCF on Isaac)", () => {
  const tmp = mkTmp("fw-backend-fmt-");
  try {
    fs.writeFileSync(path.join(tmp, "prop.usdc"), "dummy");
    fs.writeFileSync(path.join(tmp, "thing.mjcf"), "<mujoco/>");
    const worldFile = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      worldFile,
      [
        "fw_world: 1",
        "name: fmt",
        "objects:",
        "  a: { file: ./prop.usdc, position: [0, 0, 0.5] }",
        "  b: { file: ./thing.mjcf, position: [3, 0, 0.5] }",
      ].join("\n") + "\n",
    );

    const mjCheck = checkWorldFile(worldFile, { assetsRoot: tmp, backend: "mujoco" });
    assert.ok(
      mjCheck.errors.some((e) => e.objects.includes("a") && e.code === "backend_model"),
      `MuJoCo check must flag file: ./prop.usdc, got ${JSON.stringify(mjCheck.errors)}`,
    );
    const isaacCheck = checkWorldFile(worldFile, { assetsRoot: tmp, backend: "isaac" });
    assert.ok(
      isaacCheck.errors.some((e) => e.objects.includes("b") && e.code === "backend_model"),
      `Isaac check must flag file: ./thing.mjcf, got ${JSON.stringify(isaacCheck.errors)}`,
    );

    const world = loadWorld(worldFile);
    const snap = buildEditorSnapshot(world, tmp, {
      files: { model: {}, picture: {} },
      runtime: {
        running: false,
        paused: false,
        backend: "mujoco",
        hotEditPose: false,
        hotEditTopology: "rebuild_on_pause",
      },
      canUndo: false,
      canRedo: false,
      options: { viewOnly: false, childrenFollow: true },
    });
    assert.ok(
      (snap.problems["object:a"] ?? []).some((p) => p.code === "backend_model"),
      `buildEditorSnapshot must pass backend to checkWorldFile, got ${JSON.stringify(snap.problems)}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lintWorld catches overlapping static primitives, sunk non-ground short objects, and unsupported floating objects", () => {
  const tmp = mkTmp("fw-lint-gaps-");
  try {
    const worldFile = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      worldFile,
      [
        "fw_world: 1",
        "name: lint_gaps",
        "objects:",
        "  table: { box: [2, 2, 1], position: [0, 0, 0.5] }",
        "  pillar: { box: [0.5, 0.5, 0.5], position: [0, 0, 0.5] }", // completely inside static table!
        "  sunk_decor: { asset: lib/decor, position: [5, 0, -0.15] }", // bottom -0.15, top +0.05, placement=floor, collision=none
        "  arch_ghost: { box: [2, 2, 3], position: [10, 0, 1.5], collision: none }",
        "  floating_cup: { asset: lib/cup, position: [10, 0, 1.4] }", // floating at z=1.4 inside non-colliding AABB!
      ].join("\n") + "\n",
    );
    const assets = new Map([
      [
        "lib/decor",
        { bbox: [0.5, 0.5, 0.2] as [number, number, number], placement: "floor" as const, collision: "none" as const },
      ],
      [
        "lib/cup",
        { bbox: [0.2, 0.2, 0.2] as [number, number, number], placement: "on_top" as const, collision: "box" as const },
      ],
    ]);
    const world = expandWorld(loadWorld(worldFile), assets);
    const issues = lintWorld(world, assets);
    const has = (obj: string, ...codes: string[]) =>
      issues.some((i) => i.objects.includes(obj) && codes.includes(i.code));
    assert.ok(
      has("pillar", "inside", "overlap") || has("table", "inside", "overlap"),
      `overlapping static primitives must not be globally exempted: ${JSON.stringify(issues)}`,
    );
    assert.ok(
      has("sunk_decor", "sunk"),
      `sunk non-ground object under 50 cm must not be exempted by flatGround hack: ${JSON.stringify(issues)}`,
    );
    assert.ok(
      has("floating_cup", "floating"),
      `object floating inside a non-colliding box's AABB must be flagged floating: ${JSON.stringify(issues)}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("configProblems validates controlPort and rmw", () => {
  assert.ok(configProblems({ ...DEFAULTS, controlPort: 80 }).length > 0, "controlPort < 1024 must be rejected");
  assert.ok(configProblems({ ...DEFAULTS, controlPort: 70000 }).length > 0, "controlPort > 65535 must be rejected");
  assert.ok(configProblems({ ...DEFAULTS, rmw: "rmw_invalid" }).length > 0, "unknown rmw value must be rejected");
});

test("arrayObject uses exact count-1 span and rejects step smaller than 0.01 m", () => {
  const mkTree = () =>
    new SceneTree(
      { objects: { a: { box: [0.2, 0.2, 0.2], position: [0, 0, 0.1] } }, layout: {}, robots: {}, views: {} },
      new Map(),
    );
  const t1 = mkTree();
  arrayObject(t1, "a", 3, [1, 0]);
  const along = (t1.scene.layout.a as { along: AlongSpec }).along;
  assert.deepEqual(along.path, [
    [0, 0],
    [2, 0],
  ]);
  const t2 = mkTree();
  assert.throws(() => arrayObject(t2, "a", 3, [0.001, 0]), /0\.01|step|every/i);
});

test("SceneTree.duplicate rewrites internal on: references when duplicating table + cup together", () => {
  const tree = new SceneTree(
    {
      objects: {
        table: { box: [1, 1, 0.8], position: [0, 0, 0.4] },
        cup: { box: [0.1, 0.1, 0.1], position: [0, 0, 0], on: "table" },
      },
      layout: {},
      robots: {},
      views: {},
    },
    new Map(),
  );
  tree.duplicate([
    { kind: "object", name: "table" },
    { kind: "object", name: "cup" },
  ]);
  assert.equal(tree.scene.objects.cup_1?.on, "table_1", "duplicated cup must sit on table_1, not original table");
});

test("WorldEditor serializes concurrent async edit messages without clobbering world.yaml", async () => {
  const tmp = mkTmp("fw-editor-race-");
  try {
    const worldFile = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      worldFile,
      [
        "fw_world: 1",
        "name: race",
        "objects:",
        "  a: { box: [1, 1, 1], position: [0, 0, 0.5] }",
        "  b: { box: [1, 1, 1], position: [3, 0, 0.5] }",
      ].join("\n") + "\n",
    );
    let pauseCalls = 0;
    const outErrors: string[] = [];
    const ctl = {
      state: {
        worldFile,
        phase: "running",
        status: { paused: false, objects: {}, instances: [], views: {} },
        config: { ...DEFAULTS, assetsRoot: path.join(tmp, "no-libs") },
        capabilities: { hot_edit_pose: true, hot_edit_topology: "in_place" },
      },
      capabilities: { hot_edit_pose: true, hot_edit_topology: "in_place" },
      running: true,
      worldFile: () => worldFile,
      locate: () => worldFile,
      log: () => undefined,
      expand: (w: ReturnType<typeof loadWorld>) => expandWorld(w, new Map()),
      noteApplied: () => undefined,
      on: () => ctl,
      off: () => ctl,
      request: async (cmd: string) => {
        if (cmd === "pause") {
          pauseCalls++;
          // Simulate slow async pause so two rapid webview edits overlap if unserialized
          await new Promise((r) => setTimeout(r, pauseCalls === 1 ? 60 : 5));
          ctl.state.status.paused = true;
        }
        return { ok: true };
      },
      // as WorldController's: one after another, and not again from within one (that would never end)
      turn: Promise.resolve() as Promise<unknown>,
      inTurn<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.turn.catch(() => undefined).then(fn);
        this.turn = next;
        return next;
      },
      compile: () => ({ ir: { objects: {}, robots: {}, views: {} } }),
    };
    const robots = new Robots(ctl as never);
    robots.apply = async () => [];
    const editor = new WorldEditor(ctl as never, robots, {
      appendLine: (line: string) => {
        if (/TypeError|Error/.test(line)) outErrors.push(line);
      },
    } as never);
    editor.open();
    const panel = panels[panels.length - 1];
    // Fire two independent edits back-to-back without awaiting the first
    void panel.say({ type: "move", places: [{ kind: "object", name: "a", position: [1, 0, 0.5] }], alone: false });
    void panel.say({ type: "move", places: [{ kind: "object", name: "b", position: [4, 0, 0.5] }], alone: false });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(outErrors, [], `WorldEditor logged unexpected errors: ${outErrors.join("; ")}`);
    assert.equal(pauseCalls, 1, "serialized edits should pause once, not race two overlapping pause requests");
    const after = loadWorld(worldFile);
    assert.deepEqual(after.objects.a.position, [1, 0, 0.5], "first concurrent edit must not be clobbered");
    assert.deepEqual(after.objects.b.position, [4, 0, 0.5], "second concurrent edit must not be lost");
    panel.dispose();
    editor.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WorldController.refresh() deduplicates overlapping calls and does not run concurrent inspects", async () => {
  const tmp = mkTmp("fw-ctl-refresh-");
  const prevBackend = settings.backend;
  settings.backend = "mock";
  try {
    fs.writeFileSync(path.join(tmp, "world.yaml"), "fw_world: 1\nname: r\n");
    let inspects = 0;
    let atOnce = 0;
    let mostAtOnce = 0;
    const runtime = {
      kind: "mock",
      label: "mock",
      usesDocker: false,
      inspect: async () => {
        inspects++;
        mostAtOnce = Math.max(mostAtOnce, ++atOnce);
        await new Promise((r) => setTimeout(r, 40));
        atOnce--;
        return { available: true, needsPrepare: false, running: false, containerState: "none" };
      },
      endpoint: () => ({ host: "127.0.0.1", port: 28999 }),
      followLogs: () => undefined,
      isRunning: async () => false,
      mapRobotYaml: (_n: string, f: string) => f,
      mapSceneFile: (f: string) => f,
    };
    const ctl = new WorldController(tmp, { appendLine: () => undefined } as never, () => [tmp], runtime as never);
    try {
      await Promise.all([ctl.refresh(), ctl.refresh(), ctl.refresh()]);
      assert.equal(mostAtOnce, 1, "two inspects ran at once");
      // the first, and one more for the two that came while it ran: what they asked for is seen after them
      assert.equal(inspects, 2);
    } finally {
      ctl.dispose();
    }
  } finally {
    if (prevBackend === undefined) delete settings.backend;
    else settings.backend = prevBackend;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ReactiveTreeProvider.dispose() and WorldController.dispose() remove EventEmitter listeners", () => {
  const tmp = mkTmp("fw-leak-listeners-");
  try {
    const ctl = new WorldController(tmp, { appendLine: () => undefined } as never, () => []);
    const view = new WorldView(ctl);
    assert.ok(ctl.listenerCount("change") >= 1);
    view.dispose();
    assert.equal(ctl.listenerCount("change"), 0, "disposing WorldView must detach its ctl 'change' listener");
    ctl.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("security & path checks: git option injection, mapContainerAssetPath escape, and '..file' in robot.yaml", async () => {
  const tmp = mkTmp("fw-git-opt-");
  try {
    execFileSync("git", ["init", "-q", tmp]);
    await assert.rejects(
      () => checkoutAsset(tmp, "--help", false),
      /invalid|ref|dash|option|must not start/i,
      "checkoutAsset must reject refs starting with '-' before invoking git",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.throws(
    () => mapContainerAssetPath("/etc/passwd", "global", "/tmp/world", "/tmp/global"),
    /outside|escape|root|\.\./i,
    "mapContainerAssetPath must reject paths outside global asset root",
  );
  // A filename legitimately starting with ".." inside the robot folder must NOT be falsely rejected as path traversal
  const doc = {
    fw_robot: 1,
    name: "rover",
    model: "..rover.urdf",
    sensors: {},
    actuators: {},
  };
  assert.doesNotThrow(() => checkRobot(doc), "filename starting with '..' inside folder is not parent traversal");
});

test("runAuthoring returns structured JSON instead of throwing when exit code is in okCodes", async () => {
  const tmp = mkTmp("fw-okcodes-");
  try {
    const fakePy = path.join(tmp, "py.sh");
    fs.writeFileSync(
      fakePy,
      '#!/bin/sh\necho \'{"ok": false, "loaded": false, "error": "world failed to load"}\'\nexit 1\n',
      { mode: 0o755 },
    );
    const res = await runAuthoring<{ ok: boolean; loaded: boolean; error: string }>(fakePy, tmp, ["world", "test"], {
      okCodes: [1],
    });
    assert.deepEqual(res, { ok: false, loaded: false, error: "world failed to load" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("importSingleAsset copies mtllib and referenced textures for .obj models", () => {
  const tmp = mkTmp("fw-obj-mtl-");
  try {
    const srcDir = path.join(tmp, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "mesh.obj"), "mtllib custom_mat.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    fs.writeFileSync(path.join(srcDir, "custom_mat.mtl"), "newmtl m\nmap_Kd albedo.png\n");
    fs.writeFileSync(path.join(srcDir, "albedo.png"), "PNG");
    const globalRoot = path.join(tmp, "libs");
    const res = importSingleAsset(path.join(srcDir, "mesh.obj"), {
      scope: "global",
      worldFolder: tmp,
      globalRoot,
      libraryName: "lib",
      assetId: "mesh",
    });
    assert.ok(fs.existsSync(path.join(res.assetDir, "custom_mat.mtl")), "referenced mtllib must be copied");
    assert.ok(fs.existsSync(path.join(res.assetDir, "albedo.png")), "texture referenced by .mtl must be copied");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an edit is refused when it breaks a layout, and a layout broken before keeps no other edit from being made", () => {
  const room = (width: number) => ({
    room: { size: [4, 3], height: 2.5, wall: 0.1, at: [0, 0], yaw: 0, doors: [{ wall: "s", at: 0, width, height: 2 }] },
  });
  const tree = new SceneTree(
    {
      objects: { a: { box: [0.2, 0.2, 0.2], position: [9, 0, 0.1] } },
      layout: {
        good: room(1),
        broken: { room: { ...room(1).room, at: [10, 10], doors: [{ ...room(1).room.doors[0], width: 9 }] } },
      },
      robots: {},
      views: {},
    } as never,
    new Map(),
  );
  tree.move([{ kind: "object", name: "a", position: [8, 0, 0.1] }], false);
  assert.deepEqual(tree.scene.objects.a.position?.slice(0, 2), [8, 0]);
  assert.throws(
    () =>
      tree.change([{ kind: "layout", name: "good" }], "none", () => {
        tree.set({ kind: "layout", name: "good" }, room(9) as never);
      }),
    /does not fit/,
  );
  assert.deepEqual(tree.scene.layout.good, room(1), "a refused edit leaves the scene as it was");
  // a copy is an edit too: of the broken one it would be one more that does not work out
  assert.throws(() => tree.duplicate([{ kind: "layout", name: "broken" }]), /does not fit/);
  assert.deepEqual(Object.keys(tree.scene.layout), ["good", "broken"]);
  assert.equal(tree.duplicate([{ kind: "layout", name: "good" }]).length, 1);
});

test("a view is played at the host the world was reached at, whatever address the world names", () => {
  assert.equal(viewAt("rtsp://127.0.0.1:8554/fw_sim", "10.0.0.5"), "rtsp://10.0.0.5:8554/fw_sim");
  assert.equal(viewAt("http://127.0.0.1:47830/stream", "::1"), "http://[::1]:47830/stream");
  assert.equal(viewAt("http://127.0.0.1:47830/stream?w=1", "robot.local"), "http://robot.local:47830/stream?w=1");
  assert.equal(viewAt("http://127.0.0.1:47830/stream", undefined), "http://127.0.0.1:47830/stream");
});

test("WorldController.start(): a Start while one is under way is that one, and a failed stop does not fail it", async () => {
  const tmp = mkTmp("fw-ctl-start-");
  const prevBackend = settings.backend;
  settings.backend = "mock";
  try {
    fs.writeFileSync(path.join(tmp, "world.yaml"), "fw_world: 1\nname: r\n");
    let checks = 0;
    const runtime = {
      kind: "mock",
      label: "mock",
      usesDocker: false,
      // as long as a dialog the first Start shows: then it stops there
      checkPrerequisites: async () => {
        checks++;
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("no prerequisites");
      },
      stop: async () => {
        throw new Error("could not stop");
      },
      inspect: async () => ({ available: true, needsPrepare: false, running: false, containerState: "none" }),
      endpoint: () => ({ host: "127.0.0.1", port: 28999 }),
      followLogs: () => undefined,
      isRunning: async () => false,
      mapRobotYaml: (_n: string, f: string) => f,
      mapSceneFile: (f: string) => f,
    };
    const ctl = new WorldController(tmp, { appendLine: () => undefined } as never, () => [tmp], runtime as never);
    try {
      const both = await Promise.allSettled([ctl.start(), ctl.start()]);
      assert.equal(checks, 1, "the world was started twice");
      assert.deepEqual(
        both.map((r) => r.status === "rejected" && errorMessage(r.reason)),
        ["no prerequisites", "no prerequisites"],
      );
      const stopping = ctl.stop();
      const after = ctl.start();
      await assert.rejects(stopping, /could not stop/);
      await assert.rejects(after, /no prerequisites/); // its own Start's, not the stop's
      assert.equal(checks, 2);
    } finally {
      ctl.dispose();
    }
  } finally {
    if (prevBackend === undefined) delete settings.backend;
    else settings.backend = prevBackend;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("what a file: can be on each backend is what that backend's CAPABILITIES say it loads", (t) => {
  const python = [process.env.FW_SIM_TEST_PYTHON, "python3", "python"].find(
    (p) => p && spawnSync(p, ["--version"]).status === 0,
  );
  if (!python) {
    if (process.env.CI) assert.fail("no python available in CI");
    return t.skip("no python");
  }
  // read from the source: the backends need their simulators to be imported
  const script = `
import ast, json, pathlib, sys
out = {}
for f in pathlib.Path(sys.argv[1]).glob("*/*.py"):
    for node in ast.walk(ast.parse(f.read_text())):
        if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "BackendCapabilities":
            kw = {k.arg: ast.literal_eval(k.value) for k in node.keywords if k.arg in ("model_formats", "mesh_formats")}
            out[f.parent.name] = sorted(set(kw.get("model_formats", ())) | set(kw.get("mesh_formats", ())))
print(json.dumps(out))`;
  const backends = path.join(__dirname, "..", "..", "..", "world", "fw_world", "backends");
  const r = spawnSync(python, ["-c", script, backends], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const python_ = JSON.parse(r.stdout) as Record<string, string[]>;
  for (const [backend, { suffixes }] of Object.entries(BACKEND_FORMATS)) {
    assert.deepEqual([...suffixes].sort(), python_[backend], backend);
  }
});

test("a robot that starts in an object of the same name: the World Editor shows each its own problem", () => {
  const tmp = mkTmp("fw-kinds-");
  try {
    const worldFile = path.join(tmp, "world.yaml");
    fs.writeFileSync(
      worldFile,
      [
        "fw_world: 1",
        "name: kinds",
        "objects:",
        "  twin: { box: [2, 2, 1], position: [0, 0, 0.5] }",
        "robots:",
        "  twin: { robot: rover, position: [0, 0, 0] }",
      ].join("\n") + "\n",
    );
    const snap = buildEditorSnapshot(loadWorld(worldFile), tmp, {
      files: { model: {}, picture: {} },
      runtime: {
        running: false,
        paused: false,
        backend: "mock",
        hotEditPose: false,
        hotEditTopology: "rebuild_on_pause",
      },
      canUndo: false,
      canRedo: false,
      options: { viewOnly: false, childrenFollow: true },
    });
    const codes = (key: string) => (snap.problems[key] ?? []).map((p) => p.code);
    assert.ok(codes("robot:twin").includes("spawn_blocked"), JSON.stringify(snap.problems));
    assert.ok(codes("object:twin").includes("spawn_blocked"), JSON.stringify(snap.problems));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
