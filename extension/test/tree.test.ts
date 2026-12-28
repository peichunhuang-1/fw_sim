// The one tree of a world (parents, heights) as world.yaml gives it, and what the World Editor does to it: whatever is
// moved, hung somewhere else or taken away, all that was not asked to move is where it was.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { SceneTree } from "../src/editor/scene_tree";
import { assemble, type Assembly, objectAt, sizeOf } from "../src/shared/assembly";
import {
  add,
  compose,
  headingOf,
  HERE,
  type Pose,
  poseOf,
  relative,
  rotate,
  type Turn,
  turnOf,
} from "../src/shared/pose";
import {
  DEFAULT_CAPABILITIES,
  type FollowView,
  type Vec3,
  type World,
  type WorldIR,
  type WorldObject,
  type WorldView,
} from "../src/shared/types";
import { type Holder, holderOf, pointsOf, poseOfView } from "../src/shared/views";
import { type EditorSceneState, type Placement, type ThingKind, type ThingRef } from "../src/shared/webview_protocol";
import { forYaml, layoutForYaml } from "../src/world/written";
import { expandWorld } from "../src/world/layout_expand";
import { type AssetInfo } from "../src/shared/types";
import { checkWorld } from "../src/world/schema";
import { movedObjects, objectKey, syncWorldToRunning } from "../src/world/world_sync";

const assets = new Map<string, AssetInfo>([
  ["lib/desk", { bbox: [1.5, 0.8, 1.1], placement: "floor", surfaceHeight: 0.75, static: true }],
  ["lib/mug", { bbox: [0.1, 0.1, 0.12], placement: "on_top", static: false }],
  ["lib/rug", { bbox: [2, 1, 0.02], placement: "ground", layer: 1, static: true }],
]);
const world = (d: Record<string, unknown>): World => checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
const expand = (d: Record<string, unknown>) => expandWorld(world(d), assets);
const near = (is: readonly number[], should: readonly number[], eps = 1e-6) =>
  assert.ok(
    is.length === should.length && is.every((v, i) => Math.abs(v - should[i]) < eps),
    `${JSON.stringify(is)} is not ${JSON.stringify(should)}`,
  );

test("what has a parent is given in its frame: an object, a part on a joint, a robot, a view, a layout entry", () => {
  const w = expand({
    objects: {
      mug: { box: [0.1, 0.1, 0.1], position: [0.5, 0, 1], yaw: 10, parent: "desk" }, // before what it is in
      desk: { box: [2, 1, 1], position: [3, 1, 0.5], yaw: 90 },
      door: {
        position: [0, 5, 0],
        group: {
          leaf: { box: [1, 0.04, 2], position: [0.5, 0, 1], joint: { type: "hinge", at: [-0.5, 0, 0], start: 90 } },
        },
      },
      handle: { sphere: { radius: 0.05 }, position: [0.4, 0, 0], parent: "door/leaf" },
      ramp: { box: [2, 1, 0.1], position: [0, 0, 1], rotation: [0, 30, 0] },
    },
    layout: {
      row: {
        along: {
          object: { box: [1, 1, 1] },
          path: [
            [0, 0],
            [4, 0],
          ],
          every: 2,
        },
        position: [1, 0, 0],
        yaw: 90,
        parent: "desk",
      },
    },
    robots: {
      r1: { robot: "rover", position: [1, 0, 0.5], yaw: 30, parent: "desk" },
      r2: { robot: "rover", position: [0, 0, 0], yaw: 0, parent: "ramp" },
    },
    views: {
      over: { position: [0, 0, 5], look_at: [1, 0, 0], parent: "desk" },
      peep: { position: [0, 0, 1], look_at: [0, -1, 1], parent: "handle" },
    },
  });
  near(w.objects.mug.position, [3, 1.5, 1.5]);
  assert.equal(w.objects.mug.yaw, 100);
  assert.equal(w.objects.mug.parent, undefined);
  assert.deepEqual(w.objects.handle, { sphere: { radius: 0.05 }, position: [0.4, 0, 0], parent: "door/leaf" }); // held
  near(w.robots.r1.position, [3, 2, 1]);
  assert.equal(w.robots.r1.yaw, 120);
  assert.equal(w.robots.r2.yaw, 0); // it starts upright on a ramp too
  // a view's numbers stay as they are: where its frame is, is told with them; or what that goes along with
  const over = { position: [0, 0, 5], look_at: [1, 0, 0], fov: 70 };
  assert.deepEqual(w.views.over, { ...over, frame: { position: [3, 1, 0.5], yaw: 90 } });
  assert.deepEqual(w.views.peep, { position: [0, 0, 1], look_at: [0, -1, 1], fov: 70, parent: "handle" });
  near(w.objects.row.position, [3, 2, 0.5]);
  assert.equal(w.objects.row.yaw, 180);
});

