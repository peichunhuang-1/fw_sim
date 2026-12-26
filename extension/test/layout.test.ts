// world.yaml's layout: (roads, rows, grids, rooms), automatic heights ([x, y] positions, on:), and lint.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { assetInfos, listLibraries, modelFor, resolveAsset } from "../src/assets/store";
import { type AssetInfo, type Vec3, type WorldObject } from "../src/shared/types";
import { pointOn, stretchesOf } from "../src/shared/ways";
import { checkWorldFile, lineOf, problemLine } from "../src/world/check";
import { setEntry } from "../src/world/io";
import { expandRoom, expandWorld, spotsAlong } from "../src/world/layout_expand";
import { footprintOverlap, lintWorld } from "../src/world/lint";
import { checkWorld } from "../src/world/schema";
import { copyTemplate, templateDescription, worldTemplates } from "../src/world/templates";
import { autoZ } from "../src/world/tree";
import { wire } from "../src/world/wire";

const FIXTURES = path.resolve(__dirname, "../../../tests/fixtures/assets");

const world = (d: Record<string, unknown>) => checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
const assets = new Map<string, AssetInfo>([
  ["lib/desk", { bbox: [1.5, 0.8, 0.75], placement: "floor", surfaceHeight: 0.75, collision: "box" }],
  ["lib/road", { bbox: [8, 8, 0.16], placement: "ground", surfaceHeight: 0.08, layer: 2, collision: "none" }],
  ["lib/tree", { bbox: [1.6, 1.6, 6], placement: "floor", collision: "box" }],
  ["lib/screen", { bbox: [0.8, 0.2, 0.6], placement: "on_top", collision: "box" }],
]);
const near = (a: number[], b: number[], eps = 1e-6) =>
  assert.ok(
    a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < eps),
    `${JSON.stringify(a)} ≈ ${JSON.stringify(b)}`,
  );

test("a room reproduces room_world's hand-written walls, door and lintel", () => {
  const { group: r, gaps } = expandRoom({
    size: [8, 6],
    height: 2.5,
    wall: 0.1,
    at: [0, 0],
    yaw: 0,
    doors: [{ wall: "s", at: 2.9, width: 1, height: 2.1 }],
  });
  // room_world/world.yaml, written by hand
  const want: Record<string, { position: Vec3; box: Vec3 }> = {
    wall_n: { position: [0, 3.05, 1.25], box: [8.2, 0.1, 2.5] },
    wall_w: { position: [-4.05, 0, 1.25], box: [0.1, 6.2, 2.5] },
    wall_e: { position: [4.05, 0, 1.25], box: [0.1, 6.2, 2.5] },
    wall_s_1: { position: [-0.85, -3.05, 1.25], box: [6.5, 0.1, 2.5] },
    wall_s_2: { position: [3.75, -3.05, 1.25], box: [0.7, 0.1, 2.5] },
    lintel_s_1: { position: [2.9, -3.05, 2.3], box: [1, 0.1, 0.4] },
  };
  for (const [k, v] of Object.entries(want)) {
    near(r[k].position, v.position);
    near(r[k].box as number[], v.box);
  }
  assert.equal(r.floor.collision, "none");
  assert.deepEqual(gaps, { door_s_1: { position: [2.9, -3.05, 1.05], yaw: 0, size: [1, 0.1, 2.1] } });
  assert.throws(
    () =>
      expandRoom({
        size: [2, 2],
        height: 2.5,
        wall: 0.1,
        at: [0, 0],
        yaw: 0,
        doors: [{ wall: "n", at: 1, width: 1, height: 2 }],
      }),
    /does not fit/,
  );
});

test("doors right beside each other in a wall of a room have each their own height above them", () => {
  const door = { wall: "s", width: 1 } as const;
  const doors = [
    { ...door, at: -0.5, height: 2.1 },
    { ...door, at: 0.5, height: 1.5 },
  ];
  const { group } = expandRoom({ size: [6, 4], height: 2.5, wall: 0.1, at: [0, 0], yaw: 0, doors });
  const above = Object.values(group).filter(({ position: [x, y] }) => y < -2 && Math.abs(x) < 1);
  const got = above.map(({ position, box }) => [position[0], position[2] - box![2] / 2, box![0], box![2]]);
  assert.equal(got.length, 2);
  got.sort((a, b) => a[0] - b[0]).forEach((it, i) => near(it, [[-0.5, 2.1, 1, 0.4], [0.5, 1.5, 1, 1]][i])); // prettier-ignore
});

