// Things of a world as one object, for an asset: whatever they are and however they hang together, they stand, move,
// touch and weigh in that as they did in the world.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { asOne } from "../src/editor/as_one";
import { SceneTree } from "../src/editor/scene_tree";
import { objectAt } from "../src/shared/assembly";
import { compose, HERE, type Pose, relative, rotate, type Turn } from "../src/shared/pose";
import type { AssetInfo, Vec3, WorldObject, WrittenObject } from "../src/shared/types";
import { type EditorSceneState, same, type ThingRef } from "../src/shared/webview_protocol";
import { expandWorld, framesOf } from "../src/world/layout_expand";
import { checkObject } from "../src/world/object_schema";
import { checkWorld } from "../src/world/schema";
import { wire } from "../src/world/wire";
import { forYaml } from "../src/world/written";
import { inPython } from "./python";

const HINGE = { type: "hinge", at: [-0.3, 0, 0], damping: 0.01 } as const;
const assets = new Map<string, AssetInfo>([
  ["lib/desk", { bbox: [1.5, 0.8, 1.1], placement: "floor", surfaceHeight: 0.75, static: true }],
  ["lib/mug", { bbox: [0.1, 0.1, 0.12], placement: "on_top", static: false }],
  ["lib/rug", { bbox: [2, 1, 0.02], placement: "ground", layer: 1, static: true }],
  [
    "lib/cabinet",
    {
      object: {
        group: {
          frame: { asset: "lib/desk" },
          door: { box: [0.6, 0.02, 0.7], position: [0, -0.4, 0.4], joint: { ...HINGE, at: [-0.3, 0, 0] } },
        },
      },
    },
  ],
]);

const sceneOf = (d: Record<string, unknown>): EditorSceneState => {
  const { objects, robots, views, layout = {} } = checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
  return { objects, robots, views, layout };
};
const refOf = (scene: EditorSceneState, name: string): ThingRef => ({
  kind: name in scene.layout ? "layout" : name in scene.robots ? "robot" : name in scene.views ? "view" : "object",
  name,
});

/** The object that the named things of a world are together, as asset.yaml says it, and what is no part of it. */
function together(d: Record<string, unknown>, ...names: string[]): { object: WrittenObject; left: string[] } {
  const scene = sceneOf(d);
  const refs = names.map((name) => refOf(scene, name));
  const { object, left } = asOne(new SceneTree(scene, assets), refs, assets);
  const { position, ...rest } = forYaml(object);
  assert.deepEqual(position, [0, 0, 0]);
  return { object: rest, left: left.map(({ kind, name }) => `${kind} ${name}`) };
}

const BOX = { box: [1, 1, 1] };
const WALL = {
  box: [4, 0.1, 2.5],
  position: [2, 1, 1.25],
  yaw: 90,
  openings: { door: { size: [0.9, 2.1], at: [1, -0.2] } },
};
const LEAF = { box: [0.88, 0.04, 2.08], position: [0, 0], parent: "wall/door", joint: HINGE };

test("what hangs on another is in one group with it, whatever has that as its frame, and what stands there beside it", () => {
  const { position: _position, yaw: _yaw, ...wall } = WALL;
  const objects = {
    knob: { sphere: { radius: 0.03 }, position: [0.4, -0.05, 0], parent: "leaf" },
    wall: { ...WALL, locked: true },
    leaf: LEAF,
  };
  const doorway = {
    wall: { ...wall, position: [0, 0, 1.25] },
    leaf: {
      position: [1, 0, 1.04],
      joint: HINGE,
      group: {
        leaf: { box: LEAF.box, position: [0, 0, 0] },
        knob: { sphere: { radius: 0.03 }, position: [0.4, -0.05, 0] },
      },
    },
  };
  assert.deepEqual(together({ objects }, "wall"), { object: { group: doorway }, left: [] });
  assert.deepEqual(together({ objects }, "knob", "wall", "leaf").object, { group: doorway }, "each once");

  // a picture on that wall is not what the door hangs on: it stays a thing of its own, which the door can touch
  const picture = { box: [0.5, 0.02, 0.4], position: [-1, -0.06, 0.2], parent: "wall" };
  const more = together(
    {
      objects: { ...objects, picture },
      robots: { r1: { robot: "rover", position: [0, 0, 0], parent: "wall" } },
      views: { close: { position: [0, -2, 0], look_at: [0, 0, 0], parent: "leaf" } },
    },
    "wall",
  );
  const { parent: _parent, ...hung } = picture;
  assert.deepEqual(more, {
    object: {
      group: {
        wall: {
          position: [0, 0, 1.25],
          group: {
            wall: { ...wall, position: [0, 0, 0] },
            leaf: { ...doorway.leaf, position: [1, 0, -0.21] },
          },
        },
        picture: { ...hung, position: [-1, -0.06, 1.45] },
      },
    },
    left: ["view close", "robot r1"],
  });
});