test("what is held by another thing stays in its frame, all else has its place in the world", () => {
  const box = { box: [1, 1, 1], position: [1, 0, 0] };
  const w = expand({
    objects: {
      cart: { ...box, static: false },
      lamp: { group: { foot: box, arm: { ...box, joint: { type: "hinge" } } }, position: [0, 0], parent: "cart" },
      bell: { ...box, parent: "lamp/arm" },
      cup: { ...box, static: false, parent: "cart" }, // free: it starts there
      mug: { asset: "lib/mug", position: [0.2, 0], parent: "cart" }, // its asset says that it is free
      desk: { ...box, parent: "cup" },
      shelf: { group: { board: box, box: { ...box, static: false } } },
      vase: { ...box, parent: "shelf/board" },
      tag: { ...box, parent: "shelf/box" },
      drawer: { ...box, parent: "shelf", joint: { type: "slide" } }, // its joint is on what stands still
      knob: { ...box, parent: "drawer" },
      dish: { ...box, parent: "shelf" }, // and this only stands there
    },
    layout: { room: { room: { size: [2, 2] }, parent: "cart", position: [0, 0, 3] } },
  });
  const held = Object.entries(w.objects).flatMap(([name, o]) => (o.parent ? [`${name} by ${o.parent}`] : []));
  assert.deepEqual(held.sort(), [
    "bell by lamp/arm",
    "desk by cup",
    "drawer by shelf",
    "knob by drawer",
    "lamp by cart",
    "room by cart",
    "tag by shelf/box",
  ]);
  near(w.objects.lamp.position, [0, 0, 0.5]); // the height of the cart, in its frame
  near(w.objects.cup.position, [2, 0, 0]);
  near(w.objects.room.position, [0, 0, 3]);
});

test("a height that is left out is that of what is right below, whatever it is", () => {
  const z = (objects: Record<string, unknown>, layout = {}) => {
    const w = expand({ objects, layout });
    return (name: string) => w.objects[name].position[2];
  };
  const desks = z({
    desk: { asset: "lib/desk", position: [2, 0] },
    mug: { asset: "lib/mug", position: [0.3, 0], parent: "desk" }, // on its surface, below its shelf
    crate: { box: [0.2, 0.2, 0.2], position: [0.3, 0.2], parent: "desk" },
    beside: { box: [0.2, 0.2, 0.2], position: [3, 0], parent: "desk" },
    rug: { asset: "lib/rug", position: [0, 0] },
    on: { sphere: { radius: 0.1 }, position: [2, 0], on: "desk" },
    leaning: { box: [1, 1, 1], position: [9, 0], rotation: [0, 45, 0] },
  });
  assert.deepEqual(["mug", "crate", "beside", "rug", "on"].map(desks), [0.75, 0.85, 0.1, -0.016, 0.85]);
  near([desks("leaning")], [0.707], 1e-3); // on its edge
  const steps = z(
    {
      low: { box: [1, 1, 0.4], position: [0, 0], parent: "stairs" },
      high: { box: [0.5, 0.5, 0.4], position: [1, 0], parent: "stairs" },
      higher: { box: [0.1, 0.1, 0.1], position: [0, 0], parent: "high" },
      top: { box: [0.1, 0.1, 0.1], position: [5, 5], on: "stairs" },
      deep: { box: [0.1, 0.1, 0.1], position: [-5, 0], parent: "high" },
      stairs: {
        position: [0, 0, 1],
        group: { a: { box: [1, 1, 1], position: [0, 0] }, b: { box: [1, 1, 2], position: [1, 0] } },
      },
    },
    { room: { room: { size: [4, 4], height: 2 }, position: [0, 0], parent: "stairs" } },
  );
  assert.deepEqual(["low", "high", "higher", "top"].map(steps), [2.2, 3.2, 3.45, 3.05]);
  assert.equal(steps("deep"), 3.05); // beside it, at the level it stands on
  assert.equal(steps("room"), 2);
});

test("nothing is given by itself or by what is not there, and what says so names it", () => {
  const box = { box: [1, 1, 1] };
  const objects = (o: Record<string, unknown>) => () => world({ objects: o });
  assert.throws(objects({ a: { ...box, parent: "a" } }), /objects\.a\.parent: it would be given by itself: a → a/);
  assert.throws(
    objects({ c: { ...box, parent: "a" }, a: { ...box, parent: "b" }, b: { ...box, position: [0, 0], on: "a" } }),
    /objects\.a\.parent: .*a → b → a/,
  );
  assert.throws(objects({ a: { ...box, parent: "b" } }), /objects\.a\.parent: there is no object or layout entry b/);
  assert.throws(objects({ a: { ...box, on: "b", parent: "c" }, b: box, c: box }), /objects\.a: on or parent, not both/);
  assert.throws(objects({ a: { group: { b: { ...box, parent: "c" } } }, c: box }), /objects\.a.*b: parent is for/);
  assert.throws(
    () => expand({ objects: { a: { ...box, parent: "b/c" }, b: box } }),
    /objects\.a\.parent: there is no b\/c/,
  );
  const robots = { r1: { robot: "rover", position: [0, 0, 0] } };
  assert.throws(
    () => world({ objects: { a: { ...box, parent: "r1" } }, robots }),
    /no object or layout entry r1 .*robot/,
  );
  assert.throws(
    () => world({ views: { v: { follow: "r1", parent: "a" } }, robots, objects: { a: box } }),
    /views\.v: parent is not for a view that has follow/,
  );
});

