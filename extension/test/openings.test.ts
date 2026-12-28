// Openings in boxes, and paths that are filled with them: what is left of a box and what is taken out are the whole of it,
// a room is what a closed path makes, corners close, and what hangs in an opening goes with it.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { type AssemblyPart, gapsOf } from "../src/shared/assembly";
import { roundNum } from "../src/shared/format";
import { faceOf, type Piece, piecesOf, THROUGH, voidOf } from "../src/shared/openings";
import { compose, HERE, poseOf, relative } from "../src/shared/pose";
import {
  type AlongSpec,
  type AssetInfo,
  type Opening,
  type Vec2,
  type Vec3,
  type World,
  type WorldObject,
} from "../src/shared/types";
import { checkWorldFile } from "../src/world/check";
import { expandWorld, framesOf } from "../src/world/layout_expand";
import { lintOpenings, lintWorld } from "../src/world/lint";
import { checkWorld } from "../src/world/schema";
import { wire } from "../src/world/wire";

const assets = new Map<string, AssetInfo>([
  ["lib/fence", { bbox: [2, 0.1, 1], placement: "floor" }],
  ["lib/unknown", { placement: "floor" }],
]);
const world = (d: Record<string, unknown>): World => checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
const expand = (d: Record<string, unknown>) => expandWorld(world(d), assets);
const near = (is: readonly number[], should: readonly number[], eps = 1e-6) =>
  assert.ok(
    is.length === should.length && is.every((v, i) => Math.abs(v - should[i]) < eps),
    `${JSON.stringify(is)} is not ${JSON.stringify(should)}`,
  );
const holds = ({ at, size }: Piece, p: readonly number[], more = 0) =>
  p.every((v, i) => Math.abs(v - at[i]) < size[i] / 2 + more);
/** Whether a point of the world is in one of the parts, or `more` m beside it. */
const isIn = (parts: AssemblyPart[], p: Vec3, more = 0) =>
  parts.some(({ pose, size }) => holds({ at: [0, 0, 0], size }, relative(pose, { p, q: HERE.q }).p, more));
const partsOf = (w: World): AssemblyPart[] => {
  const frames = framesOf(w, assets);
  return Object.keys(frames.things).flatMap((name) => frames.assembly(name).parts);
};
const check = async <T>(of: fc.Arbitrary<T>, holds: (one: T) => void) =>
  fc.assert(fc.property(of, holds), { numRuns: 1000, seed: 3 });

const cm = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((v) => v / 100);
const part = fc.double({ min: -0.5, max: 0.5, noNaN: true });
const opening: fc.Arbitrary<Opening> = fc.record(
  {
    at: fc.tuple(cm(-2, 2), cm(-2, 2)),
    size: fc.tuple(cm(0.1, 2), cm(0.1, 2)),
    through: fc.constantFrom(...THROUGH),
  },
  { requiredKeys: ["size"] },
);

test("what is left of a box and what its openings take out are all of it, and no piece is in another", async () => {
  const some = fc.record({
    box: fc.tuple(cm(0.1, 3), cm(0.1, 3), cm(0.1, 3)),
    openings: fc.dictionary(fc.constantFrom("a", "b", "c", "d"), opening),
    points: fc.array(fc.tuple(part, part, part), { minLength: 20, maxLength: 20 }),
  });
  await check(some, ({ box, openings, points }) => {
    const pieces = piecesOf(box, openings);
    const gone = Object.values(openings).map((it) => voidOf(box, it));
    for (const it of points) {
      const p = it.map((v, i) => v * box[i]);
      if ([...pieces, ...gone].some((b) => holds(b, p, 1e-5) && !holds(b, p, -1e-5))) continue; // on an edge
      assert.equal(pieces.filter((b) => holds(b, p)).length, gone.some((b) => holds(b, p)) ? 0 : 1);
    }
  });
});

test("an opening goes through where the box is thinnest, unless it says so itself", () => {
  assert.deepEqual(faceOf([4, 0.1, 2.5]), [0, 2, 1]);
  assert.deepEqual(faceOf([0.1, 4, 2.5]), [1, 2, 0]);
  assert.deepEqual(faceOf([5, 4, 0.2]), [0, 1, 2]); // a floor
  assert.deepEqual(faceOf([1, 1, 1]), [1, 2, 0]); // as thin as each other: the first
  assert.deepEqual(faceOf([4, 0.1, 2.5], { through: "z" }), [0, 1, 2]);
  assert.deepEqual(piecesOf([4, 0.1, 2.5], { door: { at: [1, -0.2], size: [1, 2.1] } }), [
    { at: [-0.75, 0, 0], size: [2.5, 0.1, 2.5] },
    { at: [1, 0, 1.05], size: [1, 0.1, 0.4] },
    { at: [1.75, 0, 0], size: [0.5, 0.1, 2.5] },
  ]);
});