test("one thing by itself stays what it is, wherever it was and in whatever frame", () => {
  const { position: _position, yaw: _yaw, ...wall } = WALL;
  const objects = {
    wall: { box: WALL.box, position: [2, 1, 1], openings: WALL.openings },
    leaf: LEAF,
    desk: { asset: "lib/desk", position: [1, 0.2], parent: "leaf", scale: [1, 1, 2], color: [1, 0, 0], locked: true },
    cup: { asset: "lib/mug", position: [0, 0], on: "wall" },
    cab: { asset: "lib/cabinet", position: [3, 4], parts: { door: { joint: { start: 20 } } } },
    ramp: { ...BOX, position: [0, 0, 1], rotation: [0, 30, 90] },
  };
  const of = (name: string) => together({ objects }, name).object;
  assert.deepEqual(together({ objects: { wall: WALL } }, "wall").object, wall);
  assert.deepEqual(of("desk"), { asset: "lib/desk", scale: [1, 1, 2], color: [1, 0, 0] });
  assert.deepEqual(of("cup"), { asset: "lib/mug" });
  assert.deepEqual(of("cab"), {
    group: {
      frame: { asset: "lib/desk", position: [0, 0, 0] },
      door: { box: [0.6, 0.02, 0.7], position: [0, -0.4, 0.4], joint: { ...HINGE, start: 20 } },
    },
  });
  // an asset says nothing of how it leans: that is for what is in it
  const [ramp] = Object.values(of("ramp").group ?? {});
  assert.deepEqual([ramp.rotation, ramp.box], [[0, 30, 0], BOX.box]);
});

test("what is one with a group is not what that says of its parts", () => {
  const cart = {
    group: { bed: BOX, rail: BOX },
    position: [0, 0, 1],
    static: false,
    scale: [2, 2, 2],
    color: [1, 0, 0],
  };
  const lamp = { ...BOX, parent: "cart/bed", position: [0, 0, 2] };
  const bed = { ...BOX, scale: [2, 2, 2], color: [1, 0, 0] };
  assert.deepEqual(together({ objects: { cart, lamp } }, "cart").object, {
    static: false,
    group: {
      bed: {
        position: [0, 0, 0],
        group: { bed: { ...bed, position: [0, 0, 0] }, lamp: { ...BOX, position: [0, 0, 2] } },
      },
      rail: { ...bed, position: [0, 0, 0] },
    },
  });
  // what it weighs is without what it holds
  const { scale: _scale, color: _color, ...plain } = cart;
  const weighed = together({ objects: { cart: { ...plain, mass: 5 }, lamp, cup: { ...lamp, static: false } } }, "cart");
  assert.deepEqual(weighed.object, {
    group: {
      cart: {
        static: false,
        position: [0, 0, 0],
        group: {
          cart: {
            mass: 5,
            group: { bed: { ...BOX, position: [0, 0, 0] }, rail: { ...BOX, position: [0, 0, 0] } },
            position: [0, 0, 0],
          },
          lamp: { ...BOX, position: [0, 0, 2] },
        },
      },
      cup: { ...BOX, static: false, position: [0, 0, 2] }, // and what is free is no part of it
    },
  });
});

