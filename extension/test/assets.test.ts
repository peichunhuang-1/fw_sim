// Unit tests for World v2 schema, dual-scope Asset Library store/installer, and runtime asset path mapping.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  copyToProject,
  importSingleAsset,
  installDeclared,
  installFromArchive,
  installFromGit,
  linkLocalLibrary,
  promoteToGlobal,
  uninstallLibrary,
} from "../src/assets/installer";
import { assetInfos, collectAssetRefs, findMissingLibraries, listLibraries, resolveAsset } from "../src/assets/store";
import { DockerIsaacRuntime } from "../src/runtime/docker_runtime";
import { LocalProcessRuntime } from "../src/runtime/local_runtime";
import { type World } from "../src/shared/types";
import { defaultWorldText, loadWorld, setEntry } from "../src/world/io";
import { checkWorld } from "../src/world/schema";
import { wire } from "../src/world/wire";
import { type SyncableWorld, syncWorldToRunning } from "../src/world/world_sync";

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("checkWorld accepts fw_world: 2 with primitives, assets, files, groups, and libraries", () => {
  const w = checkWorld(
    {
      fw_world: 2,
      name: "warehouse",
      physics_dt: 0.002,
      ground: true,
      light: 1200,
      libraries: {
        industrial: { source: "https://example.com/industrial.git", ref: "v1.0", scope: "project" },
      },
      objects: {
        pillar: { cylinder: { radius: 0.25, height: 3.0 }, position: [2, 1, 1.5], color: [0.5, 0.5, 0.5] },
        ball: { sphere: 0.3, position: [0, 2, 0.3], static: false, mass: 2.5 },
        ramp: { plane: [4, 2], position: [5, 0, 0.1], rotation: [0, -10, 0] },
        shelf: { asset: "industrial/rack_a", position: [3, -2, 0], yaw: 90, collision: "coacd" },
        custom: { file: "./meshes/crate.obj", position: [-2, 1, 0], scale: [1.5, 1.5, 1.5] },
        desk: {
          position: [1, 1, 0],
          yaw: 45,
          group: {
            top: { box: [1.2, 0.6, 0.05], position: [0, 0, 0.75] },
            leg: { cylinder: [0.03, 0.75], position: [0.5, 0.2, 0.375] },
          },
        },
      },
    },
    "/tmp/warehouse/world.yaml",
  );
  assert.equal(w.version, 2);
  assert.deepEqual(w.objects.pillar.cylinder, { radius: 0.25, height: 3.0 });
  assert.deepEqual(w.objects.ball.sphere, { radius: 0.3 });
  assert.equal(w.objects.ball.static, false);
  assert.equal(w.objects.ball.mass, 2.5);
  assert.equal(w.objects.shelf.asset, "industrial/rack_a");
  assert.deepEqual(w.objects.desk.group?.leg.cylinder, { radius: 0.03, height: 0.75 });
  assert.deepEqual(w.libraries.industrial, {
    source: "https://example.com/industrial.git",
    ref: "v1.0",
    scope: "project",
  });
  assert.deepEqual(collectAssetRefs(w.objects), ["industrial/rack_a"]);
});