test("a room is what a closed path is filled with", async () => {
  const door = fc.record({
    wall: fc.constantFrom(...(["n", "s", "e", "w"] as const)),
    at: cm(-1, 1),
    width: cm(0.3, 1),
    height: cm(0.5, 3),
  });
  const rooms = fc.record({
    size: fc.tuple(cm(3, 6), cm(3, 6)),
    height: cm(1, 3),
    wall: cm(0.05, 0.4),
    doors: fc.uniqueArray(door, { maxLength: 4, selector: (d) => d.wall }),
    points: fc.array(fc.tuple(part, part, part), { minLength: 60, maxLength: 60 }),
  });
  await check(rooms, ({ points, ...room }) => {
    const [x, y] = room.size.map((v) => v + room.wall); // from middle to middle of the walls
    const along = {
      path: [
        [-x / 2, -y / 2],
        [x / 2, -y / 2],
        [x / 2, y / 2],
        [-x / 2, y / 2],
      ],
      closed: true,
      stretch: true,
      object: { box: [1, room.wall, room.height], position: [0, 0] },
      openings: Object.fromEntries(
        room.doors.map(({ wall, at, width, height }): [string, Opening] => {
          const d = { s: x / 2 + at, e: x + y / 2 + at, n: x + y + x / 2 - at, w: 2 * x + y + y / 2 - at }[wall];
          return [`door_${wall}`, { at: [d, (height - room.height) / 2], size: [width, height] }];
        }),
      ),
    };
    const [a, b] = [{ room: { ...room, floor: false } }, { along }].map((entry) => world({ layout: { it: entry } }));
    const [one, other] = [partsOf(a), partsOf(b)];
    for (const [u, v, w] of points) {
      // half of them in the walls
      const p: Vec3 = [u * (x + room.wall), v * (y + room.wall), (w + 0.5) * room.height];
      if (w > 0) p[u > v ? 0 : 1] = (Math.sign([u, v][u > v ? 0 : 1]) * [x, y][u > v ? 0 : 1]) / 2;
      if (isIn(one, p, 2e-3) !== isIn(one, p, -2e-3)) continue; // on an edge: both are rounded to a mm
      assert.equal(isIn(other, p), isIn(one, p), JSON.stringify({ room, p }));
    }
    // and its doors are the same frames, but for which way along the wall is
    for (const { wall } of room.doors) {
      const [here, there] = [framesOf(a, assets), framesOf(b, assets)].map((frames, i) =>
        frames.of(i ? `it/door_${wall}` : `it/door_${wall}_1`, "test"),
      );
      near(here.p, there.p, 2e-3);
    }
  });
});

test("where a path turns the walls close the corner, and neither goes through the other", async () => {
  const corners = fc.record({
    turn: fc.integer({ min: -170, max: 170 }),
    thick: cm(0.05, 0.4),
    offset: cm(-0.3, 0.3),
    points: fc.array(fc.tuple(part, part), { minLength: 40, maxLength: 40 }),
  });
  await check(corners, ({ turn, thick, offset, points }) => {
    const angle = (turn * Math.PI) / 180;
    const ways: Vec2[] = [
      [-8, 0],
      [0, 0],
      [8 * Math.cos(angle), 8 * Math.sin(angle)],
    ];
    const along: AlongSpec = { path: ways, stretch: true, offset, object: { box: [1, thick, 1], position: [0, 0, 0] } };
    const [one, other] = partsOf(world({ layout: { walls: { along } } }));
    const beyond = Math.max(one.pose.p[0] + one.size[0] / 2, 0);
    const [low, high] = [offset - thick / 2, offset + thick / 2];
    for (const [u, v] of points) {
      const s = offset + v * thick;
      const bisector = -s * Math.tan(angle / 2); // how far the first goes at `s` to its left, if they meet halfway
      const p: Vec3 = [bisector + (u - 0.5) * 2, s, 0];
      if (Math.abs(turn) <= 90) assert.ok(isIn([one], p, 2e-3), `a gap at ${String(p)}: ${turn}°`);
      const past: Vec3 = [bisector + (u + 0.5) * (beyond - bisector), s, 0];
      if (past[0] <= bisector || !isIn([one], past)) continue;
      const left = relative(poseOf({ position: [0, 0, 0], yaw: turn }), { p: past, q: HERE.q }).p[1];
      assert.ok(left > low - 2e-3 && left < high + 2e-3, `out of the other at ${String(past)}: ${turn}°`);
    }
    near([other.size[0]], [one.size[0]], 2e-3); // both the same
  });
});