test("things that are taken together stand as they did, on the lowest of them, about their middle", () => {
  const objects = {
    table: { box: [2, 1, 0.1], position: [4, 1, 0.75] },
    leg: { cylinder: { radius: 0.05, height: 0.7 }, position: [0.8, 0, -0.4], parent: "table" },
    door: { ...BOX, position: [7, 1, 0.5], joint: HINGE },
  };
  const { object } = together({ objects, robots: { r1: { robot: "rover" } } }, "table", "door", "r1");
  assert.deepEqual(object.group?.table.group?.table.position, [0, 0, 0]);
  assert.deepEqual(object.group?.table.position, [-1.25, 0, 0.75]);
  // it hangs on nothing but the world: not on the table now
  assert.deepEqual(object.group?.door, {
    position: [1.75, 0, 0.5],
    group: { door: { ...BOX, position: [0, 0, 0], joint: HINGE } },
  });
  assert.throws(() => together({ robots: { r1: { robot: "rover" } } }, "r1"), /made of objects or layout entries/);
  const wrong = { cab: { asset: "lib/cabinet", parts: { lid: { mass: 3 } } } };
  assert.throws(() => together({ objects: wrong }, "cab"), /objects\.cab\.parts\.lid: lib\/cabinet has no such part/);
});

// ------------------------------------------------------------------------------------------------------- any things

const cm = (n: number) => fc.integer({ min: -n, max: n }).map((v) => v / 100);
const at = fc.tuple(cm(300), cm(300), cm(300));
const size = fc.integer({ min: 1, max: 20 }).map((v) => v / 10);
const factor = fc.constantFrom(0.5, 1, 2);
const turn: fc.Arbitrary<Turn> = fc.oneof(
  fc.record({ yaw: fc.integer({ min: -180, max: 180 }) }),
  fc.record({
    rotation: fc.tuple(...[180, 80, 180].map((n) => fc.integer({ min: -n, max: n }))) as fc.Arbitrary<Vec3>,
  }),
  fc.constant({}),
);
const some = <T extends object>(of: fc.Arbitrary<T>) => fc.oneof(fc.constant({}), of);
const color = fc.record({ color: fc.tuple(factor, factor, factor).map((c) => c.map((v) => v / 2) as Vec3) });
const collision = fc.record({ collision: fc.constantFrom("none" as const, "box" as const) });
const joint = fc.record({
  type: fc.constantFrom("hinge" as const, "slide" as const),
  axis: fc.constantFrom<Vec3>([0, 0, 1], [1, 0, 0], [0, 1, 1]),
  start: fc.constantFrom(0, 0.4, 60),
});
const how = fc.oneof(
  { weight: 3, arbitrary: fc.constant({}) },
  { weight: 2, arbitrary: fc.constantFrom({ static: false }, { static: true }) },
  { weight: 2, arbitrary: joint.chain((j) => at.map((at) => ({ joint: { ...j, at } }))) },
  { weight: 1, arbitrary: joint.map((joint) => ({ joint })) },
);
const put = fc
  .tuple(
    at,
    turn,
    some(fc.constant({ autoZ: true })),
    some(fc.record({ scale: fc.tuple(factor, factor, factor) })),
    how,
  )
  .map(([position, ...more]) => Object.assign({ position }, ...more) as WorldObject);
const leaf = fc
  .tuple(
    fc.oneof(
      fc.record({ box: fc.tuple(size, size, size) }),
      fc.constant({ box: [2, 0.1, 1.5] as Vec3, openings: { door: { size: [1, 0.5] as [number, number] } } }),
      fc.record({ cylinder: fc.record({ radius: size, height: size }) }),
      fc.record({ sphere: fc.record({ radius: size }) }),
      fc.record({ asset: fc.constantFrom("lib/desk", "lib/mug", "lib/rug") }),
    ),
    put,
    some(color),
    some(collision),
  )
  .map(([shape, ...more]): WorldObject => Object.assign({}, shape, ...more) as WorldObject);
const groupOf = (part: fc.Arbitrary<WorldObject>) =>
  fc
    .tuple(fc.record({ a: leaf, b: part }), put, some(color), some(collision), some(fc.constant({ mass: 7 })))
    .map(([group, ...more]): WorldObject => Object.assign({ group }, ...more) as WorldObject);
