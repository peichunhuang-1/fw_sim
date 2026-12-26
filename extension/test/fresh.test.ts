// What the World Editor adds with a click: there is room for it where it is put, and world.yaml can say it.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import {
  doorInRoom,
  firstJoint,
  freeStretch,
  gapAlong,
  openingAlong,
  openingInBox,
  pointAfter,
} from "../src/shared/fresh";
import { faceOf, voidOf } from "../src/shared/openings";
import { applies, LAYOUT, OBJECT } from "../src/shared/params";
import {
  type AlongSpec,
  type Opening,
  type RoomSpec,
  type Vec2,
  type Vec3,
  type WorldObject,
} from "../src/shared/types";
import { stretchesOf } from "../src/shared/ways";
import { lintOpenings } from "../src/world/lint";
import { checkWorld } from "../src/world/schema";

const cm = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((v) => v / 100);
const check = async <T>(of: fc.Arbitrary<T>, holds: (it: T) => void) =>
  fc.assert(fc.property(of, holds), { numRuns: 1000, seed: 7 });
const world = (d: Record<string, unknown>) => checkWorld({ fw_world: 1, ...d }, "/tmp/w/world.yaml");
/** How much two ranges have of each other. */
const shared = (a: Vec2, b: Vec2): number => Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
const across = ({ at = [0, 0], size }: Opening): Vec2 => [at[0] - size[0] / 2, at[0] + size[0] / 2];

test("the longest free stretch", () => {
  assert.deepEqual(freeStretch([0, 10], []), [0, 10]);
  assert.deepEqual(freeStretch([0, 10], [[2, 3], [0, 1]]), [3, 10]); // prettier-ignore
  assert.deepEqual(freeStretch([0, 10], [[1, 9], [2, 3]]), [0, 1]); // prettier-ignore
  assert.deepEqual(freeStretch([0, 10], [[-5, 20]]), [0, 0]); // prettier-ignore
  assert.deepEqual(freeStretch([0, 10], [[6, 20]]), [0, 6]); // prettier-ignore
});

test("openings in a box, one after another, are in it and beside each other, and of one that stands at its foot", async () => {
  const box = fc.tuple(cm(2, 6), cm(2, 6), cm(2, 6), fc.constantFrom(0, 1, 2)).map(([x, y, z, thin]): Vec3 => {
    const size: Vec3 = [x, y, z];
    size[thin] = 0.1;
    return size;
  });
  await check(fc.tuple(box, fc.integer({ min: 1, max: 3 })), ([size, count]) => {
    const it: WorldObject = { box: size, position: [0, 0, 0], openings: {} };
    for (let i = 0; i < count; i++) it.openings = { ...it.openings, [`o${i}`]: openingInBox(it) };
    const { objects } = world({ objects: { it } });
    assert.deepEqual(lintOpenings(world({ objects: { it } })), []);
    const all = Object.values(objects.it.openings ?? {});
    all.forEach((a, i) => all.slice(i + 1).forEach((b) => assert.ok(shared(across(a), across(b)) < 1e-9)));
    const [, up] = faceOf(size);
    for (const { at, size: own } of up === 2 ? all.map((o) => voidOf(size, o)) : []) {
      assert.ok(Math.abs(at[2] - own[2] / 2 + size[2] / 2) < 6e-3); // a door
    }
  });
});