test("on a ramp a thing goes where it is put as seen from above, at the height of the ramp there", () => {
  const { objects, robots, views } = world({
    objects: {
      ramp: { box: [4, 2, 0.2], position: [1, 0, 1], rotation: [0, -20, 40] },
      crate: { box: [0.5, 0.5, 0.5], position: [0, 0], parent: "ramp" },
    },
  });
  const tree = new SceneTree({ objects, robots, views, layout: {} }, assets);
  const crate = { kind: "object", name: "crate" } as const;
  for (const [x, y] of [
    [1.5, 0.5],
    [0.2, -0.6],
    [1, 0],
  ]) {
    tree.move([{ ...crate, position: [x, y, tree.pose(crate)!.p[2]], rotation: [0, -20, 40] }], false);
    const { p } = tree.pose(crate)!;
    near(p.slice(0, 2), [x, y], 1e-3);
    // 0.35 m from the ramp's middle plane, which rises along its x
    const along = (x - 1) * Math.cos((40 * Math.PI) / 180) + y * Math.sin((40 * Math.PI) / 180);
    const slope = (20 * Math.PI) / 180;
    near([p[2]], [1 + along * Math.tan(slope) + 0.35 / Math.cos(slope)], 1e-3);
    assert.equal(objects.crate.autoZ, true);
    assert.equal(objects.crate.yaw ?? 0, 0); // turned as the ramp is
  }
});

test("a height that is worked out stays so, until another one is meant: then world.yaml has that", () => {
  const box = { box: [0.5, 0.5, 0.5] };
  const { objects, robots, views } = world({
    objects: {
      table: { box: [2, 1, 0.8], position: [0, 0] },
      stairs: {
        position: [3, 3, 0],
        group: { a: { box: [1, 1, 0.2], position: [0, 0, 0.1] }, b: { box: [1, 1, 0.4], position: [1, 0, 0.2] } },
      },
      vase: { ...box, position: [0, 0], parent: "table" },
      lamp: { ...box, position: [0.5, 0], on: "table" },
      chair: { ...box, position: [0, 0], parent: "stairs" },
      ramp: { box: [4, 2, 0.2], position: [0, -5, 1], rotation: [0, -20, 0] },
      crate: { ...box, position: [0, 0], parent: "ramp" },
      board: { box: [4, 2, 0.2], position: [0, 8, 2], rotation: [90, 0, 0] },
      magnet: { ...box, position: [0, 0], parent: "board" },
    },
  });
  const tree = new SceneTree({ objects, robots, views, layout: {} }, assets);
  const to = (name: string, by: Vec3) => {
    const ref = { kind: "object", name } as const;
    const pose = tree.pose(ref)!;
    tree.move([{ ...ref, position: add(pose.p, by), ...turnOf(pose.q, 6) }], false);
    const { p } = tree.pose(ref)!;
    return { by: add(p, [-pose.p[0], -pose.p[1], -pose.p[2]]), o: objects[name] };
  };
  // level: it stands on what is there, the next step
  const chair = to("chair", [1, 0.1, 0]);
  near(chair.by, [1, 0.1, 0.2], 1e-3);
  assert.equal(chair.o.autoZ, true);
  // up: it is there, and what stands in its frame goes along
  near(to("table", [1, 0, 0.5]).by, [1, 0, 0.5], 1e-3);
  assert.equal(objects.table.autoZ, undefined);
  assert.equal(objects.table.position[2], 0.9);
  assert.equal(objects.vase.autoZ, true);
  near(tree.pose({ kind: "object", name: "vase" })!.p, [1, 0, 1.55], 1e-3);
  const lamp = to("lamp", [0, 0, 0.1]);
  near(lamp.by, [0, 0, 0.1], 1e-3);
  assert.deepEqual([lamp.o.on, lamp.o.autoZ, lamp.o.position[2]], [undefined, undefined, 1.65]);
  // along the slope of a ramp, which is no other height there; away from the ramp, which is one
  const slope: Vec3 = [Math.cos((20 * Math.PI) / 180), 0, Math.sin((20 * Math.PI) / 180)];
  near(to("crate", slope).by, slope, 1e-3);
  assert.equal(objects.crate.autoZ, true);
  near(to("crate", [-slope[2], 0, slope[0]]).by, [-slope[2], 0, slope[0]], 1e-3);
  assert.deepEqual([objects.crate.autoZ, objects.crate.position], [undefined, [1, 0, 1.35]]);
  // level, but away from the board that it is on, which stands on its edge
  near(to("magnet", [0, -0.5, 0]).by, [0, -0.5, 0], 1e-3);
  assert.deepEqual([objects.magnet.autoZ, objects.magnet.position], [undefined, [0, 0, 0.85]]);
});

// ------------------------------------------------------------------------------------------- any world, any edit

const metres = fc.integer({ min: -400, max: 400 }).map((v) => v / 100);
const at = fc.tuple(metres, metres, metres);
const small = fc.integer({ min: 1, max: 20 }).map((v) => v / 10);
const turn: fc.Arbitrary<Turn> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ yaw: fc.integer({ min: -180, max: 180 }) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      rotation: fc.tuple(...[180, 80, 180].map((n) => fc.integer({ min: -n, max: n }))) as fc.Arbitrary<Vec3>,
    }),
  },
  { weight: 1, arbitrary: fc.constant({}) },
);
const shape: fc.Arbitrary<Partial<WorldObject>> = fc.oneof(
  fc.record({ box: fc.tuple(small, small, small) }),
  fc.record({
    box: fc.constant<Vec3>([2, 0.1, 1.5]),
    openings: fc.record({ door: fc.record({ at: fc.tuple(small, small), size: fc.tuple(small, small) }) }),
  }),
  fc.record({ cylinder: fc.record({ radius: small, height: small }) }),
  fc.record({ sphere: fc.record({ radius: small }) }),
  fc.record({ asset: fc.constantFrom("lib/desk", "lib/mug", "lib/rug") }),
  fc.record({
    group: fc.record({
      a: fc.record({ box: fc.tuple(small, small, small), position: at }),
      leaf: fc.record({
        box: fc.tuple(small, small, small),
        position: at,
        joint: fc.record({
          type: fc.constantFrom("hinge" as const, "slide" as const),
          start: fc.constantFrom(0, 0.4, 60),
        }),
      }),
    }),
  }),
);
const height = fc.constantFrom<Partial<WorldObject>>({}, {}, { autoZ: true });
const NAMES = ["a", "b", "c", "d", "e", "f"];
/** Which of those before it, or none, and whether a part of it. */
const under = fc.option(fc.record({ up: fc.nat(), part: fc.boolean() }), { nil: undefined });