const thing = fc.oneof(
  leaf,
  groupOf(leaf),
  groupOf(groupOf(leaf)),
  put.map(({ scale: _scale, joint: _joint, ...o }): WorldObject => ({ ...o, asset: "lib/cabinet" })),
);
const NAMES = ["a", "b", "c", "d", "e", "f"];

const pathsIn = (o: WorldObject, path: string): string[] => [
  path,
  ...(o.openings ? [`${path}/door`] : o.asset === "lib/cabinet" ? [`${path}/door`, `${path}/frame`] : []),
  ...Object.entries(o.group ?? {}).flatMap(([name, part]) => pathsIn(part, `${path}/${name}`)),
];
/** Things in one another's frames, however deep, and which of them are taken. */
const scene = fc
  .record({
    objects: fc.array(fc.tuple(thing, fc.option(fc.nat(), { nil: undefined })), {
      minLength: 1,
      maxLength: NAMES.length,
    }),
    row: some(fc.tuple(at, turn).map(([position, turn]) => ({ row: { position, ...turn } }))),
    taken: fc.array(fc.nat(), { minLength: 1, maxLength: 3 }),
  })
  .map(({ objects, row, taken }) => {
    const path = [[1, 1], [4, 1], [4, 3]] as [number, number][]; // prettier-ignore
    const along = { path, every: 2, object: { box: [1, 0.2, 1] as Vec3, position: [0, 0, 0.5] as Vec3 } };
    const all: EditorSceneState = { objects: {}, robots: {}, views: {}, layout: {} };
    const paths: string[] = [];
    if ("row" in row) {
      all.layout.row = { along, ...row.row };
      paths.push("row", "row/n1");
    }
    objects.forEach(([o, up], i) => {
      const parent = up === undefined ? undefined : paths[up % (paths.length + 1)];
      all.objects[NAMES[i]] = { ...structuredClone(o), ...(parent ? { parent } : {}) };
      paths.push(...pathsIn(o, NAMES[i]));
    });
    const names = [...Object.keys(all.objects), ...Object.keys(all.layout)];
    return { all, refs: taken.map((n) => refOf(all, names[n % names.length])) };
  });

/** Changes each object of a scene that is no group, and those of an asset by its `parts`, to be told from all others by
 * `mark`; and each joint by its friction. */
function marked(scene: EditorSceneState, mark: (n: number) => Partial<WorldObject>): EditorSceneState {
  let n = 0;
  const walk = (o: WorldObject): WorldObject => {
    const joint = o.joint ? { joint: { ...o.joint, friction: ++n } } : {};
    if (o.group)
      return { ...o, ...joint, group: Object.fromEntries(Object.entries(o.group).map(([k, v]) => [k, walk(v)])) };
    if (o.asset !== "lib/cabinet") return { ...o, ...joint, ...mark(++n) };
    return { ...o, parts: { frame: { ...mark(++n) }, door: { ...mark(++n), joint: { friction: ++n } } } };
  };
  const { objects, layout } = structuredClone(scene);
  for (const [name, o] of Object.entries(objects)) objects[name] = walk(o);
  for (const e of Object.values(layout)) if ("along" in e && e.along.object) e.along.object = walk(e.along.object);
  return { ...scene, objects, layout };
}

interface Seen {
  pose: Pose;
  size: Vec3;
  says: unknown;
  moves: boolean;
  /** With what it does not collide, and what weighs together with it. */
  mechanism: string;
  weighed?: string;
}