test("a road lays tiles end to end, skipping what is asked, sunk by layer to its asphalt", () => {
  const w = expandWorld(
    world({ layout: { main: { road: { from: [-36, 0], to: [36, 0], tile: "lib/road", skip: [[27, 45]] } } } }),
    assets,
  );
  const tiles = w.objects.main.group as Record<string, WorldObject>;
  assert.deepEqual(
    Object.values(tiles).map((t) => t.position[0]),
    [-32, -24, -16, 16, 24, 32],
  ); // street_world's main road
  const z = 0.002 * 3 - 0.08; // layer 2: its asphalt 6 mm above the floor
  assert.ok(Object.values(tiles).every((t) => Math.abs(t.position[2] - z) < 1e-9 && t.yaw === 0));
  const side = expandWorld(
    world({ layout: { s: { road: { from: [0, -28], to: [0, 28], tile: "lib/road" } } } }),
    assets,
  );
  assert.ok(Object.values(side.objects.s.group as Record<string, WorldObject>).every((t) => t.yaw === 90));
  assert.throws(
    () => expandWorld(world({ layout: { r: { road: { from: [0, 0], to: [8, 0], tile: "lib/nosize" } } } }), assets),
    /length/,
  );
});

test("along: both sides, left offset, yaw relative to the path, spin", () => {
  const w = expandWorld(
    world({
      layout: {
        trees: {
          along: {
            path: [
              [-36, 0],
              [36, 0],
            ],
            every: 8,
            start: 4,
            offset: 7.2,
            both: true,
            spin: 10,
            skip: [[21, 51]],
            asset: "lib/tree",
          },
        },
      },
    }),
    assets,
  );
  const g = w.objects.trees.group as Record<string, WorldObject>;
  // numbered as placed (the skipped spots take no number): x -32, -24, -16, 16, 24, 32 on each side
  assert.deepEqual(Object.keys(g).sort(), ["a1", "a2", "a3", "a4", "a5", "a6", "b1", "b2", "b3", "b4", "b5", "b6"]);
  near(g.a4.position, [16, 7.2, 0]);
  near(g.a1.position, [-32, 7.2, 0]); // left of +x is +y
  near(g.b1.position, [-32, -7.2, 0]);
  assert.equal(g.a1.yaw, 0);
  assert.equal(g.b1.yaw, -180);
  assert.equal(g.a2.yaw, 10);
  // a path turning a corner: spots continue along it
  const corner = stretchesOf([
    [0, 0],
    [10, 0],
    [10, 10],
  ]);
  assert.deepEqual(
    spotsAlong(corner, 5, 2.5).map(({ d, way }) => pointOn(way, d).map((v) => Math.round(v * 1e6) / 1e6)),
    [
      [2.5, 0],
      [7.5, 0],
      [10, 2.5],
      [10, 7.5],
    ],
  );
});

test("grid of object templates; [x, y] positions and on: work their heights out", () => {
  const w = expandWorld(
    world({
      layout: {
        racks: {
          grid: { origin: [0, 0], count: [2, 2], step: [3, 2], object: { box: [1, 1, 2], position: [0, 0, 1] } },
        },
        posts: { grid: { origin: [9, 0], count: [2, 1], step: [1, 0], object: { cylinder: [0.1, 1] } } },
        lamps: { grid: { count: [1, 1], step: [1, 1], object: { sphere: 0.1, position: [7, 7, 0] } } },
      },
      objects: {
        desk: { asset: "lib/desk", position: [5, 5], yaw: 90 },
        screen: { asset: "lib/screen", position: [5, 5.1], on: "desk" },
        crate: { box: [0.4, 0.4, 0.4], position: [1, 1] },
        on_rack: { box: [0.2, 0.2, 0.2], position: [3, 2, 0], on: "racks/r2_c2" },
      },
    }),
    assets,
  );
  const g = w.objects.racks.group as Record<string, WorldObject>;
  near(g.r2_c2.position, [3, 2, 1]);
  near(w.objects.posts.group!.r1_c2.position, [10, 0, 0.5]); // no height said: it stands there
  near(w.objects.lamps.group!.r1_c1.position, [0, 0, 0]); // the grid says where: of its own position the height counts
  near(w.objects.desk.position, [5, 5, 0]);
  near(w.objects.screen.position, [5, 5.1, 0.75]);
  near(w.objects.crate.position, [1, 1, 0.2]);
  near(w.objects.on_rack.position, [3, 2, 2.1]); // it stands there: its middle is above the rack's top
  assert.equal(w.objects.screen.on, undefined); // not sent on
  assert.equal(autoZ(assets.get("lib/road")), -0.074);
});