const wall = { box: [4, 0.1, 2.5], openings: { door: { at: [1, -0.2], size: [1, 2.1] }, sill: { size: [1, 1] } } };
const leaf = { box: [0.96, 0.04, 2.06], joint: { type: "hinge", at: [-0.48, 0, 0], range: [0, 90] } };

test("an opening is a frame: what hangs in it goes with the wall, what stands in it on its lower edge", () => {
  const written = world({
    objects: {
      wall: { ...wall, position: [2, 1], yaw: 90 },
      leaf: { ...leaf, parent: "wall/door" },
      pot: { box: [0.1, 0.1, 0.2], position: [0.2, 0], parent: "wall/sill" },
      top: { box: [0.1, 0.1, 0.2], position: [5, 5], on: "wall/sill" },
      cart: { ...wall, box: [2, 1, 0.1], openings: { hatch: { at: [0.5, 0.2], size: [0.4, 0.4] } }, static: false },
      lid: { box: [0.4, 0.4, 0.02], yaw: 20, parent: "cart/hatch" },
    },
  });
  const w = expandWorld(written, assets);
  near(w.objects.wall.position, [2, 1, 1.25]); // it stands on the floor as the box it is
  assert.deepEqual([w.objects.leaf.parent, w.objects.lid.parent], ["wall", "cart"]); // which is what the world has
  near(w.objects.leaf.position, [1, 0, -0.2]);
  near(w.objects.lid.position, [0.5, 0.2, 0]);
  assert.equal(w.objects.lid.yaw, 20);
  near(w.objects.pot.position, [2, 1.2, 1.25 - 0.5 + 0.1]);
  near([w.objects.top.position[2]], [0.85]);
  // the leaf is in its place, and touches the wall on all sides without colliding with it; a chair there does
  const frames = framesOf(written, assets);
  assert.deepEqual(
    ["leaf", "wall/door", "wall"].map((name) => frames.mechanism(name)),
    ["wall", "wall", "wall"],
  );
  const chair: WorldObject = { box: [0.5, 0.5, 1], position: [2, 0.5, 0.5], static: false };
  assert.deepEqual(lintWorld(w, assets), []);
  const more = { ...w, objects: { ...w.objects, chair } };
  const found = lintWorld(more, assets).filter(({ objects }) => objects.includes("wall"));
  assert.deepEqual(
    found.map(({ code, objects }) => `${code} ${[...objects].sort().join()}`),
    ["inside chair,wall"], // once, though two pieces of the wall are in it
  );
});

test("the world gets a box with openings as the boxes that are left, as heavy together", () => {
  const { door } = wall.openings;
  const w = expand({
    objects: {
      wall: { ...wall, openings: { door }, static: false, mass: 10, color: [1, 0, 0], collision: "box", yaw: 5 },
    },
    layout: { room: { room: { size: [3, 3], doors: [{ wall: "s" }] } } },
  });
  const { objects } = wire(w, String);
  const { group = {}, ...rest } = objects.wall;
  assert.deepEqual(rest, { position: [0, 0, 0], yaw: 5, static: false });
  assert.deepEqual(Object.keys(group), ["p1", "p2", "p3"]);
  near([Object.values(group).reduce((sum, { mass = 0 }) => sum + mass, 0)], [10]);
  assert.ok(Object.values(group).every(({ color, collision }) => color && collision === "box"));
  assert.equal("gaps" in objects.room, false);
});

test("an opening is seen as far as its box goes; where there is no box around it, all of it", () => {
  const seen = (objects: object, layout = {}, name = "it") =>
    gapsOf(framesOf(world({ objects, layout }), assets).assembly(name)).map((gap) => ({
      name: gap.name,
      p: gap.pose.p.map((v) => roundNum(v, 6)),
      size: gap.size.map((v) => roundNum(v, 6)),
    }));
  const it = { box: [2, 0.1, 2], position: [1, 0, 1], scale: [2, 1, 1] };
  const openings = {
    door: { at: [0.9, -0.5], size: [0.4, 1] }, // half of it beyond the end
    beside: { at: [3, 0], size: [1, 1] },
  };
  assert.deepEqual(seen({ it: { ...it, openings } }), [{ name: "it/door", p: [2.7, 0, 0.5], size: [0.6, 0.1, 1] }]);
  const room = { room: { size: [4, 3], doors: [{ wall: "s", at: 1, height: 2 }] } };
  assert.deepEqual(seen({}, { it: room }), [{ name: "it/door_s_1", p: [1, -1.55, 1], size: [0.9, 0.1, 2] }]);
});