test("openings along a path are over none of its corners, nor of each other", async () => {
  const points = fc.uniqueArray(fc.tuple(cm(-6, 6), cm(-6, 6)), { minLength: 2, maxLength: 5 });
  const paths = fc
    .record({ path: points, closed: fc.boolean(), up: fc.boolean() })
    .filter(({ path, closed }) => stretchesOf(path, closed).every(({ from, to }) => to - from > 1.5));
  await check(paths, ({ path, closed, up }) => {
    const box: Vec3 = up ? [1, 0.1, 2.5] : [1, 2, 0.1];
    const s: AlongSpec = { path, closed, stretch: true, object: { box, position: [0, 0, 0] }, openings: {} };
    const ways = stretchesOf(path, closed);
    for (let i = 0; i < ways.length + 1; i++) s.openings = { ...s.openings, [`o${i}`]: openingAlong(s) };
    assert.deepEqual(lintOpenings(world({ layout: { it: { along: s } } })), []);
    const all = Object.values(s.openings ?? {}).map(across);
    all.forEach((a, i) => all.slice(i + 1).forEach((b) => assert.ok(shared(a, b) < 1e-9)));
    for (const [from, to] of all) assert.ok(ways.some((way) => from > way.from - 1e-9 && to < way.to + 1e-9));
  });
});

test("doors in a room: each in the wall with the most room, and none in another", async () => {
  const rooms = fc.record({ size: fc.tuple(cm(2, 8), cm(2, 8)), height: cm(0.5, 4), wall: cm(0.05, 0.4) });
  await check(rooms, (some) => {
    const room: RoomSpec = { ...some, at: [0, 0], yaw: 0, doors: [] };
    for (let i = 0; i < 6; i++) room.doors.push(doorInRoom(room));
    world({ layout: { it: { room } } });
    room.doors.forEach((a, i) =>
      room.doors.slice(i + 1).forEach((b) => {
        if (a.wall !== b.wall) return;
        const [x, y] = [a, b].map(({ at, width }): Vec2 => [at - width / 2, at + width / 2]);
        assert.ok(shared(x, y) < 1e-9, JSON.stringify(room.doors));
      }),
    );
    for (const { wall, at, width, height } of room.doors) {
      assert.ok(Math.abs(at) + width / 2 <= some.size[wall === "n" || wall === "s" ? 0 : 1] / 2 + 6e-3);
      assert.ok(height < some.height);
    }
  });
});

test("one more point goes on from the last, or is on the way back of a closed path; one more gap is where none is", () => {
  const path: Vec2[] = [[0, 0], [3, 0], [3, 4]]; // prettier-ignore
  assert.deepEqual(pointAfter({ path }), [3, 5]);
  assert.deepEqual(pointAfter({ path, closed: true }), [1.5, 2]);
  assert.deepEqual(gapAlong(path, false), [3, 4]);
  assert.deepEqual(gapAlong(path, false, [[3, 4]]), [1, 2]); // prettier-ignore
  assert.deepEqual(gapAlong([[0, 0], [1, 0]], false), [0.25, 0.75]); // prettier-ignore
});

test("whatever can be added to an entry makes one that world.yaml can say", () => {
  const box: WorldObject = { box: [2, 0.1, 2], position: [0, 0, 1] };
  for (const [key, row] of Object.entries(OBJECT)) {
    if (!("fresh" in row)) continue;
    const one = row.fresh({ ...box });
    world({ objects: { it: { ...box, [key]: row.is === "table" ? one : { one } } } });
  }
  assert.deepEqual(firstJoint().type, "hinge");
  const path: Vec2[] = [[0, 0], [4, 0]]; // prettier-ignore
  const entries = {
    road: { from: [0, 0], to: [4, 0], tile: "lib/road" },
    along: { path, stretch: true, object: box },
    room: { size: [4, 3], height: 2.5, wall: 0.1, at: [0, 0], yaw: 0, doors: [] },
    grid: { count: [2, 2], step: [1, 1], object: box },
  } as const;
  for (const [kind, entry] of Object.entries(entries)) {
    for (const [key, row] of Object.entries(LAYOUT[kind as keyof typeof LAYOUT])) {
      if (!("fresh" in row) || !row.fresh || !applies(row, entry)) continue;
      const [one, was] = [row.fresh(entry), (entry as Record<string, unknown>)[key]];
      const next = row.is === "map" ? { one } : [...((was as unknown[] | undefined) ?? []), one];
      world({ layout: { it: { [kind]: { ...entry, [key]: next } } } });
    }
  }
});