test("checkWorld refuses bad layout entries and a layout name also in objects", () => {
  assert.throws(() => world({ layout: { x: { tower: {} } } }), /road/);
  assert.throws(() => world({ layout: { x: { room: { size: [8] } } } }), /size/);
  assert.throws(
    () => world({ layout: { x: { along: { path: [[0, 0]], every: 1, asset: "lib/tree" } } } }),
    /at least 2 points/,
  );
  assert.throws(
    () =>
      world({
        layout: {
          x: {
            along: {
              path: [
                [0, 0],
                [1, 0],
              ],
              every: 1,
            },
          },
        },
      }),
    /asset/,
  );
  assert.throws(
    () => world({ layout: { x: { room: { size: [8, 6] } } }, objects: { x: { box: [1, 1, 1] } } }),
    /one name/,
  );
  assert.throws(() => world({ objects: { a: { box: [1, 1, 1], on: "No Such" } } }), /on must/);
});

test("lint: a blocked spawn, floating, sunk, flickering; parts of one object do not count", () => {
  const w = expandWorld(
    world({
      layout: { room: { room: { size: [6, 4], doors: [] } } },
      objects: {
        a: { box: [1, 1, 1], position: [0, 0] },
        b: { box: [1, 1, 1], position: [0.5, 0] }, // half into a
        desk: { asset: "lib/desk", position: [-2, 1, 0.4] }, // floating
        sunk: { asset: "lib/desk", position: [-2, -1, -0.3] },
        f1: { box: [2, 2, 0.002], position: [0, -1.5, 0.001], collision: "none" }, // same height as the room floor
        table: {
          group: {
            top: { box: [1, 1, 0.05], position: [0, 0, 0.7] },
            leg: { box: [0.05, 0.05, 0.7], position: [0.45, 0.45, 0.35] },
          },
          position: [-1, -1, 0],
        },
      },
      robots: { r1: { robot: "bot", position: [0.2, 0, 0] } },
    }),
    assets,
  );
  const d = lintWorld(w, assets);
  const codes = (code: string) => d.filter((x) => x.code === code).map((x) => x.objects.join(","));
  assert.deepEqual(codes("spawn_blocked").sort(), ["r1,a", "r1,b"]);
  assert.deepEqual(codes("floating"), ["desk"]);
  assert.deepEqual(codes("sunk"), ["sunk"]);
  assert.deepEqual(codes("z_fighting"), ["room/floor,f1"]);
  assert.equal(d[0].severity, "error");
  // yawed footprints
  assert.equal(
    footprintOverlap({ c: [0, 0, 0], h: [1, 0.1, 1], yaw: 0 }, { c: [0, 0.5, 0], h: [1, 0.1, 1], yaw: 0 }),
    0,
  );
  assert.ok(
    footprintOverlap({ c: [0, 0, 0], h: [1, 0.1, 1], yaw: 0 }, { c: [0, 0.5, 0], h: [1, 0.1, 1], yaw: Math.PI / 2 }) >
      0,
  );
});