test("a stretched path: any item is as long as its place; gaps, openings over a corner, the other side", () => {
  const corner = [
    [0, 0],
    [4, 0],
    [4, 3],
  ];
  const box = { box: [1, 0.2, 2], position: [0, 0] };
  const items = (along: Record<string, unknown>) =>
    expand({ layout: { it: { along: { path: corner, stretch: true, ...along } } } });
  const whole = items({ object: box }).objects.it.group!;
  assert.deepEqual(Object.keys(whole), ["n1", "n2"]);
  near(whole.n1.box!, [4.1, 0.2, 2]);
  near(whole.n1.position, [2.05, 0, 1]);
  near(whole.n2.box!, [3.1, 0.2, 2]);
  assert.equal(whole.n2.yaw, 90);
  // a gap in the middle of one makes two of it, and one at its end ends it there
  const gaps = items({
    object: box,
    skip: [
      [1, 2],
      [3.5, 9],
    ],
  }).objects.it.group!;
  assert.deepEqual(
    Object.values(gaps).map((o) => [o.box![0], o.position[0]]),
    [
      [1, 0.5],
      [1.5, 2.75],
    ],
  );
  // in about as long pieces as asked for, each side its own
  const row = items({ asset: "lib/fence", every: 2, both: true, offset: 1 }).objects.it.group!;
  assert.deepEqual(Object.keys(row), ["a1", "a2", "a3", "a4", "b1", "b2", "b3", "b4"]);
  near(row.a1.scale!, [1, 1, 1]);
  near(row.a2.scale!, [(2 - 0.95) / 2, 1, 1]); // the inner side of the corner is shorter
  near(row.b2.scale!, [(2 + 1.05) / 2, 1, 1]);
  near(row.b1.position, [1, -1, 0]);
  assert.equal(row.b1.yaw, -180);
  // an opening over the corner is in both of them, and a frame of the whole
  const opened = items({ object: box, openings: { window: { at: [4.2, 0.3], size: [1, 1] } } }).objects.it;
  assert.deepEqual(opened.group!.n1.openings, { window: { at: [2.15, 0.3], size: [1, 1], through: "y" } });
  assert.deepEqual(opened.group!.n2.openings, { window: { at: [-1.25, 0.3], size: [1, 1], through: "y" } });
  assert.deepEqual(opened.gaps, { window: { position: [4, 0.2, 1.3], yaw: 90, size: [1, 0.2, 1] } });
  // what is all opening is not there
  const none = items({ object: box, every: 1, openings: { gate: { at: [1.5, 0], size: [1, 2] } } }).objects.it.group!;
  assert.deepEqual(Object.keys(none), ["n1", "n3", "n4", "n5", "n6", "n7"]);
});

test("a closed path goes on to where it began: no item there twice", () => {
  const square = [
    [0, 0],
    [2, 0],
    [2, 2],
    [0, 2],
  ];
  const posts = (more: Record<string, unknown>) =>
    Object.values(
      expand({ layout: { it: { along: { path: square, closed: true, asset: "lib/fence", every: 2, ...more } } } })
        .objects.it.group!,
    ).map((o) => o.position.slice(0, 2));
  assert.deepEqual(posts({ start: 0 }), square);
  assert.deepEqual(posts({}), [
    [1, 0],
    [2, 1],
    [1, 2],
    [0, 1],
  ]);
});