/** What a view looks at, and what is up in its picture. */
const looked = fc.oneof(
  fc.record({ look_at: at }),
  fc.record({ look_at: at, up: fc.constantFrom<Vec3>([0, 1, 0], [1, 2, 3]) }),
);
/** A world with things in one another's frames, of every kind; its objects are not in the order they hang in. */
const scene: fc.Arbitrary<EditorSceneState> = fc
  .record({
    objects: fc.array(fc.tuple(shape, at, turn, height, under), { minLength: 1, maxLength: NAMES.length }),
    row: fc.option(fc.tuple(at, turn, height, under, fc.boolean()), { nil: undefined }),
    room: fc.option(fc.tuple(at, turn, height, under), { nil: undefined }),
    robot: fc.tuple(at, fc.integer({ min: -180, max: 180 }), under),
    view: fc.tuple(at, looked, under),
    chase: fc.tuple(at, looked, fc.constantFrom("yaw" as const, "full" as const, "world" as const)),
    order: fc.boolean(),
  })
  .map((r) => {
    const state: EditorSceneState = { objects: {}, robots: {}, layout: {}, views: {} };
    const paths: string[][] = [];
    const parent = (hangs: { up: number; part: boolean } | undefined) => {
      const some = hangs && paths[hangs.up % (paths.length + 1)];
      return some ? { parent: some[hangs.part ? some.length - 1 : 0] } : {};
    };
    r.objects.forEach(([o, position, turned, z, hangs], i) => {
      const entry = { ...o, position, ...turned, ...z, ...parent(hangs) };
      state.objects[NAMES[i]] = structuredClone(entry);
      paths.push([NAMES[i], ...(o.group ? [`${NAMES[i]}/leaf`] : o.openings ? [`${NAMES[i]}/door`] : [])]);
    });
    if (r.row) {
      const [position, turned, z, hangs, stretch] = r.row;
      const path: [number, number][] = [
        [1, 1],
        [4, 1],
        [4, 3],
      ];
      const object = { box: [1, 0.2, 1] as Vec3, position: [0, 0, 0.5] as Vec3 };
      const openings = { door: { at: [4, 0] as [number, number], size: [1, 0.5] as [number, number] } };
      const along = { object, path, ...(stretch ? { stretch, closed: true, openings } : { every: 2 }) };
      state.layout.row = { along, position, ...turned, ...z, ...parent(hangs) };
      paths.push(["row", stretch ? "row/door" : "row/n1"]);
    }
    if (r.room) {
      const [position, turned, z, hangs] = r.room;
      const room = {
        size: [3, 2] as [number, number],
        height: 2,
        wall: 0.1,
        at: [1, 2] as [number, number],
        yaw: 30,
        doors: [{ wall: "e" as const, at: 0, width: 0.9, height: 1.5 }],
      };
      state.layout.room = { room, position, ...turned, ...z, ...parent(hangs) };
      paths.push(["room", "room/door_e_1"]);
    }
    state.robots.r1 = { robot: "rover", position: r.robot[0], yaw: r.robot[1], ...parent(r.robot[2]) };
    state.views.v = { position: r.view[0], ...r.view[1], fov: 60, ...parent(r.view[2]) };
    const [offset, sees, mode] = r.chase;
    state.views.w = { follow: "r1", mode, offset, ...sees, fov: 60, smooth: 0 };
    if (r.order) state.objects = Object.fromEntries(Object.entries(state.objects).reverse());
    return state;
  });

const refsOf = (s: EditorSceneState): ThingRef[] =>
  (["object", "layout", "robot", "view"] as const).flatMap((kind) =>
    Object.keys(s[({ object: "objects", layout: "layout", robot: "robots", view: "views" } as const)[kind]]).map(
      (name) => ({ kind, name }),
    ),
  );
const nameOf = ({ kind, name }: { kind: ThingKind; name: string }) => `${kind} ${name}`;

/** A scene as the simulators have it, by what its world.yaml says. */
function expanded(s: EditorSceneState): World {
  const each = <T>(all: Record<string, T>, written: (entry: T) => unknown) =>
    Object.fromEntries(Object.entries(all).map(([name, entry]) => [name, written(entry)]));
  const yaml = {
    fw_world: 1,
    objects: each(s.objects, forYaml),
    layout: each(s.layout, layoutForYaml),
    robots: s.robots,
    views: s.views,
  };
  return expandWorld(checkWorld(JSON.parse(JSON.stringify(yaml)), "/tmp/w/world.yaml"), assets); // it is a world
}