test("lint: what is in something for certain is an error, what may be by its bounding box a warning", () => {
  const found = (objects: Record<string, unknown>) =>
    lintWorld(expandWorld(world({ objects }), assets), assets).map((d) => `${d.severity} ${d.code}: ${d.message}`);
  const wall = { box: [0.1, 4, 2.5], position: [3, 0, 1.25] };
  const desk = (x: number, y: number, yaw = 90) => ({ asset: "lib/desk", position: [x, y, 0], yaw }); // 0.8 x 1.5
  // its whole back is in the wall, or the wall goes right through it: some of it is there, whatever its shape
  assert.deepEqual(found({ wall, desk: desk(2.6, 0) }), [
    "error inside: desk goes 0.05 m into wall: move it 0.06 m away (or turn it)",
  ]);
  assert.match(found({ wall, desk: desk(2.9, 0) })[0], /^error inside: desk goes 0\.35 m into wall/);
  assert.match(found({ wall, desk: desk(2.6, 0, 88) })[0], /^error inside/); // turned a little: a slice still is
  assert.match(found({ wall, desk: desk(2.6, 0, 80) })[0], /^warning overlap/); // more: one end of its back
  assert.deepEqual(found({ wall, desk: desk(2.5, 0) }), []);
  // only a corner of its box, which may be empty; and two models, of which the boxes alone are known
  assert.match(found({ wall, desk: desk(2.6, 2.3) })[0], /^warning overlap: wall and desk .*\(their bounding boxes\)/);
  assert.match(found({ desk: desk(0, 0), tree: { asset: "lib/tree", position: [1, 0, 0] } })[0], /^warning overlap/);
  // through the top of a table that is a box: all of it from above, so it is to go up
  const table = { box: [1, 1, 0.7], position: [0, 0, 0.35] };
  assert.deepEqual(found({ table, screen: { asset: "lib/screen", position: [0, 0, 0.65] } }), [
    "error inside: screen goes 0.05 m into table: raise it by 0.06 m",
  ]);
  // fixed shapes meet like walls do, and nothing comes of it; one that is free would be thrown out
  const crate = { box: [1, 1, 1], position: [2.6, 1, 0.5] };
  assert.deepEqual(found({ wall, crate, wall_n: { box: [6, 0.1, 2.5], position: [0, 2, 1.25] } }), []);
  assert.match(found({ wall, crate: { ...crate, static: false } })[0], /^error inside: crate goes 0\.15 m into wall/);
  const door = { ...crate, joint: { type: "hinge", at: [-0.5, 0, 0] } };
  assert.match(
    found({ wall, door })[0],
    /^error inside: door goes 0\.15 m into wall: .*, or give door parent: wall if/,
  );
  assert.doesNotMatch(found({ wall, crate: { ...crate, static: false } })[0], /parent/);
  // a round thing's box is not all of it
  assert.match(
    found({ post: { cylinder: { radius: 0.5, height: 2 }, position: [2.2, 0, 1] }, desk: desk(2.6, 0) })[0],
    /^warning overlap/,
  );
});

test("lint: what hangs together does not collide with itself, but with all else in the same frame", () => {
  const joint = { type: "hinge", at: [-0.5, 0, 0] };
  const leaf = { box: [1, 0.04, 2], position: [0, 0, 0], parent: "wall", joint };
  const found = (objects: Record<string, unknown>) =>
    lintWorld(expandWorld(world({ objects }), assets), assets).map((d) => `${d.code} ${d.objects.join(" ")}`);
  const wall = { box: [4, 0.1, 2.5], position: [0, 0, 1.25] };
  const knob = { box: [0.1, 0.1, 0.1], position: [0.4, 0, 0], parent: "leaf" };
  assert.deepEqual(found({ wall, leaf, other: { ...leaf, position: [0.9, 0, 0] }, knob }), []);
  assert.deepEqual(found({ wall, leaf, desk: { asset: "lib/desk", position: [0.5, 0, -1.25], parent: "wall" } }), [
    "inside desk wall", // the wall goes right through it
    "overlap leaf desk",
  ]);
  // in a piece that moves too, however deep in it
  const legs = { group: { a: { box: [0.1, 0.1, 0.7], position: [0, 0, 0.35] } } };
  const table = { group: { top: { box: [1, 1, 0.1], position: [0, 0, 0.65] }, legs }, position: [0, 5, 0] };
  assert.deepEqual(found({ table: { ...table, static: false } }), []);
});