test("what of openings and stretched paths is refused, and why", () => {
  const along = {
    path: [
      [0, 0],
      [1, 0],
    ],
    stretch: true,
    object: { box: [1, 0.1, 2] },
  };
  const openings = { door: { size: [1, 2] } };
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ objects: { a: { sphere: 1, openings } } }, /objects\.a: openings are for a box/],
    [{ objects: { a: { box: [1, 0.1, 2], openings } } }, /objects\.a: its openings leave nothing/],
    [
      { objects: { a: { ...wall, openings: { door: { at: [0, 0] } } } } },
      /a\.openings\.door\.size must be \[width, height\]/,
    ],
    [{ objects: { a: { ...wall, openings: { Door: { size: [1, 1] } } } } }, /a\.openings\.Door: a name uses only/],
    [
      { objects: { a: { ...wall, openings: { d: { size: [1, 1], through: "w" } } } } },
      /through must be one of x, y, z/,
    ],
    [{ layout: { a: { along: { ...along, stretch: undefined } } } }, /give every/],
    [{ layout: { a: { along: { ...along, stretch: undefined, every: 1, openings } } } }, /they need stretch: true/],
    [{ layout: { a: { along: { ...along, spin: 3 } } } }, /spin is not for what is stretched/],
    [{ layout: { a: { along: { ...along, object: { sphere: 1 } } } } }, /round cannot be stretched/],
    [{ layout: { a: { along: { ...along, object: { box: [1, 1, 1], yaw: 9 } } } } }, /only roll it/],
    [{ layout: { a: { along: { ...along, openings: { n1: openings.door } } } } }, /the items are called so/],
    [{ layout: { a: { along: { ...along, object: { group: {} }, openings } } } }, /openings are for a box/],
  ];
  for (const [d, says] of cases) assert.throws(() => world(d), says, JSON.stringify(d));
  const { object: _box, ...rest } = along;
  const fence = { ...rest, asset: "lib/unknown" };
  assert.throws(() => expand({ layout: { a: { along: fence } } }), /a model of unknown length .* cannot be stretched/);
});

test("the check: an opening that goes beyond what it is in", () => {
  const w = world({
    objects: {
      wall: { ...wall, openings: { door: { at: [1.8, 0], size: [1, 2] }, edge: { at: [-1.5, 0], size: [1, 2.5] } } },
    },
    layout: {
      walls: {
        along: {
          path: [
            [0, 0],
            [3, 0],
          ],
          stretch: true,
          object: { box: [1, 0.1, 2] },
          openings: { door: { at: [2.9, 0], size: [1, 2] }, high: { at: [1, 1], size: [0.5, 0.5] } },
        },
      },
    },
  });
  assert.deepEqual(
    lintOpenings(w).map(({ objects, message }) => [objects[0], /goes ([\d.]+) m/.exec(message)?.[1]]),
    [
      ["wall/door", "0.3"],
      ["walls/door", "0.4"],
      ["walls/high", "0.25"],
    ],
  );
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-openings-"));
  try {
    const file = path.join(folder, "world.yaml");
    const door = "door: { at: [1, 0], size: [1, 1] }";
    fs.writeFileSync(file, `fw_world: 1\nobjects:\n  wall: { box: [2, 0.1, 2], openings: { ${door} } }\n`);
    const { ok, warnings } = checkWorldFile(file, { assetsRoot: folder });
    assert.deepEqual([ok, warnings?.map(({ code }) => code)], [true, ["outside"]]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("a leaf goes with the opening it is in, in a wall, on a path and in a room", () => {
  const door = { at: [2, 0], size: [1, 2] };
  const corner = [
    [0, 0],
    [4, 0],
    [4, 4],
  ];
  const scene = (d: number, at: number) => ({
    objects: {
      a: { ...leaf, parent: "walls/door" },
      b: { ...leaf, parent: "room/door_e_1" },
    },
    layout: {
      walls: {
        along: {
          path: corner,
          stretch: true,
          object: { box: [1, 0.1, 2], position: [0, 0] },
          openings: { door: { ...door, at: [d, 0] } },
        },
        position: [1, 1],
        yaw: 90,
      },
      room: { room: { size: [4, 4], doors: [{ wall: "e", at }] }, position: [9, 0] },
    },
  });
  const w = expand(scene(6, 1));
  const frames = framesOf(world(scene(6, 1)), assets);
  assert.deepEqual(
    ["a", "walls/n1", "walls/door"].map((name) => frames.mechanism(name)),
    Array(3).fill("walls/"),
  );
  assert.deepEqual([w.objects.a.parent, w.objects.b.parent], ["walls", "room"]);
  const at = (name: string, position: Vec3) => {
    const frame = w.objects[name];
    return compose(poseOf(frame), poseOf({ position })).p;
  };
  near(at("walls", w.objects.a.position), [1 - 2, 1 + 4, 1]);
  near(at("room", w.objects.b.position), [9 + 2.05, 1, 1.05]);
  assert.deepEqual([w.objects.a.yaw, w.objects.b.yaw], [90, 90]); // x along the wall
  assert.deepEqual(lintWorld(w, assets), []); // neither collides with what it hangs in
});