/** Where all of a world is, by what the simulators are told: the solids by their parts, and the views by their two points,
 * each turned as the picture is. */
function placesOf(s: EditorSceneState): Map<string, Pose[]> {
  const w = expanded(s);
  const size = (o: WorldObject) => sizeOf(o, (model) => assets.get(model.asset ?? "")?.bbox ?? [0, 0, 0]);
  const out = new Map<string, Pose[]>();
  const assembled = (name: string): Assembly => {
    const { parent } = w.objects[name];
    return assemble(name, w.objects[name], size, parent ? assembled(parent.split("/")[0]).frames[parent] : undefined);
  };
  for (const name of Object.keys(w.objects)) {
    out.set(
      nameOf({ kind: name in s.layout ? "layout" : "object", name }),
      assembled(name).parts.map((p) => p.pose),
    );
  }
  for (const [name, r] of Object.entries(w.robots)) out.set(nameOf({ kind: "robot", name }), [poseOf(r)]);
  for (const [name, v] of Object.entries(w.views)) {
    let frame = HERE;
    if ("follow" in v) frame = ridden(poseOf(w.robots[v.follow]), v);
    else {
      if (v.parent) frame = assembled(v.parent.split("/")[0]).frames[v.parent];
      if (v.frame) frame = compose(frame, poseOf(v.frame));
    }
    const { q } = poseOfView(v);
    out.set(
      nameOf({ kind: "view", name }),
      pointsOf(v).map((p) => compose(frame, { p, q })),
    );
  }
  return out;
}

/** The frame of a view that follows a robot which is there. */
const ridden = (robot: Pose, { mode }: FollowView): Pose => (mode === "world" ? { p: robot.p, q: HERE.q } : robot);

/** 2 mm and a hundredth of a degree: what is written has 0.1 mm at best, and parts are some metres from their origins.
 * `loose`: or as far (sine) as that is turned by less. */
function samePlace(is: Pose[] | undefined, was: Pose[] | undefined, what: string, loose = 0): void {
  assert.equal(is?.length, was?.length, what);
  is?.forEach((pose, i) => {
    const there = was![i];
    const off = Math.hypot(...pose.p.map((v, k) => v - there.p[k]));
    const turned = 1 - Math.abs(pose.q.reduce((sum, v, k) => sum + v * there.q[k], 0));
    const same = off < 2e-3 && turned < 4e-9 + loose ** 2 / 8;
    assert.ok(same, `${what}: ${JSON.stringify(pose)} was ${JSON.stringify(there)}`);
  });
}

/** By how much (sine) the last digits of the two points of a view, 1 mm, turn its picture: the closer what is up is to the
 * line of sight, the more. */
function looseness(tree: SceneTree, ref: ThingRef): number {
  if (ref.kind !== "view") return 0;
  const v = tree.entry(ref) as WorldView;
  const [[x, y, z], [x2, y2, z2]] = pointsOf(v);
  const [a, b, c] = [x2 - x, y2 - y, z2 - z];
  const beside = ([i, j, k]: Vec3) => Math.hypot(b * k - c * j, c * i - a * k, a * j - b * i) / Math.hypot(i, j, k);
  const far = Math.hypot(a, b, c) || 1;
  return 2e-3 / ([v.up ?? ([0, 0, 1] as Vec3), [1, 0, 0] as Vec3].map(beside).find((off) => off > 1e-3 * far) ?? far);
}
/** How far up the frame a thing is given in still points: 1 upright, 0 on its side. */
const upOf = (tree: SceneTree, ref: ThingRef): number =>
  rotate(tree.frames().parentOf(tree.entry(ref)!, ref.name).q, [0, 0, 1])[2];
/** A robot in a frame that lies on its side: no yaw there is its heading; and a view that turns with such a one. */
const isLost = (tree: SceneTree, ref: ThingRef): boolean => {
  const { follow, mode } = (tree.entry(ref) ?? {}) as Partial<FollowView>;
  if (follow) return mode !== "world" && isLost(tree, { kind: "robot", name: follow });
  return ref.kind === "robot" && Math.abs(upOf(tree, ref)) < 0.05;
};

/** Those of `some` are where they were; `went`: or where they were brought. */
function samePlaces(
  tree: SceneTree,
  was: Map<string, Pose[]>,
  some: ThingRef[],
  went?: (pose: Pose, ref: ThingRef) => Pose,
): void {
  const is = placesOf(tree.scene);
  for (const ref of some) {
    if (ref.kind === "view" && isLost(tree, ref)) continue;
    const flat = (poses?: Pose[]) =>
      isLost(tree, ref) ? poses?.map(({ p }): Pose => ({ p, q: [0, 0, 0, 1] })) : poses;
    const name = nameOf(ref);
    const should = was.get(name)?.map((pose) => went?.(pose, ref) ?? pose);
    samePlace(flat(is.get(name)), flat(should), name, looseness(tree, ref));
  }
}