test("lint: what stands on something needs it there: a screen on a desk, a mug within a rack", () => {
  const more = new Map([
    ...assets,
    ["lib/rack", { bbox: [1, 0.5, 2], placement: "floor", collision: "none" }], // boards at heights nobody told
    ["lib/hutch", { bbox: [1.5, 0.8, 1.3], placement: "floor", surfaceHeight: 0.75, collision: "none" }],
    ["lib/mug", { bbox: [0.1, 0.1, 0.12], placement: "on_top", collision: "box" }],
    ["lib/picture", { bbox: [0.5, 0.02, 0.4], placement: "wall", collision: "none" }],
  ] as [string, AssetInfo][]);
  const floating = (objects: Record<string, unknown>) =>
    lintWorld(expandWorld(world({ objects }), more), more).flatMap((d) => (d.code === "floating" ? d.objects : []));
  const at = (asset: string, ...position: number[]) => ({ asset: `lib/${asset}`, position });
  const screen = at("screen", 0, 0, 0.75);
  assert.deepEqual(floating({ desk: at("desk", 0, 0), screen }), []);
  assert.deepEqual(floating({ desk: at("desk", 3, 0), screen }), ["screen"]); // the desk went, the screen did not
  assert.deepEqual(floating({ box: { box: [1, 1, 0.75], position: [0, 0] }, screen }), []);
  assert.deepEqual(floating({ box: { box: [1, 1, 0.5], position: [0, 0] }, screen }), ["screen"]);
  // a wall that it only touches holds nothing up; a rack may, at any height it has
  assert.deepEqual(floating({ wall: { box: [4, 0.1, 2], position: [0, 0.14] }, screen }), ["screen"]);
  assert.deepEqual(floating({ rack: at("rack", 0, 0), mug: at("mug", 0, 0, 1.2) }), []);
  assert.deepEqual(floating({ rack: at("rack", 0, 0), mug: at("mug", 0, 0, 2.3) }), ["mug"]);
  assert.deepEqual(floating({ hutch: at("hutch", 0, 0), screen: { ...at("screen", 0, 0), on: "hutch" } }), []);
  assert.deepEqual(floating({ picture: at("picture", 0, 0, 1.5) }), []); // it hangs
  const hinge = { type: "hinge", at: [-0.5, 0, 0] };
  assert.deepEqual(floating({ leaf: { ...at("desk", 0, 0, 1), joint: hinge } }), []); // its joint holds it
  const leaf = { position: [0, 0, 1], joint: hinge, group: { panel: at("desk", 0, 0), handle: at("mug", 0, 0, 1) } };
  assert.deepEqual(floating({ door: { position: [0, 0, 0], group: { leaf } } }), []); // and all that is on it
});

test("lint: a model is as hollow as the pieces that it collides as", () => {
  const board = (z: number): [Vec3, Vec3] => [
    [-0.5, -0.25, z],
    [0.5, 0.25, z + 0.04],
  ];
  const rack: AssetInfo = { bbox: [1, 0.5, 2], placement: "floor", collision: "pieces" };
  const more = new Map([
    ...assets,
    ["lib/rack", { ...rack, collisionBoxes: [board(0), board(1)] }],
    ["lib/block", rack],
  ]);
  const found = (objects: Record<string, unknown>, robots = {}) =>
    lintWorld(expandWorld(world({ objects, robots }), more), more).map((d) => `${d.severity} ${d.code}: ${d.message}`);
  const crate = (...position: number[]) => ({ box: [0.3, 0.3, 0.3], position, static: false });
  const at = { asset: "lib/rack", position: [0, 0, 0] };
  assert.deepEqual(found({ rack: at, crate: crate(0, 0, 0.19), other: crate(0.3, 0, 1.19) }), []);
  assert.match(found({ rack: { ...at, asset: "lib/block" }, crate: crate(0, 0, 0.19) })[0], /overlap|inside/);
  // through the upper board: once, however many of its pieces it is in
  assert.deepEqual(found({ rack: at, crate: crate(0, 0, 1) }), [
    "warning overlap: rack and crate overlap by 0.4 m across and 0.04 m in height (the boxes around what collides)",
  ]);
  // where a turn and a scale have put the boards: at 2 m, along y
  const large = { ...at, scale: [2, 2, 2], yaw: 90 };
  assert.deepEqual(found({ rack: large, crate: crate(0, 0.8, 1) }), []);
  assert.match(found({ rack: large, crate: crate(0, 0.8, 2) })[0], /^warning overlap/);
  assert.deepEqual(found({ rack: large, crate: crate(0.8, 0, 2) }), [], "beside it");
  // nothing of it is there when its object says so
  assert.deepEqual(found({ rack: { ...at, collision: "none" }, crate: crate(0, 0, 1) }), []);
  // a robot in a hall is not in what the hall is made of
  const wall = (x: number): [Vec3, Vec3] => [
    [x - 0.1, -3, 0],
    [x + 0.1, 3, 3],
  ];
  more.set("lib/hall", { bbox: [6, 6, 3], placement: "floor", collisionBoxes: [wall(-2.9), wall(2.9)] });
  const hall = { asset: "lib/hall", position: [0, 0, 0] };
  const robot = (x: number) => ({ r1: { robot: "bot", position: [x, 0, 0] } });
  assert.deepEqual(found({ hall }, robot(0)), []);
  assert.match(found({ hall }, robot(2.6)).join("\n"), /^error spawn_blocked: robot r1 starts inside hall[^\n]*$/);
});