/** All that is no group in a scene, by the mass that it is marked with, and its joints by their friction. */
function seen(scene: EditorSceneState) {
  const frames = framesOf({ ...scene, file: "world.yaml" }, assets);
  const [parts, joints] = [new Map<string, Seen>(), new Map<number, object>()];
  /** The outermost group of what is one piece with a part that says what that weighs. */
  const weighed = (path: string): string | undefined => {
    const steps = path.split("/").map((_, i, names) => names.slice(0, i + 1).join("/"));
    const is = steps.map((step) => objectAt(frames.things, step)!);
    const held = frames.things[steps[0]].parent !== undefined && frames.isHeld(steps[0]);
    const free = held ? -1 : is.findIndex((o) => o.joint ?? frames.isFree(o));
    const body = Math.max(0, free, is.map((o) => !!o.joint).lastIndexOf(true));
    return steps.find((_, i) => i >= body && is[i].group && is[i].mass !== undefined);
  };
  for (const name of Object.keys(frames.things)) {
    const { parts: all, joints: its, frames: at } = frames.assembly(name);
    const seenOf = new Map<number, number>();
    for (const { name: path, pose, size, spec } of all) {
      const { mass = 0, color, collision } = spec;
      const i = seenOf.get(mass) ?? 0; // of a box with openings the pieces, of a row its items
      seenOf.set(mass, i + 1);
      parts.set(`${mass}.${i}`, {
        ...{ pose, size, says: { color, collision }, moves: frames.moves(path) },
        ...{ mechanism: frames.mechanism(path), weighed: frames.moves(path) ? weighed(path) : undefined },
      });
    }
    for (const { name: path, spec, start, at: point } of its) {
      const { at: _at, axis = [0, 0, 1], friction = 0, ...rest } = spec;
      joints.set(friction, {
        ...rest,
        start,
        axis: rotate(at[path].q, axis),
        ...(rest.type === "hinge" ? { point } : {}),
      });
    }
  }
  return { parts, joints };
}

/** What is taken of a scene, alone in the world. */
function only(scene: EditorSceneState, refs: ThingRef[]): EditorSceneState {
  const tree = new SceneTree(structuredClone(scene), assets);
  const tops = tree.outermost(refs);
  const taken = tops.flatMap((ref) => tree.withChildren(ref));
  tree.hang(tops);
  tree.remove(tree.all().filter((ref) => !taken.some((it) => same(it, ref))));
  return tree.scene;
}
const asWorld = (o: WorldObject): EditorSceneState => ({ objects: { it: o }, layout: {}, robots: {}, views: {} });
const near = (is: number[], should: number[], what: string) =>
  assert.ok(
    is.length === should.length && is.every((v, i) => Math.abs(v - should[i]) < 2e-3),
    `${what}: ${JSON.stringify(is)} is not ${JSON.stringify(should)}`,
  );
const check = <T>(of: fc.Arbitrary<T>, holds: (one: T) => void, numRuns = 1500) =>
  fc.assert(fc.property(of, holds), { numRuns, seed: 11 });

test("any things stand, move and touch in an asset as they did in the world", async () => {
  await check(scene, ({ all, refs }) => {
    const before = marked(all, (n) => ({ mass: n / 8 }));
    const tree = new SceneTree(structuredClone(before), assets);
    const { object } = asOne(tree, refs, assets);
    assert.deepEqual(tree.scene, before, "the world stays as it is");
    const { position: _position, ...written } = JSON.parse(JSON.stringify(forYaml(object))) as WrittenObject;
    const after = seen(asWorld(checkObject(written, "object", { top: true })));
    const [was, alone] = [seen(before), seen(only(before, refs))];
    assert.deepEqual([...after.parts.keys()].sort(), [...alone.parts.keys()].sort());
    assert.deepEqual([...after.joints.keys()].sort(), [...alone.joints.keys()].sort());

    // all of it is where it was, but for one way that all of it was taken, along the ground
    const [[first, { pose }]] = after.parts;
    const way = compose(was.parts.get(first)!.pose, relative(pose, HERE));
    near(rotate(way.q, [0, 0, 1]), [0, 0, 1], "upright");
    const there = (of: Pose) =>
      [compose(way, of)].flatMap(({ p, q }) => [...p, ...rotate(q, [1, 0, 0]), ...rotate(q, [0, 0, 1])]);
    const here = ({ p, q }: Pose) => [...p, ...rotate(q, [1, 0, 0]), ...rotate(q, [0, 0, 1])];
    for (const [mark, part] of after.parts) {
      const [it, by] = [was.parts.get(mark)!, alone.parts.get(mark)!];
      near(there(part.pose), here(it.pose), `${mark} is there`);
      near(part.size, it.size, `${mark} is as large`);
      assert.deepEqual([part.says, part.moves], [by.says, by.moves], mark);
    }
    for (const [mark, joint] of after.joints as Map<number, { axis: Vec3; point?: Vec3 }>) {
      const { axis, point, ...rest } = alone.joints.get(mark) as typeof joint;
      const { axis: own, point: its, ...said } = joint;
      assert.deepEqual(said, rest);
      const { axis: _axis, point: at } = was.joints.get(mark) as typeof joint;
      near(rotate(way.q, own), axis, `the axis of ${mark}`);
      if (its && at && point) near(compose(way, { p: its, q: HERE.q }).p, at, `the pivot of ${mark}`);
    }

    // and what goes together and what touches is as with them alone, whatever they were in the frame of
    const marks = [...after.parts.keys()];
    const pairs = marks.flatMap((a, i) => marks.slice(i + 1).map((b) => [a, b] as const));
    for (const [a, b] of pairs) {
      const [one, other] = [a, b].map((mark) => after.parts.get(mark)!);
      if (!one.moves && !other.moves) continue;
      for (const key of ["mechanism", "weighed"] as const) {
        const alike = (its: Map<string, Seen>) => {
          const [x, y] = [a, b].map((mark) => its.get(mark)![key]);
          return x !== undefined && x === y;
        };
        assert.equal(alike(after.parts), alike(alone.parts), `${key} of ${a} and ${b}`);
      }
    }
  });
});