test("a view is saved as the mouse moved it in its panel: the world server has it there from then on", async () => {
  await fc.assert(
    fc.property(scene, at, at, (s, position, look_at) => {
      const tree = new SceneTree(structuredClone(s), assets);
      tree.putView("v", position, look_at);
      // what a move there changes of a view (core/views.py), wherever its frame is
      assert.deepEqual(expanded(tree.scene).views.v, { ...expanded(s).views.v, position, look_at });
    }),
    { numRuns: 1000, seed: 7 },
  );
  const chase = { follow: "r1", mode: "yaw", offset: [-3, 0, 1], look_at: [0, 0, 0], fov: 70, smooth: 0 } as const;
  const views = { chase } as unknown as EditorSceneState["views"];
  const tree = new SceneTree({ objects: {}, layout: {}, robots: {}, views }, assets);
  for (const name of ["chase", "gone"]) {
    assert.throws(() => tree.putView(name, [0, 0, 0], [1, 0, 0]), new RegExp(`no fixed view ${name} any more`));
  }
});

const picks = fc.array(fc.nat(), { minLength: 1, maxLength: 3 });
const chosen = (s: EditorSceneState, some: number[]) => {
  const all = refsOf(s);
  return some
    .map((n) => all[n % all.length])
    .filter((ref, i, a) => a.findIndex((r) => nameOf(r) === nameOf(ref)) === i);
};
/** With a scene of its own for `holds` to change. */
const check = async <T extends unknown[]>(
  more: { [K in keyof T]: fc.Arbitrary<T[K]> },
  holds: (s: EditorSceneState, ...more: T) => void,
) =>
  fc.assert(
    fc.property(scene, fc.tuple(...more), (s, rest) => holds(structuredClone(s), ...(rest as T))),
    { numRuns: 1500, seed: 7 },
  );

/** What stands where in a scene, and with what. */
const standing = (tree: SceneTree, name: string) => {
  const ref: ThingRef = { kind: "object", name };
  return { parent: tree.entry(ref)?.parent, p: tree.pose(ref)!.p };
};
const LEAF = { box: [0.9, 0.04, 2] as Vec3, position: [0, 0, 0] as Vec3 };

test("a thing is made another: what stands in its own frame stays, and what is in a part's goes with the part", () => {
  const wall = (door: number, more: object = {}) => ({
    box: [4, 0.1, 2.5] as Vec3,
    position: [0, 0, 1.25] as Vec3,
    openings: { door: { at: [door, -0.2] as [number, number], size: [1, 2.1] as [number, number] }, ...more },
  });
  const scene = (): EditorSceneState => ({
    objects: {
      wall: wall(1),
      leaf: { ...LEAF, parent: "wall/door" },
      lamp: { sphere: { radius: 0.1 }, position: [-1, -0.2, 0.5], parent: "wall" },
    },
    ...{ layout: {}, robots: {}, views: {} },
  });
  const changed = (stays: "all" | "own" | "none", next: WorldObject) => {
    const tree = new SceneTree(scene(), assets);
    const ref: ThingRef = { kind: "object", name: "wall" };
    tree.change([ref], stays, () => tree.set(ref, next));
    return [standing(tree, "leaf"), standing(tree, "lamp")];
  };
  // the wall 0.5 m further, and the door in it 0.3 m further along it
  const further: WorldObject = { ...wall(1.3), position: [0.5, 0, 1.25] };
  assert.deepEqual(changed("all", further), [
    { parent: "wall/door", p: [1, 0, 1.05] },
    { parent: "wall", p: [-1, -0.2, 1.75] },
  ]);
  assert.deepEqual(changed("own", further), [
    { parent: "wall/door", p: [1.8, 0, 1.05] },
    { parent: "wall", p: [-1, -0.2, 1.75] },
  ]);
  assert.deepEqual(changed("none", further), [
    { parent: "wall/door", p: [1.8, 0, 1.05] },
    { parent: "wall", p: [-0.5, -0.2, 1.75] },
  ]);
  // the door is called otherwise: it is the same one; then it is gone, with another one elsewhere
  const { door } = wall(1).openings;
  const called = { ...wall(1), openings: { entrance: door } };
  assert.deepEqual(changed("none", called)[0], { parent: "wall/entrance", p: [1, 0, 1.05] });
  const { openings: _openings, ...solid } = wall(1);
  assert.deepEqual(changed("none", solid)[0], { parent: "wall", p: [1, 0, 1.05] });
  const other = { ...wall(1), openings: { window: { ...door, at: [-1, 0] as [number, number] } } };
  assert.deepEqual(changed("none", other)[0], { parent: "wall", p: [1, 0, 1.05] });
});

test("one of several that are numbered goes: what stands in the frame of another is in that still", () => {
  const door = (at: number) => ({ wall: "s" as const, at, width: 0.9, height: 2.1 });
  const room = (...at: number[]) => {
    const spec = { size: [6, 4] as [number, number], height: 2.5, wall: 0.1, at: [0, 0] as [number, number], yaw: 0 };
    return { room: { ...spec, doors: at.map(door) } };
  };
  const row = (count: number) => {
    const object: WorldObject = { box: [0.2, 0.2, 1], position: [0, 0, 0.5] };
    const path: [number, number][] = [[0, 5], [8, 5]]; // prettier-ignore
    return { along: { object, path, every: 2, start: 0, count } };
  };
  const tree = new SceneTree(
    {
      objects: {
        first: { ...LEAF, parent: "room/door_s_1" },
        second: { ...LEAF, parent: "room/door_s_2" },
        sign: { ...LEAF, position: [0, 0, 1], parent: "row/n3" },
      },
      layout: { room: room(-2, 1), row: row(4) },
      ...{ robots: {}, views: {} },
    },
    assets,
  );
  const change = (name: string, next: object) => {
    const ref: ThingRef = { kind: "layout", name };
    tree.change([ref], "none", () => tree.set(ref, next as never));
  };
  change("room", room(1)); // without the first
  assert.deepEqual(standing(tree, "first"), { parent: "room", p: [-2, -2.05, 1.05] });
  assert.deepEqual(standing(tree, "second"), { parent: "room/door_s_1", p: [1, -2.05, 1.05] });
  change("room", room(1.5)); // that one is elsewhere: it is the same, and what is in it goes with it
  assert.deepEqual(standing(tree, "second"), { parent: "room/door_s_1", p: [1.5, -2.05, 1.05] });
  change("room", room(-1, 1.5)); // one more, before it
  assert.deepEqual(standing(tree, "second"), { parent: "room/door_s_2", p: [1.5, -2.05, 1.05] });
  change("row", row(2)); // the third is gone
  assert.deepEqual(standing(tree, "sign"), { parent: "row", p: [4, 5, 1.5] });
});

