// Assets that are made of parts: what a world comes to with them, what it can say of them and of their parts, and that
// what is changed of one is written as what is different from it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { assetInfos, findMissingLibraries, listLibraries } from "../src/assets/store";
import { objectAt, saidAround, withObjectAt } from "../src/shared/assembly";
import { laid, relaid, same } from "../src/shared/laid";
import type { AlongSpec, AssetInfo, Patch, World, WorldObject, WrittenObject } from "../src/shared/types";
import { checkWorldFile } from "../src/world/check";
import { SceneTree } from "../src/editor/scene_tree";
import { loadWorld } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";
import { lintWorld } from "../src/world/lint";
import {
  assetAt,
  assetProblems,
  byAssets,
  entryFor,
  repeating,
  wholesOf,
  withAsset,
  writtenOut,
} from "../src/world/made_of";
import { checkObject } from "../src/world/object_schema";
import { checkWorld } from "../src/world/schema";
import { forYaml } from "../src/world/written";

const check = async <T>(of: fc.Arbitrary<T>, holds: (one: T) => void, numRuns = 1000) =>
  fc.assert(fc.property(of, holds), { numRuns, seed: 5 });

/** An asset that is made of parts, as the store reads it. */
const madeOf = (ref: string, object: Record<string, unknown>): [string, AssetInfo] => {
  const { position: _position, ...rest } = forYaml(checkObject(object, `${ref}: object`));
  return [ref, { object: rest }];
};
const model = (ref: string, more: AssetInfo = {}): [string, AssetInfo] => [ref, { bbox: [0.4, 0.4, 0.8], ...more }];

const hinge = { type: "hinge", at: [-0.3, 0, 0], range: [-110, 0] };
const assets = new Map<string, AssetInfo>([
  model("lib/chair"),
  model("lib/cabinet/parts/frame"),
  model("lib/cabinet/parts/door"),
  model("lib/cabinet/parts/handle"),
  model("lib/other_door", { bbox: [0.6, 0.02, 0.9] }),
  madeOf("lib/cabinet", {
    group: {
      frame: { asset: "lib/cabinet/parts/frame" },
      door: {
        group: {
          leaf: { asset: "lib/cabinet/parts/door", color: [1, 1, 1] },
          handle: { asset: "lib/cabinet/parts/handle", position: [0.2, 0, 0.5], rotation: [90, 0, 0] },
        },
        position: [0, -0.3, 0.1],
        joint: hinge,
      },
    },
  }),
  madeOf("lib/kitchen", {
    group: {
      left: { asset: "lib/cabinet", position: [-0.5, 0] },
      right: { asset: "lib/cabinet", position: [0.5, 0], parts: { door: { joint: { start: -20 } } } },
    },
  }),
  madeOf("lib/wall", { box: [4, 0.1, 2.5], openings: { door: { size: [0.9, 2.1], at: [0, -0.2] } } }),
]);

const world = (d: Record<string, unknown>): World => checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
const objectOf = (o: Record<string, unknown>): WorldObject => world({ objects: { it: o } }).objects.it;
/** What an entry comes to, as it would be written; there is nothing wrong with it. */
const comesTo = (o: Record<string, unknown>): WrittenObject =>
  forYaml(writtenOut(objectOf(o), assets, (problem) => assert.fail(problem)));
const part = (o: WrittenObject, path: string): Record<string, unknown> | undefined =>
  path.split("/").reduce<WrittenObject | undefined>((it, name) => it?.group?.[name], o);
const problemsOf = (o: Record<string, unknown>, all = assets) =>
  assetProblems(world({ objects: { it: o } }), all).map(({ message }) => message.replace("/tmp/w/world.yaml: ", ""));

test("a patch says what is different, however deep, and null takes away", () => {
  const on = { a: 1, b: { c: [1, 2], d: { e: 1 } }, f: "g" };
  assert.deepEqual(laid(on, { a: 2, b: { c: [3], d: null }, h: { i: null, j: 1 } }), {
    a: 2,
    b: { c: [3] },
    f: "g",
    h: { j: 1 },
  });
  assert.deepEqual(laid(on, {}), on);
  assert.equal(laid(on, 3), 3);
  assert.deepEqual(laid(undefined, { a: null }), {});
});

test("what has to be said to get something else makes just that, and leaves the rest as it is said", async () => {
  const value = fc.letrec((tie) => ({
    leaf: fc.oneof(
      fc.boolean(),
      fc.integer({ min: 0, max: 2 }),
      fc.array(fc.integer({ min: 0, max: 1 }), { maxLength: 2 }),
    ),
    map: fc.dictionary(fc.constantFrom("a", "b", "c"), tie("any"), { maxKeys: 3 }),
    any: fc.oneof({ maxDepth: 3 }, tie("leaf"), tie("map")),
  })).map;
  const patch = fc.letrec((tie) => ({
    map: fc.dictionary(fc.constantFrom("a", "b", "c"), tie("any"), { maxKeys: 3 }),
    any: fc.oneof({ maxDepth: 3 }, fc.constant(null), fc.integer({ min: 0, max: 2 }), tie("map")),
  })).map;
  await check(fc.tuple(value, patch, value), ([under, said, is]) => {
    const was = laid(under, said);
    const next = relaid(said, under, was, is);
    assert.ok(same(next === undefined ? under : laid(under, next), is), JSON.stringify([under, said, is, next]));
    assert.equal(relaid(said, under, was, was), said);
  });
});