test("checkWorld reads joints, and says what is no joint", () => {
  const door = (joint: unknown, rest = {}) =>
    checkWorld({ fw_world: 2, objects: { door: { box: [1, 0.04, 2], joint, ...rest } } }, "world.yaml").objects.door;
  const hinge = { type: "hinge", at: [-0.5, 0, 0], range: [0, 110], start: 20, damping: 2 };
  assert.deepEqual(door(hinge).joint, hinge);
  const closer = { ...hinge, friction: 0.5, stiffness: 20, rest: -10 };
  assert.deepEqual(door(closer).joint, closer);
  for (const [joint, why] of [
    ["hinge", /joint must be \{ type, /],
    [{ type: "ball" }, /type must be one of hinge, slide/],
    [{ type: "hinge", limits: [0, 1] }, /unknown key limits/],
    [{ type: "hinge", range: [0, 270] }, /within -180 and 180/],
    [{ type: "slide", range: [0, 0.4], start: 0.5 }, /within its range/],
    [{ type: "slide", friction: -1 }, /friction must be a number of at least 0/],
    [{ type: "slide", rest: 0.1 }, /it needs stiffness/],
  ] as const) {
    assert.throws(() => door(joint), why);
  }
  assert.throws(() => door(hinge, { static: false }), /static is not for/);
});

test("an asset on a joint moves, whatever its asset.yaml says of static", () => {
  const asset = () => ({ file: "/a/door.usd", static: true, mass: 12 });
  const world = (joint: object) =>
    checkWorld({ fw_world: 2, objects: { door: { asset: "lab/door", ...joint } } }, "world.yaml");
  assert.equal(wire(world({}), String, asset).objects.door.static, true);
  const sent = wire(world({ joint: { type: "hinge" } }), String, asset).objects.door;
  assert.deepEqual([sent.static, sent.mass], [undefined, 12]);
});

test("checkWorld rejects malformed v2 object shapes and multiple geometry keys", () => {
  assert.throws(
    () =>
      checkWorld({ fw_world: 2, objects: { bad: { box: [1, 1, 1], sphere: 0.5, position: [0, 0, 0] } } }, "world.yaml"),
    /exactly one of/,
  );
  assert.throws(
    () => checkWorld({ fw_world: 2, objects: { bad: { asset: "no_slash", position: [0, 0, 0] } } }, "world.yaml"),
    /<library>\/<asset_id>/,
  );
  assert.throws(
    () => checkWorld({ fw_world: 2, objects: { bad: { sphere: -1, position: [0, 0, 0] } } }, "world.yaml"),
    /sphere/,
  );
});

test("a model is imported with the files it names, or not at all when one is missing", () => {
  const root = mkTempDir("fw-sim-import-");
  try {
    const write = (name: string, text: string): string => {
      fs.mkdirSync(path.dirname(path.join(root, "from", name)), { recursive: true });
      fs.writeFileSync(path.join(root, "from", name), text);
      return path.join(root, "from", name);
    };
    const into = { scope: "global" as const, globalRoot: path.join(root, "libs"), libraryName: "props" };
    write("part.bin", "geometry");
    write("skins/dark red.png", "texture");
    const images = [{ uri: "skins/dark%20red.png" }, { uri: "data:image/png;base64,AAAA" }];
    const gltf = write("part.gltf", JSON.stringify({ buffers: [{ uri: "part.bin" }], images }));
    const { assetDir } = importSingleAsset(gltf, into);
    assert.equal(fs.readFileSync(path.join(assetDir, "part.bin"), "utf8"), "geometry");
    assert.equal(fs.readFileSync(path.join(assetDir, "skins", "dark red.png"), "utf8"), "texture");

    write("crate.mtl", "newmtl red");
    const crate = importSingleAsset(write("crate.obj", "mtllib crate.mtl"), into);
    assert.deepEqual(fs.readdirSync(crate.assetDir).sort(), ["asset.yaml", "crate.mtl", "model.obj"]);

    const bad = write("bad.gltf", JSON.stringify({ buffers: [{ uri: "gone.bin" }, { uri: "../../secret.bin" }] }));
    assert.throws(() => importSingleAsset(bad, into), /bad\.gltf needs gone\.bin, .*secret\.bin beside it/);
    assert.ok(!fs.existsSync(path.join(root, "libs", "props", "assets", "bad")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dual-scope Asset Library: project overrides global, importSingleAsset, copyToProject, promoteToGlobal", () => {
  const root = mkTempDir("fw-sim-assets-");
  try {
    const worldDir = path.join(root, "my_world");
    const globalRoot = path.join(root, "global_libs");
    fs.mkdirSync(worldDir, { recursive: true });

    const objGlobal = path.join(root, "crate_global.obj");
    const objProject = path.join(root, "crate_project.obj");
    fs.writeFileSync(objGlobal, "# global crate\nv 0 0 0\n");
    fs.writeFileSync(objProject, "# project crate\nv 1 1 1\n");

    const gRes = importSingleAsset(objGlobal, {
      scope: "global",
      globalRoot,
      libraryName: "props",
      assetId: "crate",
    });
    assert.equal(gRes.ref, "props/crate");

    // Initially resolves to global
    const r1 = resolveAsset("props/crate", worldDir, globalRoot);
    assert.equal(r1.scope, "global");
    assert.ok(fs.readFileSync(r1.modelPath, "utf8").includes("global crate"));

    // Import same ref into project scope -> overrides global!
    importSingleAsset(objProject, {
      scope: "project",
      worldFolder: worldDir,
      globalRoot,
      libraryName: "props",
      assetId: "crate",
    });
    const r2 = resolveAsset("props/crate", worldDir, globalRoot);
    assert.equal(r2.scope, "project");
    assert.ok(fs.readFileSync(r2.modelPath, "utf8").includes("project crate"));

    // Copy another global lib to project & promote a project lib to global
    importSingleAsset(objGlobal, { scope: "global", globalRoot, libraryName: "shared_pack", assetId: "barrel" });
    copyToProject("shared_pack", worldDir, globalRoot);
    assert.equal(resolveAsset("shared_pack/barrel", worldDir, globalRoot).scope, "project");

    importSingleAsset(objProject, {
      scope: "project",
      worldFolder: worldDir,
      globalRoot,
      libraryName: "local_pack",
      assetId: "cone",
    });
    promoteToGlobal("local_pack", worldDir, globalRoot);
    const libs = listLibraries(undefined, globalRoot);
    assert.ok(libs.some((l) => l.name === "local_pack" && l.scope === "global"));

    uninstallLibrary(path.join(worldDir, "libraries", "props"));
    assert.equal(resolveAsset("props/crate", worldDir, globalRoot).scope, "global");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an asset.yaml is read again when it has changed, and only then", () => {
  const root = mkTempDir("fw-sim-reread-");
  try {
    const asset = path.join(root, "lib", "assets", "crate");
    const manifest = path.join(asset, "asset.yaml");
    fs.mkdirSync(asset, { recursive: true });
    fs.writeFileSync(path.join(asset, "crate.obj"), "v 0 0 0\n");
    const mass = () => listLibraries(undefined, root)[0].assets[0].manifest.mass;
    assert.equal(mass(), undefined, "no asset.yaml yet");
    const now = Date.now() / 1000;
    for (const [text, secondsAgo, expected] of [
      ["mass: 1\n", 0, 1],
      ["mass: 2\n", 0, 2], // in the same tick of the clock, and as long as before
      ["mass: [\n", 40, undefined],
      ["mass: 3\n", 30, 3],
      ["mass: 4\n", 20, 4],
      ["mass: 5\n", 20, 4], // nothing tells that it changed: it was not read
    ] as const) {
      fs.writeFileSync(manifest, text);
      if (secondsAgo) fs.utimesSync(manifest, now, now - secondsAgo);
      assert.equal(mass(), expected, text);
      assert.equal(mass(), expected, `${text} again`);
    }
    fs.rmSync(manifest);
    assert.equal(mass(), undefined, "it is gone");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a library installed under another name than its library.yaml has answers to both", async () => {
  const root = mkTempDir("fw-sim-alias-");
  try {
    const [worldDir, globalRoot, src] = ["world", "global", "src"].map((d) => path.join(root, d));
    const model = (dir: string, asset: string) => {
      fs.mkdirSync(path.join(dir, "assets", asset), { recursive: true });
      fs.writeFileSync(path.join(dir, "assets", asset, "m.obj"), "v 0 0 0\n");
      fs.writeFileSync(path.join(dir, "assets", asset, "asset.yaml"), "bbox: [1, 2, 3]\n");
    };
    fs.mkdirSync(worldDir);
    model(src, "stove");
    fs.writeFileSync(path.join(src, "library.yaml"), "fw_asset_lib: 1\nname: kitchen_v2\n");
    const decl = { source: src, scope: "project" as const };
    await installDeclared("kitchen", decl, worldDir, globalRoot);

    const libs = listLibraries(worldDir, globalRoot);
    assert.deepEqual([libs[0].name, libs[0].alias, libs[0].assets[0].ref], ["kitchen", "kitchen_v2", "kitchen/stove"]);
    const world = (ref: string) =>
      ({ libraries: { kitchen: decl }, objects: { s: { asset: ref, position: [0, 0, 0] } } }) as unknown as World;
    for (const ref of ["kitchen/stove", "kitchen_v2/stove"]) {
      assert.deepEqual(findMissingLibraries(world(ref), worldDir, globalRoot), [], ref);
      assert.equal(resolveAsset(ref, worldDir, globalRoot).libraryDir, path.join(worldDir, "libraries", "kitchen"));
      assert.deepEqual(assetInfos(worldDir, globalRoot).get(ref)?.bbox, [1, 2, 3]);
    }

    model(path.join(worldDir, "libraries", "kitchen_v2"), "stove"); // a folder's own name comes first
    const dir = (ref: string) => path.basename(resolveAsset(ref, worldDir, globalRoot).libraryDir);
    assert.deepEqual([dir("kitchen/stove"), dir("kitchen_v2/stove")], ["kitchen", "kitchen_v2"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("linkLocalLibrary, installFromArchive, installFromGit, and findMissingLibraries", async () => {
  const root = mkTempDir("fw-sim-install-");
  try {
    const worldDir = path.join(root, "world");
    const globalRoot = path.join(root, "global");
    fs.mkdirSync(worldDir, { recursive: true });

    // 1. Local symlink library
    const srcLib = path.join(root, "dev_lib");
    fs.mkdirSync(path.join(srcLib, "assets", "pallet"), { recursive: true });
    fs.writeFileSync(path.join(srcLib, "library.yaml"), "fw_asset_lib: 1\nname: dev_lib\n");
    fs.writeFileSync(path.join(srcLib, "assets", "pallet", "pallet.obj"), "v 0 0 0\n");

    const linked = linkLocalLibrary(srcLib, { scope: "project", worldFolder: worldDir, globalRoot });
    assert.equal(linked.name, "dev_lib");
    assert.equal(resolveAsset("dev_lib/pallet", worldDir, globalRoot).scope, "project");

    // 2. Archive (.tar.gz) library
    const tarSrc = path.join(root, "pack_src", "pack_lib");
    fs.mkdirSync(path.join(tarSrc, "assets", "chair"), { recursive: true });
    fs.writeFileSync(path.join(tarSrc, "assets", "chair", "chair.stl"), "solid c\nendsolid c\n");
    const archive = path.join(root, "pack_lib.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", path.join(root, "pack_src"), "pack_lib"]);

    const extracted = await installFromArchive(archive, { scope: "global", globalRoot });
    assert.equal(extracted.name, "pack_lib");
    assert.equal(resolveAsset("pack_lib/chair", worldDir, globalRoot).scope, "global");

    // 3. Offline Git clone library
    const gitSrc = path.join(root, "git_lib_repo");
    fs.mkdirSync(path.join(gitSrc, "assets", "table"), { recursive: true });
    fs.writeFileSync(path.join(gitSrc, "library.yaml"), "fw_asset_lib: 1\nname: git_lib\n");
    fs.writeFileSync(path.join(gitSrc, "assets", "table", "table.obj"), "v 0 0 0\n");
    execFileSync("git", ["init"], { cwd: gitSrc });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitSrc });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitSrc });
    execFileSync("git", ["add", "."], { cwd: gitSrc });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitSrc });

    const cloned = await installFromGit(`file://${gitSrc}`, {
      scope: "project",
      worldFolder: worldDir,
      globalRoot,
      name: "git_lib",
    });
    assert.equal(cloned.name, "git_lib");
    assert.equal(resolveAsset("git_lib/table", worldDir, globalRoot).scope, "project");

    // 4. findMissingLibraries
    const worldFile = path.join(worldDir, "world.yaml");
    fs.writeFileSync(worldFile, defaultWorldText("demo"));
    setEntry(worldFile, "libraries", "missing_git", { source: "https://example.com/m.git", scope: "global" });
    setEntry(worldFile, "objects", "t1", { asset: "git_lib/table", position: [1, 0, 0] });
    setEntry(worldFile, "objects", "u1", { asset: "undeclared_lib/item", position: [2, 0, 0] });

    const loaded = loadWorld(worldFile);
    const missing = findMissingLibraries(loaded, worldDir, globalRoot);
    assert.deepEqual(
      missing.map((m) => m.name),
      ["missing_git", "undeclared_lib"],
    );
    assert.equal(missing[0].decl?.source, "https://example.com/m.git");
    assert.equal(missing[1].decl, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a declared library is installed as world.yaml says: a folder from the world's folder, a Git source never as options", async () => {
  const root = mkTempDir("fw-sim-declared-");
  try {
    const worldDir = path.join(root, "worlds", "lab");
    const globalRoot = path.join(root, "global");
    fs.mkdirSync(worldDir, { recursive: true });
    const beside = path.join(root, "worlds", "props");
    fs.mkdirSync(path.join(beside, "assets", "cone"), { recursive: true });
    fs.writeFileSync(path.join(beside, "assets", "cone", "cone.obj"), "v 0 0 0\n");

    const linked = await installDeclared("props", { source: "../props", scope: "project" }, worldDir, globalRoot);
    assert.equal(fs.realpathSync(linked.dir), fs.realpathSync(beside));
    assert.equal(resolveAsset("props/cone", worldDir, globalRoot).scope, "project");
    await assert.rejects(
      installDeclared("gone", { source: "../gone", scope: "project" }, worldDir, globalRoot),
      new RegExp(`not found: ${path.join(root, "worlds", "gone")}`),
    );

    // someone else's world.yaml cannot give git an option: --upload-pack would run a command
    const ran = path.join(root, "ran");
    const source = `--upload-pack=touch ${ran}; false.git`;
    await assert.rejects(installDeclared("evil", { source, scope: "project" }, worldDir, globalRoot), /git clone/);
    const ref = `--upload-pack=touch ${ran}; false`;
    const from = { source: `file://${beside}`, ref, scope: "project" as const };
    await assert.rejects(installDeclared("evil", from, worldDir, globalRoot), /git clone/);
    assert.ok(!fs.existsSync(ran));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runtime asset path mapping + wire() resolution for Docker and Local runtimes", () => {
  const dockerRt = new DockerIsaacRuntime();
  const localRt = new LocalProcessRuntime("mujoco", true);

  assert.equal(
    dockerRt.mapAssetPath("/w/libraries/lib1/assets/chair/model.glb", "project", "/w", "/global"),
    "/scene/libraries/lib1/assets/chair/model.glb",
  );
  assert.equal(
    dockerRt.mapAssetPath("/global/lib2/assets/box/model.obj", "global", "/w", "/global"),
    "/assets/global/lib2/assets/box/model.obj",
  );
  assert.equal(dockerRt.mapSceneFile("./meshes/wall.obj", "/w"), "/scene/meshes/wall.obj");
  assert.equal(localRt.mapSceneFile("./meshes/wall.obj", "/w"), path.resolve("/w/meshes/wall.obj"));

  const w = checkWorld(
    {
      fw_world: 2,
      objects: {
        chair: { asset: "office/chair", position: [1, 2, 0] },
        crate: { file: "./crate.obj", position: [3, 0, 0] },
      },
    },
    "/w/world.yaml",
  );
  const wired = wire(
    w,
    (r) => `/robots/${r}/robot.yaml`,
    () => ({ file: "/assets/global/office/assets/chair/model.glb", collision: "coacd", static: true }),
    (f) => dockerRt.mapSceneFile(f, "/w"),
  );
  const objs = wired.objects;
  assert.equal(objs.chair.file, "/assets/global/office/assets/chair/model.glb");
  assert.equal(objs.chair.asset, undefined);
  assert.equal(objs.chair.collision, "coacd");
  assert.equal(objs.crate.file, "/scene/crate.obj");
});

test("syncWorldToRunning uses upsert_object / remove_object for v2 objects", async () => {
  const calls: Array<{ cmd: string; fields: Record<string, unknown> }> = [];
  const ctl: SyncableWorld = {
    state: { instances: [] },
    async request(cmd: string, fields: Record<string, unknown> = {}) {
      calls.push({ cmd, fields });
      if (cmd === "status") {
        return { objects: { old_cyl: { cylinder: { radius: 0.2, height: 1 }, position: [0, 0, 0.5] } } };
      }
      return {};
    },
  };
  const world: World = {
    file: "/tmp/w/world.yaml",
    folder: "/tmp/w",
    version: 2,
    name: "w",
    physicsDt: 0.002,
    geoOrigin: { lat: 0, lon: 0, alt: 0 },
    ground: true,
    light: 1000,
    libraries: {},
    objects: {
      ball: { sphere: { radius: 0.4 }, position: [1, 0, 0.4], static: false, mass: 1.5 },
    },
    robots: {},
    views: {},
  };
  const ir = wire(world, (r) => r);
  const lines = await syncWorldToRunning(ctl, { world, ir }, async () => {});
  assert.deepEqual(
    calls.map((c) => c.cmd),
    ["status", "remove_object", "upsert_object"],
  );
  assert.ok(lines.some((l) => l.includes("sphere ball")));
});