test("another parent, or none, leaves everything where it is, and a ring is refused", async () => {
  await check([picks, fc.option(fc.nat(), { nil: undefined })], (s, some, to) => {
    const things = chosen(s, some);
    const holders = refsOf(s)
      .filter(({ kind }) => kind !== "view")
      .map(({ kind, name }): Holder => (kind === "robot" ? { follow: name } : { parent: name }));
    const holder = to === undefined ? undefined : holders[to % holders.length];
    const before = placesOf(s);
    const tree = new SceneTree(s, assets);
    try {
      tree.hang(things, holder);
    } catch (e) {
      const others = holder && "follow" in holder && things.some(({ kind }) => kind !== "view");
      assert.match(String(e), others ? /cannot go with the robot r1: only a view can/ : /it would be given by itself/);
      return;
    }
    samePlaces(tree, before, refsOf(s));
    const hung = things.filter((ref) => isDeepStrictEqual(holderOf(tree.entry(ref)), holder));
    assert.ok(hung.length); // of things that are in one another the outermost
  });
});

test("what is taken away leaves all the rest where it is, in the frame that was in", async () => {
  await check([picks], (s, some) => {
    const things = chosen(s, some);
    const before = placesOf(s);
    const all = refsOf(s).map(nameOf);
    const tree = new SceneTree(s, assets);
    tree.remove(things);
    assert.deepEqual(
      refsOf(s).map(nameOf),
      all.filter((name) => !things.some((t) => nameOf(t) === name)),
    );
    samePlaces(tree, before, refsOf(s));
  });
});

test("a move takes along what stands in its frame, or leaves it where it is, and nothing else moves", async () => {
  await check([fc.nat(), at, turn, fc.boolean()], (s, n, position, turned, alone) => {
    const [ref] = chosen(s, [n]);
    const tree = new SceneTree(s, assets);
    const from = tree.pose(ref)!;
    const robot = () => tree.pose({ kind: "robot", name: "r1" })!;
    const rode = robot();
    const before = placesOf(s);
    const parents = new Map(refsOf(s).map((r) => [nameOf(r), tree.children(r)]));
    const within = (r: ThingRef): ThingRef[] => (parents.get(nameOf(r)) ?? []).flatMap((c) => [c, ...within(c)]);
    const place: Placement = { ...ref, position, ...(ref.kind === "robot" ? { yaw: headingOf(turned) } : turned) };
    tree.move([place], alone);
    const to = tree.pose(ref)!;
    const auto = !!tree.entry(ref)?.autoZ;
    const up = upOf(tree, ref);
    // straight above an edge of what leans there may be no place: on it is beside it, and beside it is under it
    if (!auto || up > 1 - 1e-9) near(to.p.slice(0, auto ? 2 : 3), position.slice(0, auto ? 2 : 3), 2e-3);
    if (!isLost(tree, ref)) {
      const [is, should] = [to, poseOf(place)].map(({ q }) => ({ p: position, q }));
      samePlace([is], [should], "its turn", looseness(tree, ref));
    }
    if (ref.kind === "view") {
      const [eye, target] = before.get(nameOf(ref))!.map(({ p }) => p);
      const ahead: Vec3 = [Math.hypot(...eye.map((v, i) => v - target[i])) || 1, 0, 0]; // it looks as far as it did
      near(placesOf(s).get(nameOf(ref))![1].p, compose(poseOf(place), { p: ahead, q: HERE.q }).p, 2e-3);
    }
    const along = alone ? [] : within(ref);
    const goes = (r: ThingRef) => along.some((a) => nameOf(a) === nameOf(r));
    samePlaces(
      tree,
      before,
      refsOf(s).filter((r) => !goes(r) && nameOf(r) !== nameOf(ref)),
    );
    // a height that is left out is what it is there, and a robot goes upright whatever way its parent leans
    if ([ref, ...along].some((r) => tree.entry(r)?.autoZ)) return;
    samePlaces(
      tree,
      before,
      along.filter(({ kind }) => kind !== "robot"),
      (pose, { kind, name }) => {
        const view = kind === "view" ? s.views[name] : undefined;
        // one that follows a robot goes with that, however that went along
        const [was, is] = view && "follow" in view ? [rode, robot()].map((r) => ridden(r, view)) : [from, to];
        return compose(is, relative(was, pose));
      },
    );
  });
});