test("an asset that is made of parts stands for what it says", () => {
  const cabinet = comesTo({ asset: "lib/cabinet", position: [1, 2], yaw: 90, locked: true });
  assert.deepEqual(
    { ...cabinet, group: Object.keys(cabinet.group ?? {}) },
    { group: ["frame", "door"], position: [1, 2], yaw: 90, locked: true },
  );
  assert.deepEqual(part(cabinet, "door/leaf"), {
    asset: "lib/cabinet/parts/door",
    position: [0, 0, 0],
    color: [1, 1, 1],
  });
  assert.deepEqual(part(cabinet, "door")?.joint, hinge);
});

test("what is written beside an asset is laid over what it says, and what is in parts over its parts", () => {
  const cabinet = comesTo({
    asset: "lib/cabinet",
    position: [0, 0, 0],
    scale: [1, 1, 2],
    parts: {
      door: { joint: { range: [-90, 0] }, position: [0, -0.3] },
      "door/leaf": { color: [1, 0, 0] },
      "door/handle": { yaw: 30 },
      frame: null,
    },
  });
  assert.deepEqual(cabinet.scale, [1, 1, 2]);
  assert.deepEqual(part(cabinet, "door")?.joint, { ...hinge, range: [-90, 0] });
  assert.deepEqual(part(cabinet, "door")?.position, [0, -0.3]); // its height is worked out
  assert.deepEqual(part(cabinet, "door/leaf")?.color, [1, 0, 0]);
  const { yaw, rotation } = part(cabinet, "door/handle") ?? {};
  assert.deepEqual([yaw, rotation], [30, undefined]); // the two are one
  assert.equal(part(cabinet, "frame"), undefined);
  // the asset is not changed by that
  assert.deepEqual(part(comesTo({ asset: "lib/cabinet", position: [0, 0] }), "door")?.joint, hinge);
});

test("a joint of an asset, its own or that of a part, is taken away with null", () => {
  const still = comesTo({ asset: "lib/cabinet", position: [0, 0], parts: { door: { joint: null } } });
  assert.equal(part(still, "door")?.joint, undefined);
  // of a model there is nothing to take away
  assert.deepEqual(comesTo({ asset: "lib/chair", position: [0, 0], joint: null }), {
    asset: "lib/chair",
    position: [0, 0],
  });
});

test("assets are made of others that are made of parts, and a world can say something of all of them", () => {
  const kitchen = comesTo({
    asset: "lib/kitchen",
    position: [0, 0],
    parts: { "right/door": { joint: { damping: 3 } }, "left/door/handle": null, left: { yaw: 180 } },
  });
  assert.deepEqual(part(kitchen, "right/door")?.joint, { ...hinge, start: -20, damping: 3 });
  assert.deepEqual(part(kitchen, "left/door")?.joint, hinge);
  assert.equal(part(kitchen, "left/door/handle"), undefined);
  assert.equal(part(kitchen, "left")?.yaw, 180);
  assert.deepEqual(part(kitchen, "left")?.position, [-0.5, 0]);
});

test("a part can be another asset, be that a model or made of parts itself", () => {
  const swapped = (asset: string, more: Record<string, Patch> = {}) =>
    comesTo({ asset: "lib/kitchen", position: [0, 0], parts: { left: { asset }, ...more } });
  assert.deepEqual(part(swapped("lib/chair"), "left"), { asset: "lib/chair", position: [-0.5, 0] });
  const walled = swapped("lib/wall", { left: { asset: "lib/wall", openings: { door: null } } });
  assert.deepEqual(part(walled, "left"), { box: [4, 0.1, 2.5], openings: {}, position: [-0.5, 0] });
  const both = swapped("lib/kitchen", { left: { asset: "lib/cabinet" }, "left/frame": { asset: "lib/other_door" } });
  assert.equal(part(both, "left/frame")?.asset, "lib/other_door");
  // what is no asset is one or the other
  const door = (more: Patch) =>
    ({ asset: "lib/cabinet", position: [0, 0], parts: { door: { asset: "lib/other_door", ...more } } }) as const;
  assert.deepEqual(part(comesTo(door({ group: null })), "door"), {
    asset: "lib/other_door",
    position: [0, -0.3, 0.1],
    joint: hinge,
  });
  assert.match(problemsOf(door({}))[0], /^objects\.it\.parts\.door must specify exactly one of/);
  const left = forYaml(writtenOut(objectOf(door({})), assets));
  assert.deepEqual(part(left, "door/leaf")?.asset, "lib/cabinet/parts/door");
});