test("asset.yaml v1 and v2 from the shared fixtures (tests/fixtures/assets, test_authoring.py reads the same)", () => {
  const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES, "expected.json"), "utf8"));
  const libs = listLibraries(FIXTURES, path.join(os.tmpdir(), "fw-sim-no-global-libs"));
  const all = new Map(libs.flatMap((l) => l.assets.map((a) => [a.ref, a] as const)));
  for (const [ref, exp] of Object.entries<Record<string, unknown>>(expected)) {
    const a = all.get(ref);
    assert.ok(a, ref);
    const m = a.manifest;
    assert.equal(m.version, exp.version, ref);
    assert.deepEqual(m.models, exp.models, ref);
    assert.equal(m.front, exp.front, ref);
    assert.equal(m.placement, exp.placement, ref);
    assert.deepEqual(m.bbox, exp.bbox, ref);
    assert.equal(m.surface_height, exp.surface_height, ref);
    assert.equal(m.layer, exp.layer, ref);
    assert.equal(modelFor(m.models, "isaac"), exp.isaac, ref);
    assert.equal(
      path.relative(a.assetDir, resolveAsset(ref, FIXTURES, "/nonexistent", "mujoco").modelPath),
      exp.mujoco,
      ref,
    );
  }
  const infos = assetInfos(FIXTURES, "/nonexistent");
  assert.equal(infos.get("fixlib/road")?.surfaceHeight, 0.08);
  assert.equal(infos.get("fixlib/road")?.collisionBoxes, undefined);
  assert.deepEqual(infos.get("fixlib/desk")?.collisionBoxes, [
    [
      [-0.75, -0.4, 0.7],
      [0.75, 0.4, 0.75],
    ],
    [
      [-0.75, -0.4, 0],
      [-0.65, 0.4, 0.7],
    ],
  ]);
});

test("wire sends expanded, resolved objects; setEntry writes [x, y] back as two numbers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-layout-"));
  const file = path.join(dir, "world.yaml");
  fs.writeFileSync(file, "fw_world: 1\nobjects:\n  desk: { box: [1, 1, 1], position: [1, 2] } # a desk\n");
  const w = checkWorld({ fw_world: 1, objects: { desk: { box: [1, 1, 1], position: [1, 2] } } }, file);
  assert.equal(w.objects.desk.autoZ, true);
  setEntry(file, "objects", "desk", { ...w.objects.desk, yaw: 90 });
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /position: \[1, 2\]/);
  assert.doesNotMatch(text, /autoZ/);
  const ir = wire(expandWorld(w, assets), () => "");
  near(ir.objects.desk.position, [1, 2, 0.5]);
  assert.equal(ir.objects.desk.autoZ, undefined);
});

test("lineOf finds an object, a group child, and stays on a layout entry for its generated children", () => {
  const text = [
    "fw_world: 1",
    "layout:",
    "  trees:",
    "    along: {}",
    "objects:",
    "  table:",
    "    box: [1, 1, 1]",
    "  shelf:",
    "    group:",
    "      table:",
    "        box: [1, 1, 1]",
  ].join("\n");
  assert.equal(lineOf(text, "table"), 5);
  assert.equal(lineOf(text, "shelf/table"), 9);
  assert.equal(lineOf(text, "trees/3"), 2);
  assert.equal(lineOf(text, "nowhere"), 0);
});