test("a copy has all that stands in its frame, half a metre further, under names of its own", async () => {
  await check([fc.nat()], (s, n) => {
    const [ref] = chosen(s, [n]);
    const before = placesOf(s);
    const count = refsOf(s).length;
    const tree = new SceneTree(s, assets);
    const within = (r: ThingRef): ThingRef[] => tree.children(r).flatMap((c) => [c, ...within(c)]);
    const inIt = within(ref).length;
    const [copy] = tree.duplicate([ref]);
    assert.deepEqual([copy.kind, within(copy).length, refsOf(s).length], [ref.kind, inIt, count + 1 + inIt]);
    samePlaces(
      tree,
      before,
      refsOf(s).filter((r) => before.has(nameOf(r))),
    );
    if (tree.entry(ref)?.autoZ) return;
    samePlace(
      placesOf(s).get(nameOf(copy)),
      before.get(nameOf(ref))!.map(({ p, q }) => ({ p: [p[0] + 0.5, p[1] + 0.5, p[2]], q })),
      "the copy",
      looseness(tree, copy),
    );
  });
});

/** Refuses what a world server does: an object whose parent is not there, or is in its own frame. */
function serverOf(objects: Record<string, WorldObject>) {
  const has = structuredClone(objects);
  const calls: string[] = [];
  const change = (edit: () => void) => {
    edit();
    for (const [name, o] of Object.entries(has)) {
      const up = new Set([name]);
      for (let { parent } = o; parent; parent = has[parent.split("/")[0]].parent) {
        assert.ok(
          objectAt(has, parent),
          `${calls.join(", ")}: ${name} is in the frame of ${parent}, which is not there`,
        );
        const [top] = parent.split("/");
        assert.ok(!up.has(top), `${calls.join(", ")}: ${name} is in its own frame`);
        up.add(top);
      }
    }
  };
  const request = async (cmd: string, { name, spec }: { name?: string; spec?: WorldObject } = {}) => {
    if (cmd !== "status") calls.push(`${cmd} ${name}`);
    if (cmd === "remove_object") change(() => assert.ok(delete has[name!]));
    if (cmd === "upsert_object") change(() => (has[name!] = structuredClone(spec!)));
    return { objects: has };
  };
  const capabilities = { ...DEFAULT_CAPABILITIES, hot_edit_topology: "in_place" as const };
  return { has, calls, request, state: { instances: [] }, capabilities };
}

test("any world becomes any other one object after another, and the world server refuses none of the steps", async () => {
  await fc.assert(
    fc.asyncProperty(scene, fc.oneof(scene, fc.tuple(fc.nat(), at)), async (one, next) => {
      let other = structuredClone(one);
      if (Array.isArray(next)) {
        const [ref] = chosen(other, [next[0]]);
        if (ref.kind !== "view") new SceneTree(other, assets).move([{ ...ref, position: next[1] }], false);
      } else other = next;
      const [from, to] = [one, other].map((s) => ({ ...expanded(s), robots: {} }));
      const server = serverOf(from.objects);
      await syncWorldToRunning(
        server,
        { world: to, ir: { objects: to.objects } as unknown as WorldIR },
        async () => {},
      );
      const keys = (all: Record<string, WorldObject>) =>
        Object.fromEntries(Object.keys(to.objects).map((name) => [name, objectKey(all[name])]));
      assert.deepEqual(Object.keys(server.has).sort(), Object.keys(to.objects).sort());
      assert.deepEqual(keys(server.has), keys(to.objects));
      const same = Object.keys(to.objects).filter(
        (name) => name in from.objects && objectKey(from.objects[name]) === objectKey(to.objects[name]),
      );
      const idle = same.filter((name) => !to.objects[name].parent);
      assert.ok(!server.calls.some((call) => idle.some((name) => call.endsWith(` ${name}`))), "what is the same stays");
    }),
    { numRuns: 1500, seed: 7 },
  );
});

test("what only moved is moved, with what it holds; what is elsewhere on that takes more", () => {
  const box = { box: [1, 1, 1] };
  const w = (cart: number, lamp: number, more = {}) =>
    expand({
      objects: {
        cart: { ...box, position: [cart, 0, 0], static: false },
        lamp: { ...box, position: [lamp, 0, 1], parent: "cart" },
        cup: { ...box, position: [0, 0, 2], static: false, parent: "cart" },
        ...more,
      },
    });
  const moved = (after: World, strayed?: string[]) => movedObjects(w(0, 0), after, strayed)?.map(({ name }) => name);
  assert.deepEqual(moved(w(1, 0)), ["cart", "cup"], "the lamp goes along by itself");
  assert.deepEqual(moved(w(0, 0), ["cart"]), ["cart"]);
  assert.equal(
    moved(w(0, 0), ["lamp"]),
    undefined,
    "shown elsewhere, a held one is sent again: the world moves it by no pose",
  );
  assert.equal(moved(w(0, 1)), undefined);
  assert.equal(moved(w(0, 0, { lamp: { ...box, position: [0, 0, 1] } })), undefined);
});

test("turns: what world.yaml says for one is that one", async () => {
  await check([turn, turn], (_s, a, b) => {
    const q = compose(poseOf({ position: [0, 0, 0], ...a }), poseOf({ position: [0, 0, 0], ...b })).q;
    samePlace([poseOf({ position: [0, 0, 0], ...turnOf(q, 6) })], [{ p: [0, 0, 0], q }], "turn");
  });
});