test("an asset can be any object: a wall with a door in it is made longer beside its asset", () => {
  assert.deepEqual(comesTo({ asset: "lib/wall", position: [0, 0], box: [6, 0.1, 2.5] }), {
    box: [6, 0.1, 2.5],
    openings: { door: { size: [0.9, 2.1], at: [0, -0.2] } },
    position: [0, 0],
  });
});

test("what is wrong is said where it is written, with the parts that there are", () => {
  const cabinet = (more: Record<string, unknown>) => problemsOf({ asset: "lib/cabinet", position: [0, 0], ...more });
  assert.deepEqual(cabinet({ parts: { dor: { yaw: 1 }, "door/knob": null } }), [
    "objects.it.parts.dor: lib/cabinet has no such part; there are frame, door, door/leaf, door/handle",
    "objects.it.parts.door/knob: lib/cabinet has no such part; there are frame, door, door/leaf, door/handle",
  ]);
  assert.deepEqual(cabinet({ parts: { door: { joint: { range: [0, 200] } } } }), [
    "objects.it.parts.door.joint.range of a hinge must be within -180 and 180 degrees, got [0,200]",
  ]);
  assert.deepEqual(cabinet({ parts: { door: { static: false } } }), [
    "objects.it.parts.door: static is not for an object with a joint, which moves by it",
  ]);
  assert.deepEqual(cabinet({ box: [1, 1, 1] }), [
    "objects.it must specify exactly one of box, cylinder, sphere, plane, asset, file, or group",
  ]);
  assert.deepEqual(problemsOf({ asset: "lib/chair", position: [0, 0], parts: { leg: null } }), [
    "objects.it.parts.leg: lib/chair has no parts: it is one model",
  ]);
  assert.deepEqual(problemsOf({ asset: "lib/chair", position: [0, 0], joint: { range: [0, 90] } }), [
    "objects.it.joint.type must be one of hinge, slide, got null",
  ]);
  const inGroup = problemsOf({ group: { a: { asset: "lib/cabinet", parts: { b: null } } }, position: [0, 0] });
  assert.match(inGroup[0], /^objects\.it\.group\.a\.parts\.b: lib\/cabinet has no such part/);
});

test("without what is wrong of it, a thing is where it is and as its asset says", () => {
  const o = objectOf({
    asset: "lib/cabinet",
    position: [3, 4, 0],
    yaw: 5,
    box: [1, 1, 1],
    parts: { door: { joint: { range: [9, 1] }, position: [0, 0, 9] }, gone: null, "door/leaf": { color: [0, 0, 1] } },
  });
  const is = forYaml(writtenOut(o, assets));
  assert.deepEqual([is.position, is.yaw, is.box], [[3, 4, 0], 5, undefined]);
  assert.deepEqual([part(is, "door")?.joint, part(is, "door")?.position], [hinge, [0, 0, 9]]);
  assert.deepEqual(part(is, "door/leaf")?.color, [0, 0, 1]);
});

test("an asset that cannot be used says so by itself, whatever a world says of it", () => {
  const all = new Map([
    ...assets,
    madeOf("lib/a", { group: { b: { asset: "lib/b", position: [0, 0] } } }),
    madeOf("lib/b", { group: { a: { asset: "lib/a", position: [0, 0] } } }),
    madeOf("lib/odd", { group: { c: { asset: "lib/cabinet", parts: { x: null } } } }),
    ["lib/broken", { flaw: "object.box must be [x, y, z]" }] as [string, AssetInfo],
    madeOf("lib/holds_broken", { group: { c: { asset: "lib/broken" } } }),
  ]);
  const said = (asset: string) => problemsOf({ asset, position: [0, 0], parts: { zz: null } }, all);
  assert.deepEqual(said("lib/a"), [
    "objects.it: lib/a cannot be used: object.group.b.parts.a: lib/a is made of itself (lib/a → lib/b → lib/a)",
  ]);
  assert.match(
    said("lib/odd")[0],
    /^objects\.it: lib\/odd cannot be used: object\.group\.c\.parts\.x: lib\/cabinet has/,
  );
  assert.deepEqual(said("lib/broken"), ["objects.it: lib/broken cannot be used: object.box must be [x, y, z]"]);
  assert.deepEqual(said("lib/holds_broken"), [
    "objects.it: lib/holds_broken cannot be used: object.group.c: lib/broken cannot be used: object.box must be [x, y, z]",
  ]);
  assert.throws(
    () => expandWorld(world({ objects: { it: { asset: "lib/a", position: [0, 0] } } }), all),
    /made of itself/,
  );
});

// ----------------------------------------------------------------------------------------------- asset.yaml files