test("every shipped world template is described, copies with its name set, and checks clean", () => {
  const worldDir = path.resolve(__dirname, "../../../world");
  const ts = worldTemplates(worldDir);
  assert.deepEqual(
    ts.map((t) => t.name),
    ["room", "street", "warehouse"],
  );
  for (const t of ts) {
    assert.ok(t.description.length > 20, `${t.name}: ${t.description}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fw-tpl-${t.name}-`));
    copyTemplate(t.dir, dir, "my_world");
    assert.match(fs.readFileSync(path.join(dir, "world.yaml"), "utf8"), /^name: my_world$/m);
    const res = checkWorldFile(path.join(dir, "world.yaml"), { assetsRoot: path.join(dir, "no-global") });
    assert.deepEqual([...res.errors, ...(res.warnings ?? [])], [], `${t.name}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(
    templateDescription(path.join(worldDir, "fw_world/authoring/templates/room/world.yaml")).includes("studio"),
  );
});

test("every example of a world in the documents is one", () => {
  const repo = path.resolve(__dirname, "../../..");
  const files = ["spec", "docs"].flatMap((folder) =>
    (fs.readdirSync(path.join(repo, folder), { recursive: true }) as string[]).map((f) => path.join(folder, f)),
  );
  const sections = ["fw_world", "objects", "layout", "views"];
  let examples = 0;
  for (const file of files.filter((f) => f.endsWith(".md") && !f.startsWith(path.join("docs", "plans")))) {
    const text = fs.readFileSync(path.join(repo, file), "utf8");
    for (const [, block] of text.matchAll(/^```yaml\n(.*?)^```/gms)) {
      const d = parse(block) as Record<string, unknown>;
      if (!sections.some((k) => k in d)) continue; // a robot.yaml's, an asset.yaml's, one of fw's
      examples++;
      assert.doesNotThrow(() => checkWorld({ fw_world: 1, ...d }, file), `${file}:\n${block}`);
    }
  }
  assert.ok(examples > 10, `${examples} examples`);
});

test("a problem goes on its object's line; a schema error on the entry its message names, after the file path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-problem-"));
  const file = path.join(dir, "world.yaml");
  const text =
    "fw_world: 1\nobjects:\n  table: { box: [1, 1, 1], position: [0, 0, 0.5] }\n  desk: { box: [1, -1, 1], position: [0, 0, 0] }\n";
  fs.writeFileSync(file, text);
  const res = checkWorldFile(file, { assetsRoot: path.join(dir, "g") });
  assert.equal(res.errors[0].code, "schema");
  assert.match(res.errors[0].message, /^\/.*world\.yaml: objects\.desk\.box/);
  assert.equal(problemLine(text, res.errors[0]), 3);
  assert.equal(problemLine(text, { objects: ["table"], message: "x" }), 2);
  assert.equal(problemLine(text, { objects: [], message: "name must be text" }), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a USD model (an asset made for Isaac) is an error for MuJoCo and Genesis, not for Isaac", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-usd-"));
  const a = path.join(dir, "libraries", "lib", "assets", "sofa");
  fs.mkdirSync(a, { recursive: true });
  fs.writeFileSync(path.join(dir, "libraries", "lib", "library.yaml"), "fw_asset_lib: 1\nname: lib\n");
  fs.writeFileSync(path.join(a, "asset.yaml"), "name: Sofa\ncategory: furniture\nmodel: model.usda\nbbox: [2, 1, 1]\n");
  fs.writeFileSync(path.join(a, "model.usda"), "#usda 1.0\n");
  const file = path.join(dir, "world.yaml");
  fs.writeFileSync(file, "fw_world: 1\nobjects:\n  sofa: { asset: lib/sofa, position: [0, 0] }\n");
  try {
    for (const backend of ["mujoco", "genesis"]) {
      const res = checkWorldFile(file, { assetsRoot: path.join(dir, "g"), backend });
      assert.deepEqual(
        res.errors.map((e) => e.code),
        ["backend_model"],
        backend,
      );
      assert.match(res.errors[0].message, /model\.usda is USD.*fw-sim asset upgrade/);
    }
    assert.deepEqual(checkWorldFile(file, { assetsRoot: path.join(dir, "g"), backend: "isaac" }).errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