test("the world server makes the same bodies of an asset as of the things that it was made of", async () => {
  /** As it is told of a scene, with each object that is no group to be told by its colour. */
  const sent = (scene: EditorSceneState) => {
    const world = checkWorld({ fw_world: 1 }, "/tmp/w/world.yaml");
    const model = (ref: string) => ({ file: `/${ref}`, static: assets.get(ref)?.static });
    return wire(expandWorld({ ...world, ...scene }, assets), String, model).objects;
  };
  const docs = (await fc.sample(scene, { numRuns: 1500, seed: 3 })).map(({ all, refs }) => {
    const before = marked(all, (n) => ({ color: [n / 1000, 0, 0] }));
    const { object } = asOne(new SceneTree(structuredClone(before), assets), refs, assets);
    return [sent(only(before, refs)), sent(asWorld(object))];
  });
  const made = inPython<{ alike: boolean; moving: number; weighed: number; was: unknown; is: unknown }>(
    `from fw_world.core.bodies import assemble
from fw_world.world_schema import object_spec
def bodies(objects):
    roots = assemble({name: object_spec(name, o) for name, o in objects.items()})
    trees = [list(root.tree()) for root in roots]
    marks = lambda some: sorted(round(1000 * part.spec["color"][0]) for body in some for part in body.parts)
    kind = lambda body: "free" if body.free else [body.joint.kind, round(body.joint.friction)]
    every = [body for tree in trees for body in tree if body.moves]
    return {
        "touch": sorted(marks(tree) for tree in trees if any(body.moves for body in tree)),
        "move": sorted(([marks(b for b in every if b.carrier is body), str(kind(body))] for body in every if body.carrier is body)),
        "weigh": sorted([body.mass, marks([body])] for body in every if body.mass is not None),
    }
def judge(pair):
    was, one = map(bodies, pair)
    return {"alike": was == one, "moving": len(was["move"]), "weighed": len(was["weigh"]), "was": was, "is": one}`,
    docs,
  );
  const count = (key: "moving" | "weighed") => made.filter((it) => it[key]).length;
  assert.ok(count("moving") > 700 && count("weighed") > 300, `${count("moving")}, ${count("weighed")}: a dull choice`);
  const odd = made.map((it, i) => ({ ...it, doc: docs[i] })).filter(({ alike }) => !alike);
  odd.sort((a, b) => JSON.stringify(a.doc).length - JSON.stringify(b.doc).length);
  if (odd.length) assert.deepEqual(odd[0].is, odd[0].was, `${odd.length} differ: ${JSON.stringify(odd[0].doc)}`);
});