const FIXTURES = path.resolve(__dirname, "../../../tests/fixtures/assets"); // madelib: assets that are made of parts
const NO_ROOT = path.join(os.tmpdir(), "fw-sim-no-global-libs");
const WORLDC = path.resolve(__dirname, "../../../world/fw_world/authoring/worldc.cjs");

/** What the fw-sim CLI and the MCP server are told. */
const worldc = (...args: string[]) =>
  JSON.parse(execFileSync(process.execPath, [WORLDC, ...args, "--assets-root", NO_ROOT], { encoding: "utf8" }));

/** A folder with the fixtures' libraries and a world.yaml of these objects. */
function inFolder(objects: string, use: (file: string) => void, change?: (libraries: string) => void): void {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-parts-"));
  try {
    fs.cpSync(path.join(FIXTURES, "libraries"), path.join(folder, "libraries"), { recursive: true });
    change?.(path.join(folder, "libraries"));
    const file = path.join(folder, "world.yaml");
    fs.writeFileSync(file, `fw_world: 1\nobjects:\n${objects}`);
    use(file);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test("a library lists what is made of parts, not the parts; a world finds them all, and how large all of it is", () => {
  const libs = listLibraries(FIXTURES, NO_ROOT);
  const made = libs.find(({ name }) => name === "madelib");
  assert.deepEqual(
    made?.assets.map(({ ref, modelPath, parts }) => [ref, modelPath, parts.map((it) => it.ref)]),
    [
      ["madelib/cabinet", undefined, ["madelib/cabinet/parts/frame", "madelib/cabinet/parts/door"]],
      ["madelib/kitchen", undefined, []],
      ["madelib/wall", undefined, []],
    ],
  );
  const infos = assetInfos(FIXTURES, NO_ROOT);
  assert.deepEqual(infos.get("madelib/cabinet/parts/door")?.bbox, [0.6, 0.02, 0.8]);
  assert.deepEqual(infos.get("madelib/wall")?.bbox, [4, 0.1, 2.5]);
  assert.deepEqual(infos.get("madelib/kitchen")?.bbox, [1.5, 2.62, 0.8]); // from behind a cabinet to before the desk

  const { assets } = worldc("assets", "--world", FIXTURES);
  const kitchen = assets.find(({ ref }: { ref: string }) => ref === "madelib/kitchen");
  const joint = { type: "hinge", at: [-0.3, 0, 0], range: [-110, 0], start: -90 };
  assert.deepEqual(kitchen.parts["right/door"], { asset: "madelib/cabinet/parts/door", joint });
  assert.deepEqual([kitchen.bbox, kitchen.models], [[1.5, 2.62, 0.8], {}]);
});

test("the simulators are told of the parts and their joints, each with its own model", () => {
  const objects = `
  cab: { asset: madelib/cabinet, position: [1, 2], yaw: 90, parts: { door: { joint: { start: -30 } } } }
  mug: { cylinder: [0.04, 0.1], position: [0, 0], parent: cab/door }
  shut: { asset: madelib/cabinet, position: [4, 2], parts: { door: { joint: null } } }
  row: { group: { a: { asset: madelib/wall, position: [0, 0] } }, position: [0, 6] }
`;
  inFolder(objects, (file) => {
    assert.deepEqual(checkWorldFile(file, { assetsRoot: NO_ROOT }).errors, []);
    const ir = worldc("wire", file);
    const { cab, shut, mug, row } = ir.objects;
    const model = (part: string) =>
      path.join(path.dirname(file), "libraries/madelib/assets/cabinet/parts", part, "model.obj");
    assert.deepEqual([cab.position, cab.yaw, Object.keys(cab.group ?? {})], [[1, 2, 0], 90, ["frame", "door"]]);
    const { frame, door } = cab.group ?? {};
    assert.deepEqual([frame.file, frame.collision, door.file, door.mass], [model("frame"), "box", model("door"), 4]);
    assert.deepEqual(door.joint, { type: "hinge", at: [-0.3, 0, 0], range: [-110, 0], start: -30 });
    assert.equal(shut.group?.door.joint, undefined);
    assert.equal(mug.parent, "cab/door");
    assert.deepEqual(Object.keys(row.group?.a.group ?? {}), ["p1", "p2", "p3"]); // what the door leaves of the wall
    assert.equal(ir._sources["cab/door"], "madelib/cabinet/parts/door");
  });
});

test("a library that only an asset of the world, or its layout, is made of is missing too", () => {
  const change = (libraries: string) => fs.renameSync(path.join(libraries, "fixlib"), `${libraries}-gone`);
  const objects = "  it: { asset: madelib/kitchen, position: [0, 0] }\nlayout:\n  row: { road: ";
  inFolder(
    `${objects}{ from: [0, 5], to: [9, 5], tile: roads/straight, length: 3 } }\n`,
    (file) => {
      const missing = findMissingLibraries(loadWorld(file), path.dirname(file), NO_ROOT);
      assert.deepEqual(missing, [
        { name: "fixlib", decl: undefined },
        { name: "roads", decl: undefined },
      ]);
    },
    change,
  );
});

test("an asset.yaml that says what cannot be, or refers to what is not there, is told by those that use it", () => {
  const cases: [object: string, problem: RegExp][] = [
    ["{ box: [1, 1] }", /objects\.it: madelib\/wall cannot be used: object\.box must be \[x, y, z\]/],
    ["{ box: [1, 1, 1], position: [0, 0] }", /object\.position: where all of it is, the world says/],
    ["{ box: [1, 1, 1], parent: it }", /parent is for an object of its own/],
    ["{ group: { a: { file: ./a.glb } } }", /object\.group\.a\.file: a model of an asset is an asset too/],
    ["{ group: { a: { asset: ./parts/a } } }", /it\/a: asset 'madelib\/wall\/parts\/a' not found/],
    ["{ group: { a: { asset: ../nothing } } }", /it\/a: asset 'madelib\/nothing' not found/],
    ["{ group: { a: { asset: ../wall } } }", /object\.group\.a: madelib\/wall is made of itself/],
    ["{ asset: ../../../x }", /object\.asset must be "<library>\/<asset_id>"/],
    ["7", /object must be an object/],
  ];
  for (const [object, problem] of cases) {
    const change = (libraries: string) =>
      fs.writeFileSync(path.join(libraries, "madelib/assets/wall/asset.yaml"), `fw_asset: 2\nobject: ${object}\n`);
    inFolder(
      "  it: { asset: madelib/wall, position: [0, 0] }\n",
      (file) => {
        const { ok, errors } = checkWorldFile(file, { assetsRoot: NO_ROOT });
        assert.deepEqual([ok, errors.length], [false, 1], object);
        assert.match(errors[0].message, problem);
        assert.deepEqual(errors[0].objects[0].split("/")[0], "it");
      },
      change,
    );
  }
});

test("what is wrong with an asset is told of each entry of the layout that has it at its spots", () => {
  const change = (libraries: string) =>
    fs.writeFileSync(path.join(libraries, "madelib/assets/wall/asset.yaml"), "fw_asset: 2\nobject: { box: [1] }\n");
  const layout = [
    "  way: { road: { from: [0, 5], to: [9, 5], tile: madelib/wall, length: 3 } }",
    "  row: { along: { path: [[0, 9], [9, 9]], every: 3, object: { group: { a: { asset: madelib/wall } } } } }",
    "  field: { grid: { origin: [20, 0], count: [2, 2], step: [5, 5], asset: madelib/wall } }",
  ];
  inFolder(
    `  it: { box: [1, 1, 1], position: [0, 0] }\nlayout:\n${layout.join("\n")}\n`,
    (file) => {
      const { errors } = checkWorldFile(file, { assetsRoot: NO_ROOT });
      const told = errors.map(({ objects, message }) => [objects, message.replace(`${file}: `, "").split(" ")[0]]);
      assert.deepEqual(told, [
        [["way"], "layout.way.road.tile:"],
        [["row"], "layout.row.along.object.group.a:"],
        [["field"], "layout.field.grid:"],
      ]);
    },
    change,
  );
});

// ------------------------------------------------------------------------------------------------ what is written

const cm = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((v) => v / 100);
const place = fc.record(
  {
    position: fc.oneof(fc.tuple(cm(-2, 2), cm(-2, 2)), fc.tuple(cm(-2, 2), cm(-2, 2), cm(0, 2))),
    turn: fc.oneof(
      fc.record({ yaw: fc.integer({ min: -180, max: 180 }) }),
      fc.record({ rotation: fc.tuple(cm(-90, 90), cm(-90, 90), cm(-180, 180)) }),
    ),
  },
  { requiredKeys: ["position"] },
);
const placed = place.map(({ position, turn }) => ({ position, ...turn }));
const joint = fc.record(
  {
    type: fc.constantFrom("hinge", "slide"),
    at: fc.tuple(cm(-1, 1), cm(-1, 1), cm(-1, 1)),
    range: fc.constantFrom([-90, 0], [0, 1], [-1, 60]),
    damping: fc.integer({ min: 0, max: 3 }),
  },
  { requiredKeys: ["type"] },
);
const look = fc.record({ color: fc.constantFrom([1, 0, 0], [0, 1, 0]), joint }, { requiredKeys: [] });
const shape = fc.oneof(
  fc.tuple(cm(0.1, 2), cm(0.1, 2), cm(0.1, 2)).map((box) => ({ box })),
  cm(0.1, 1).map((radius) => ({ sphere: { radius } })),
  fc.constantFrom("lib/m1", "lib/m2").map((asset) => ({ asset })),
);
/** Objects, and groups of them, that are made of some assets too. */
const thing = (assets: string[]): fc.Arbitrary<Record<string, unknown>> =>
  fc.letrec((tie) => ({
    one: fc
      .tuple(fc.oneof(shape, ...assets.map((asset) => fc.constant({ asset }))), placed, look)
      .map(([is, at, more]) => ({ ...is, ...at, ...more })),
    group: fc
      .tuple(fc.dictionary(fc.constantFrom("a", "b", "c"), tie("any"), { minKeys: 1, maxKeys: 3 }), placed, look)
      .map(([group, at, more]) => ({ group, ...at, ...more })),
    any: fc.oneof({ maxDepth: 2 }, tie("one"), tie("group")),
  })).any as fc.Arbitrary<Record<string, unknown>>;
const library = fc.tuple(thing([]), thing(["lib/one"]), thing(["lib/one", "lib/two"])).map(
  (all) =>
    new Map<string, AssetInfo>([
      model("lib/m1"),
      model("lib/m2"),
      ...all.map((o, i) => {
        const { position: _p, yaw: _y, rotation: _r, ...rest } = o;
        return madeOf(["lib/one", "lib/two", "lib/three"][i], rest);
      }),
    ]),
);
const patch: fc.Arbitrary<Patch> = fc.oneof(
  placed as fc.Arbitrary<Patch>,
  look as fc.Arbitrary<Patch>,
  fc.constantFrom<Patch>(
    null,
    { joint: null },
    { color: null },
    { asset: "lib/m1" },
    { asset: "lib/one" },
    { yaw: null },
  ),
);
const pathsIn = (o: WorldObject): string[] =>
  Object.entries(o.group ?? {}).flatMap(([name, it]) => [name, ...pathsIn(it).map((path) => `${name}/${path}`)]);
/** What the World Editor does to a thing or a part of one. */
const edit: fc.Arbitrary<(o: WorldObject) => WorldObject | undefined> = fc.oneof(
  placed.map((at) => ({ yaw: _yaw, rotation: _rotation, autoZ: _autoZ, ...o }: WorldObject): WorldObject => {
    const [x, y, z] = at.position as number[];
    return { ...o, ...at, position: [x, y, z ?? 0], ...(z === undefined ? { autoZ: true } : {}) };
  }),
  look.map((more) => (o: WorldObject) => ({ ...o, ...more }) as WorldObject),
  fc.constant(({ color: _color, ...o }: WorldObject) => o),
  fc.constant(({ joint: _joint, ...o }: WorldObject) => o),
  joint.map((more) => (o: WorldObject) => ({ ...o, joint: { ...o.joint, ...more } }) as WorldObject),
  fc.constant((o: WorldObject): WorldObject => (o.box ? { ...o, box: [1, 2, 3] } : o)),
  fc.constant(() => undefined),
);

test("what is changed of an asset or of its parts is written as what is different, and comes to just that", async () => {
  const some = fc.record({
    assets: library,
    at: placed,
    own: look,
    parts: fc.array(fc.tuple(fc.nat(), patch), { maxLength: 4 }),
    edits: fc.array(fc.tuple(fc.nat(), edit), { minLength: 1, maxLength: 3 }),
    inGroup: fc.boolean(),
  });
  let [kept, tried] = [0, 0];
  await check(
    some,
    ({ assets, at, own, parts, edits, inGroup }) => {
      const plain = objectOf({ asset: "lib/three", ...at });
      const flawed = assetProblems(world({ objects: { it: { asset: "lib/three", ...at } } }), assets).length > 0;
      fc.pre(!flawed);
      const names = pathsIn(writtenOut(plain, assets));
      const said = names.length ? parts.map(([i, it]) => [names[i % names.length], it] as const) : [];
      const entry = { asset: "lib/three", ...at, ...own, ...(said.length ? { parts: Object.fromEntries(said) } : {}) };
      const o = objectOf(inGroup ? { group: { in: entry, beside: { box: [1, 1, 1] } }, position: [0, 0] } : entry);
      const was = writtenOut(o, assets);
      assert.equal(entryFor(o, was, assets), o);

      let is = was;
      for (const [i, change] of edits) {
        const all = ["", ...pathsIn(is)].filter((path) => !inGroup || path.startsWith("in/"));
        if (!all.length) continue;
        const path = ["it", all[i % all.length]].filter(Boolean).join("/");
        const next = change(objectAt({ it: is }, path) as WorldObject);
        if (next) is = withObjectAt(is, path, next);
        else if (path !== "it" && path !== "it/in") {
          const [on, name] = [path.slice(0, path.lastIndexOf("/")), path.slice(path.lastIndexOf("/") + 1)];
          const { group, ...rest } = objectAt({ it: is }, on) as WorldObject;
          const { [name]: _gone, ...others } = group ?? {};
          is = withObjectAt(is, on, { ...rest, group: others });
        }
      }
      try {
        checkObject(forYaml(is), "it", { top: true, whole: true });
      } catch {
        return; // no one can write that
      }
      tried++;
      const next = entryFor(o, is, assets);
      assert.ok(same(writtenOut(next, assets), is), JSON.stringify([forYaml(o), forYaml(is), forYaml(next)], null, 1));
      const written = inGroup ? next.group?.in : next;
      if (written?.asset === "lib/three") kept++;
      const again = checkWorld({ fw_world: 1, objects: { it: forYaml(next) } }, "/tmp/w/world.yaml").objects.it;
      assert.ok(same(again, next), "it can be read again");
    },
    3000,
  );
  assert.ok(tried > 1500, `${tried} tried`);
  assert.ok(kept > 0.99 * tried, `${kept} of ${tried} are still that asset`);
});

test("what is at a path of a thing: which asset, and what that says of it whatever is said here", () => {
  const door = { joint: { start: -20 }, color: [0, 0, 1] };
  const o = objectOf({ asset: "lib/kitchen", position: [1, 1], scale: [2, 2, 2], parts: { "left/door": door } });
  const at = (path: string) => assetAt(o, path, assets);
  assert.deepEqual(["it", "it/left", "it/left/door", "it/left/door/leaf", "it/no"].map(at), [
    "lib/kitchen",
    "lib/cabinet",
    undefined, // a group of the cabinet's
    "lib/cabinet/parts/door",
    undefined,
  ]);
  const said = (path: string) => byAssets(o, path, assets);
  assert.deepEqual(Object.keys(said("it") ?? {}), ["group"]); // where it is and how large says the world
  assert.deepEqual([said("it/left/door")?.color, said("it/left/door")?.joint], [undefined, hinge]);
  assert.equal(said("it/right/door")?.joint?.start, -20); // the kitchen's own
  // in a group the same, for as much of it as an asset says
  const group = objectOf({ group: { a: { asset: "lib/kitchen" }, b: { box: [1, 1, 1] } }, position: [0, 0] });
  assert.equal(assetAt(group, "it/a/left", assets), "lib/cabinet");
  assert.equal(byAssets(group, "it/a/left/door", assets)?.joint?.type, "hinge");
  assert.deepEqual([byAssets(group, "it", assets), byAssets(group, "it/b", assets)], [undefined, undefined]);
  assert.equal(assetAt(group, "it/b", assets), undefined);
});

test("a thing or a part becomes another asset: what can still be said of it is, what was said of the parts is not", () => {
  const o = objectOf({
    asset: "lib/kitchen",
    position: [1, 1],
    yaw: 30,
    parts: { left: { position: [-1, 0] }, "left/door": { mass: 3 }, "right/door": { mass: 4 } },
  });
  const swap = (path: string, ref: string, of = o): unknown => {
    const { position: _position, autoZ: _autoZ, yaw: _yaw, ...rest } = withAsset(of, path, ref, assets);
    return rest;
  };
  assert.deepEqual(swap("it/left", "lib/chair"), {
    asset: "lib/kitchen",
    parts: { "right/door": { mass: 4 }, left: { asset: "lib/chair", position: [-1, 0] } },
  });
  assert.deepEqual(swap("it", "lib/chair"), { asset: "lib/chair" });
  // what it was by itself is said by its asset already
  const other = withAsset(o, "it/left", "lib/chair", assets);
  assert.deepEqual(swap("it/left", "lib/cabinet", other), {
    asset: "lib/kitchen",
    parts: { "right/door": { mass: 4 }, left: { position: [-1, 0] } },
  });
  // openings are for a box: a chair can have none
  const wall = objectOf({ asset: "lib/wall", position: [0, 0], color: [1, 0, 0], openings: { door: null } });
  assert.deepEqual(swap("it", "lib/chair", wall), { asset: "lib/chair" });
  const plain = objectOf({ asset: "lib/wall", position: [0, 0], color: [1, 0, 0] });
  assert.deepEqual(swap("it", "lib/chair", plain), { asset: "lib/chair", color: [1, 0, 0] });
  const group = objectOf({ group: { a: { asset: "lib/chair", position: [1, 0] } }, position: [0, 0] });
  assert.deepEqual(swap("it/a", "lib/cabinet", group), {
    group: { a: { asset: "lib/cabinet", position: [1, 0, 0], autoZ: true } },
  });
});

test("what cannot be is said where it is written, not where it would be", () => {
  const o = objectOf({ asset: "lib/kitchen", position: [1, 1] });
  const is = writtenOut(o, assets);
  const door = objectAt({ it: is }, "it/left/door") as WorldObject;
  const wrong = { ...door, joint: { ...door.joint, range: [30, 0] } } as WorldObject;
  const next = entryFor(o, withObjectAt(is, "it/left/door", wrong), assets);
  assert.deepEqual(next.parts, { "left/door": { joint: { range: [30, 0] } } });
  // and the World Editor does not do that: the world stays as it was
  const scene = { objects: { it: o }, layout: {}, robots: {}, views: {} };
  const tree = new SceneTree(structuredClone(scene), assets);
  const edit = (entry: WorldObject) =>
    tree.make({ type: "update", ref: { kind: "object", name: "it" }, entry, stays: "none" });
  assert.throws(() => edit(next), /objects\.it\.parts\.left\/door\.joint\.range must be \[lowest, highest\]/);
  assert.throws(() => edit(objectOf({ asset: "lib/kitchen", position: [1, 1], parts: { no: {} } })), /no such part/);
  // what was wrong before can be left so, and all else of it be changed
  const broken = objectOf({ asset: "lib/kitchen", position: [1, 1], parts: { no: { mass: 1 } } });
  const other = new SceneTree({ ...scene, objects: { it: broken } }, assets);
  const moved: WorldObject = { ...broken, position: [2, 2, 0] };
  other.make({ type: "update", ref: { kind: "object", name: "it" }, entry: moved, stays: "none" });
  assert.deepEqual(other.scene.objects.it.position, [2, 2, 0]);
});

test("what a group is given holds for all in it but for what has its own, and what its asset says of the parts too", () => {
  const o = objectOf({
    asset: "lib/cabinet",
    position: [0, 0],
    color: [0, 1, 0],
    collision: "none",
    parts: { "door/handle": { collision: "box" } },
  });
  const { objects } = expandWorld(world({ objects: { it: forYaml(o) } }), assets);
  const seen = (path: string) => {
    const { color, collision } = objectAt(objects, path) as WorldObject;
    return [color, collision];
  };
  assert.deepEqual(seen("it/frame"), [[0, 1, 0], "none"]);
  assert.deepEqual(seen("it/door/leaf"), [[1, 1, 1], "none"]);
  assert.deepEqual(seen("it/door/handle"), [[0, 1, 0], "box"]);
  assert.deepEqual(saidAround({ it: writtenOut(o, assets) }, "it/door/handle"), {
    color: [0, 1, 0],
    collision: "none",
  });
  assert.deepEqual(saidAround({ it: writtenOut(o, assets) }, "it"), {});
});

test("whether it floats, or goes into something, is asked of an asset, not of what it is made of", () => {
  const lamp = { group: { foot: { asset: "lib/chair" }, shade: { asset: "lib/chair", position: [1, 0, 1.5] } } };
  const pile = { group: { a: { group: { x: { asset: "lib/chair" } } }, b: { asset: "lib/chair" } } };
  const [ref, hood] = madeOf("lib/hood", lamp);
  const all = new Map([...assets, madeOf("lib/lamp", lamp), madeOf("lib/pile", pile), [ref, hood] as const]);
  hood.placement = "wall";
  const found = (objects: Record<string, unknown>, layout = {}) => {
    const w = world({ objects, layout });
    const expanded = expandWorld(w, all);
    const wholes = wholesOf(w, expanded, all);
    const rows = new Set(Object.keys(layout));
    return lintWorld(expanded, all, { rows, wholes }).map((d) => `${d.code} ${d.objects.join(" ")}`);
  };
  const at = (asset: string, ...position: number[]) => ({ asset: `lib/${asset}`, position });
  assert.deepEqual(found({ it: { ...lamp, position: [0, 0] } }), ["floating it/shade"]); // that is this world's own
  assert.deepEqual(found({ it: at("lamp", 0, 0) }), []);
  assert.deepEqual(found({ it: at("lamp", 0, 0, 0.4) }), ["floating it"]);
  assert.deepEqual(found({ it: at("lamp", 0, 0, -0.4) }), ["sunk it"]);
  assert.deepEqual(found({ it: at("hood", 0, 0, 0.4) }), []); // it hangs
  assert.deepEqual(found({ it: at("lamp", 0, 0), on: { ...at("lamp", 0, 0), parent: "it" } }), []);
  assert.deepEqual(found({ room: { group: { it: at("lamp", 0, 0, 1) }, position: [0, 0] } }), ["floating room/it"]);
  const row = { grid: { origin: [0, 0], count: [2, 1], step: [3, 3], asset: "lib/lamp" }, position: [0, 0, 1] };
  assert.deepEqual(found({}, { row }), ["floating row/r1_c1", "floating row/r1_c2"]);

  assert.deepEqual(found({ it: { ...pile, position: [0, 0] } }), ["overlap it/a/x it/b"]);
  assert.deepEqual(found({ it: at("pile", 0, 0) }), []);
  assert.deepEqual(found({ it: at("pile", 0, 0), chair: at("chair", 0.1, 0) }), [
    "overlap it/a/x chair",
    "overlap it/b chair",
  ]);
  const near = { grid: { origin: [0, 0], count: [2, 1], step: [0.3, 3], asset: "lib/pile" } };
  assert.equal(found({}, { near }).length, 4); // one in the other
});

test("what is repeated is what its asset is made of", () => {
  const spec = { asset: "lib/wall", path: [[0, 0], [8, 0]], stretch: true } as AlongSpec; // prettier-ignore
  assert.deepEqual(repeating(spec, assets).object?.box, [4, 0.1, 2.5]);
  assert.deepEqual(repeating({ ...spec, asset: "lib/chair" }, assets).object?.asset, "lib/chair");
});
