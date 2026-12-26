// What the World Editor's handles do, whatever they are on: the one that is pulled goes where the mouse takes it, and all
// that is not pulled stays where it is.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { SceneTree } from "../src/editor/scene_tree";
import { type Grip, type Held, gripsOf, moversOf, partStand, reach, type Sight } from "../src/shared/handles";
import { about, add, compose, HERE, type Pose, poseOf, relative, rotate, type Turn, turnOf } from "../src/shared/pose";
import { snapValue } from "../src/shared/format";
import {
  type AlongSpec,
  type AssetInfo,
  type FixedView,
  type Vec2,
  type Vec3,
  type WorldObject,
  type WorldView,
} from "../src/shared/types";
import { pointsOf } from "../src/shared/views";
import { type EditorSceneState, isSolid, type ThingRef } from "../src/shared/webview_protocol";
import { extentOf, jointStart, sizeOf } from "../src/shared/assembly";

const assets = new Map<string, AssetInfo>([
  ["lib/desk", { bbox: [1.5, 0.8, 0.75], placement: "floor", surfaceHeight: 0.7 }],
  ["lib/road", { bbox: [2, 2, 0.1], placement: "ground" }],
]);
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const far = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((v, i) => v - b[i]));
const near = (is: readonly number[], should: readonly number[], eps: number, what: string) =>
  assert.ok(far(is, should) < eps, `${what}: ${JSON.stringify(is)} is not ${JSON.stringify(should)}`);

const IT: ThingRef = { kind: "object", name: "it" };
/** A thing as it is in a world of its own, in the frame of another one. */
class Trial {
  readonly tree: SceneTree;
  constructor(
    readonly ref: ThingRef,
    entry: Held["entry"],
    readonly frame: Turn & { position: Vec3 },
  ) {
    const stand: WorldObject = { box: [1, 1, 1], ...frame };
    const own = { ...entry, parent: "stand" };
    const scene: EditorSceneState = { objects: { stand }, layout: {}, robots: {}, views: {} };
    this.tree = new SceneTree(scene, assets);
    this.tree.set(ref, own);
  }
  get held(): Held {
    const frames = this.tree.frames();
    return {
      ref: this.ref,
      entry: this.tree.entry(this.ref) as Held["entry"],
      frame: poseOf(this.frame),
      pose: this.tree.pose(this.ref)!,
      assembly: isSolid(this.ref)
        ? frames.assembly(this.ref.name)
        : { parts: [], joints: [], openings: [], frames: {} },
      sizeOf: (o) => sizeOf(o, (model) => assets.get(model.asset ?? "")?.bbox ?? [0, 0, 0]),
      gap: 0.25,
    };
  }
  grips(part?: string): Map<string, Grip> {
    return new Map(gripsOf(this.held, part).grips.map((grip) => [grip.id, grip]));
  }
  /** What it is after a pull by `by` (m, in the world). */
  pulled(grip: Grip, by: Vec3, step = 0, keep = false): Trial {
    const entry = grip.pull(add(grip.at, by), step, keep);
    return new Trial(this.ref, entry, this.frame);
  }
}

const cm = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((v) => v / 100);
const spot = fc.tuple(cm(-3, 3), cm(-3, 3), cm(-1, 2));
const whole = fc.integer({ min: -180, max: 180 });
const turn: fc.Arbitrary<Turn> = fc.oneof(
  fc.record({ yaw: whole }),
  fc.record({ rotation: fc.tuple(whole, whole, whole) }),
);
const frame = fc.tuple(spot, turn).map(([position, t]) => ({ position, ...t }));
const upright = fc.tuple(spot, whole).map(([position, yaw]) => ({ position, yaw }));
const some = cm(0.2, 2);
const scale = fc.option(fc.tuple(cm(0.5, 2), cm(0.5, 2), cm(0.5, 2)), { nil: undefined });
const opening = fc.record({ at: fc.tuple(cm(-0.5, 0.5), cm(-0.5, 0.5)), size: fc.tuple(cm(0.1, 0.4), cm(0.1, 0.4)) });
const joint = fc.oneof(
  fc.record(
    {
      type: fc.constant("hinge" as const),
      at: fc.tuple(cm(-0.5, 0.5), cm(-0.5, 0.5), cm(-0.5, 0.5)),
      axis: fc.constantFrom<Vec3>([0, 0, 1], [1, 0, 0], [0, -1, 0], [1, 2, 3]),
      range: fc.tuple(fc.integer({ min: -170, max: 0 }), fc.integer({ min: 1, max: 170 })),
      start: fc.constantFrom(0),
    },
    { requiredKeys: ["type"] },
  ),
  fc.record(
    {
      type: fc.constant("slide" as const),
      axis: fc.constantFrom<Vec3>([0, 0, 1], [1, 0, 0], [0, -1, 0]),
      range: fc.tuple(cm(-1, 0), cm(0.1, 1)),
      start: fc.constantFrom(0),
    },
    { requiredKeys: ["type"] },
  ),
);
const shape: fc.Arbitrary<Partial<WorldObject>> = fc.oneof(
  fc.record({ box: fc.tuple(some, some, some), openings: fc.dictionary(fc.constantFrom("a", "b"), opening) }),
  fc.record({ box: fc.tuple(some, some, some) }),
  fc.record({ cylinder: fc.record({ radius: some, height: some }) }),
  fc.record({ sphere: fc.record({ radius: some }) }),
  fc.record({ plane: fc.tuple(some, some) }),
  fc.constant({ asset: "lib/desk" }),
);
const one: fc.Arbitrary<WorldObject> = fc
  .tuple(shape, spot, turn, scale, fc.option(joint, { nil: undefined, freq: 3 }))
  .map(([s, position, t, by, j]) => ({
    ...s,
    position,
    ...t,
    ...(by ? { scale: by } : {}),
    ...(j ? { joint: j } : {}),
  }));
const group: fc.Arbitrary<WorldObject> = fc
  .tuple(one, one, spot, turn, scale)
  .map(([a, b, position, t, by]) => ({ group: { a, b }, position, ...t, ...(by ? { scale: by } : {}) }));
const pull = fc.tuple(cm(-1.5, 1.5), cm(-1.5, 1.5), cm(-1.5, 1.5));
const check = async <T>(of: fc.Arbitrary<T>, holds: (it: T) => void, numRuns = 1500) =>
  fc.assert(fc.property(of, holds), { numRuns, seed: 7 });

const opposite = (id: string): string => id.replace(/[+-]/g, (sign) => (sign === "+" ? "-" : "+"));
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** The lowest point of what is at a path, in its own frame, where that is in the world. */
function footOf({ held: { assembly } }: Trial, path: string): Vec3 {
  const parts = assembly.parts.filter(({ name }) => name === path || name.startsWith(`${path}/`));
  const { zs } = extentOf(parts, assembly.frames[path]);
  return compose(assembly.frames[path], { p: [0, 0, zs[0]], q: HERE.q }).p;
}

test("a side goes where it is pulled and what is opposite stays, whatever it is on and however that stands", async () => {
  let pulls = 0;
  await check(fc.tuple(fc.oneof(one, group), frame, pull), ([entry, stand, by]) => {
    const was = new Trial(IT, entry, stand);
    for (const path of entry.group ? ["it", "it/a", "it/b"] : ["it"]) {
      const before = was.grips(path);
      for (const [id, grip] of before) {
        if (!id.startsWith("size")) continue;
        const now = was.pulled(grip, by);
        const after = now.grips(path);
        const [stayed, stays] = [before, after].map((grips) => grips.get(opposite(id))!.at);
        const up = rotate(was.held.assembly.frames[path].q, [0, 0, 1]);
        for (const way of grip.ways) near([dot(way, stays)], [dot(way, stayed)], 2e-3, `${path}: beside ${id}`);
        if (!id.includes("z") && !entry.box)
          near([dot(up, footOf(now, path))], [dot(up, footOf(was, path))], 2e-3, "foot");
        if (grip.look === "corner") continue; // it keeps the proportions, or its sides are checked by themselves
        const [way] = grip.ways;
        const [length, asked] = [after.get(id)!.at, add(grip.at, by)].map((p) => dot(way, minus(p, stayed)));
        assert.ok(Math.abs(length - Math.max(asked, 0.05)) < 2e-3, `${path} ${id}: ${length}, not ${asked}`);
        pulls++;
      }
    }
  });
  assert.ok(pulls > 5000, `${pulls}`);
});

/** Where the frames in a thing are: its openings and parts, by name. */
const framesIn = (trial: Trial): Record<string, Pose> => trial.held.assembly.frames;

test("the openings of a box stay where they are as its sides are pulled, and go on through the same way", async () => {
  const box = fc.record({
    box: fc.tuple(some, some, some),
    openings: fc.dictionary(fc.constantFrom("a", "b"), opening),
  });
  await check(fc.tuple(box, scale, frame, pull), ([it, by, stand, away]) => {
    const was = new Trial(IT, { ...it, ...(by ? { scale: by } : {}), position: [0.3, 0, 1] }, stand);
    for (const [id, grip] of was.grips()) {
      if (!id.startsWith("size")) continue;
      const now = was.pulled(grip, away);
      const [before, after] = [was, now].map(({ held }) => held.assembly.openings);
      before.forEach((hole, i) => {
        // seen through the opening: where it is, and how wide and high; it goes through all of the box, however thick
        const flat = (v: Vec3) => v.map((some, axis) => (axis === thin(hole) ? 0 : some));
        near(flat(relative(hole.pose, after[i].pose).p), [0, 0, 0], by ? 5e-3 : 2e-3, `${id}: ${hole.name}`);
        near(flat(after[i].size), flat(hole.size), 2e-3, `${id}: how large ${hole.name} is`);
        assert.equal(thin(after[i]), thin(hole), `${id}: which way ${hole.name} goes`);
      });
    }
  });
  /** The axis an opening goes through: the one it says, or that along which its box is the thinnest. */
  function thin({ name, spec }: { name: string; spec: WorldObject }): number {
    const { through } = spec.openings![name.split("/")[1]];
    return through ? "xyz".indexOf(through) : spec.box!.indexOf(Math.min(...spec.box!));
  }
});

test("a piece of a face goes where it is pulled, an edge of it leaves the opposite one, and none leaves the face", async () => {
  const wall = fc.record({ size: fc.tuple(cm(1, 4), cm(1, 3)), at: fc.tuple(cm(-1, 1), cm(-1, 1)) });
  await check(
    fc.tuple(wall, frame, pull),
    ([
      {
        size: [w, h],
        at,
      },
      stand,
      by,
    ]) => {
      const hole = { at, size: [0.4, 0.3] as Vec2 };
      const was = new Trial(IT, { box: [w, 0.1, h], position: [0, 0, 1], openings: { hole } }, stand);
      const grips = was.grips();
      const { q } = framesIn(was).it;
      const [across, up] = [rotate(q, [1, 0, 0]), rotate(q, [0, 0, 1])];
      const rect = (trial: Trial) => {
        const { at: [x, z] = [0, 0], size } = (trial.held.entry as WorldObject).openings!.hole;
        return [x - size[0] / 2, x + size[0] / 2, z - size[1] / 2, z + size[1] / 2];
      };
      const [from, to, low, high] = rect(was);
      const [dx, dz] = [dot(across, by), dot(up, by)];
      /** As far as it can go: to the edge of the wall, and never to nothing. */
      const cases: Record<string, number[]> = {
        from: [Math.max(Math.min(from + dx, to - 0.05), Math.min(-w / 2, to - 0.05)), to, low, high],
        to: [from, Math.min(Math.max(to + dx, from + 0.05), Math.max(w / 2, from + 0.05)), low, high],
        low: [from, to, Math.max(Math.min(low + dz, high - 0.05), Math.min(-h / 2, high - 0.05)), high],
        high: [from, to, low, Math.min(Math.max(high + dz, low + 0.05), Math.max(h / 2, low + 0.05))],
      };
      for (const [edge, should] of Object.entries(cases)) {
        near(rect(was.pulled(grips.get(`opening hole ${edge}`)!, by)), should, 1e-3, edge);
      }
      const moved = rect(was.pulled(grips.get("opening hole middle")!, by));
      near([moved[1] - moved[0], moved[3] - moved[2]], [0.4, 0.3], 1e-3, "as large as it was");
      const inside = (v: number, half: number, most: number) => Math.max(Math.min(v, most - half), half - most);
      if (Math.abs(dx) > 1e-6) near([(moved[0] + moved[1]) / 2], [inside(at[0] + dx, 0.2, w / 2)], 1e-3, "across");
      if (Math.abs(dz) > 1e-6) near([(moved[2] + moved[3]) / 2], [inside(at[1] + dz, 0.15, h / 2)], 1e-3, "up");
    },
  );
});

const WALLS: ThingRef = { kind: "layout", name: "it" };
const path = fc
  .array(fc.tuple(cm(-6, 6), cm(-6, 6)), { minLength: 3, maxLength: 6 })
  .filter((points) => points.every((p, i) => far(p, points[(i + 1) % points.length]) > 1.5));

/** How far along a path each of its points is, of a closed one also the first when it comes back to that. */
function reached(points: Vec2[], closed: boolean): number[] {
  const all = closed ? [...points, points[0]] : points;
  const ends = [0];
  for (let i = 1; i < all.length; i++) ends.push(ends[i - 1] + far(all[i], all[i - 1]));
  return ends;
}
/** The stretch of a path that is `d` m along it, and the point there. */
function on(points: Vec2[], closed: boolean, d: number): { k: number; p: Vec2 } {
  const ends = reached(points, closed);
  const k = Math.max(ends.findIndex((end, i) => i > 0 && d <= end + 1e-9) - 1, 0);
  const [a, b] = [points[k], points[(k + 1) % points.length]];
  const part = (d - ends[k]) / (ends[k + 1] - ends[k]);
  return { k, p: [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part] };
}

test("a point of a path goes where it is pulled, and what is on a stretch stays there, as far from the other end", async () => {
  await check(
    fc.tuple(path, fc.boolean(), upright, pull, fc.boolean()),
    ([points, closed, stand, [x, y], rows]) => {
      const ends = reached(points, closed);
      const at = [0.2, 0.5, 0.8].map((part) => Math.round(part * ends.at(-1)! * 100) / 100);
      const doors = at.map((d, i) => [`door_${i}`, { at: [d, 0] as Vec2, size: [0.3, 1] as Vec2 }]);
      const skip = at.map((d): Vec2 => [d - 0.1, d + 0.1]);
      const object: WorldObject = { box: [1, 0.1, 2], position: [0, 0, 1] };
      const what = rows ? { every: 1, skip } : { stretch: true, openings: Object.fromEntries(doors) };
      const was = new Trial(WALLS, { along: { object, path: points, closed, ...what } }, stand);
      for (const [id, grip] of was.grips()) {
        const [, which, more] = /^point (\d+)( more)?$/.exec(id) ?? [];
        if (!which) continue;
        const i = Number(which);
        const { along: next } = was.pulled(grip, [x, y, 0]).held.entry as { along: AlongSpec };
        const there = inFrame(was.held.pose, add(grip.at, [x, y, 0]));
        near(next.path[i], there.slice(0, 2), 1e-3, id);
        const others = next.path.filter((_, k) => k !== i);
        assert.deepEqual(others, more ? points : points.filter((_, k) => k !== i));
        // the path with the point where it was: a new one is in the middle of its stretch
        const before = next.path.map((p, k) => (k === i ? (inFrame(was.held.pose, grip.at).slice(0, 2) as Vec2) : p));
        const [from, to] = [reached(before, closed), reached(next.path, closed)];
        at.forEach((d, n) => {
          const now = next.skip ? (next.skip[n][0] + next.skip[n][1]) / 2 : next.openings![`door_${n}`].at![0];
          const says = `${id}: what was at ${d} is at ${now}`;
          const { k, p } = on(before, closed, d);
          const length = to[k + 1] - to[k];
          const [starts, stops] = [k === i, (k + 1) % next.path.length === i];
          if (!starts && !stops) near(on(next.path, closed, now).p, p, 2e-3, says);
          if (starts) near([to[k + 1] - now], [Math.min(from[k + 1] - d, length)], 2e-3, says);
          else near([now - to[k]], [Math.min(d - from[k], length)], 2e-3, says);
        });
      }
    },
    800,
  );
});

const inFrame = (at: Pose, p: Vec3): Vec3 => relative(at, { p, q: HERE.q }).p;

test("a room is pulled larger by a wall: the opposite one and all doors stay, those in that wall go with it", async () => {
  const door = (wall: "n" | "s" | "e" | "w") =>
    fc.record({ wall: fc.constant(wall), at: cm(-0.4, 0.4), width: cm(0.3, 0.6), height: cm(1, 2) });
  const room = fc.record({
    size: fc.tuple(cm(2, 5), cm(2, 5)),
    height: fc.constant(2.5),
    wall: cm(0.05, 0.3),
    at: fc.tuple(cm(-1, 1), cm(-1, 1)),
    yaw: whole,
    doors: fc.tuple(door("n"), door("s"), door("e"), door("w")),
  });
  const sides: Record<string, string> = { "x+": "e", "x-": "w", "y+": "n", "y-": "s" };
  const facing: Record<string, string> = { n: "s", s: "n", e: "w", w: "e" };
  await check(fc.tuple(room, spot, turn, frame, pull), ([it, position, t, stand, away]) => {
    const was = new Trial(WALLS, { room: it, position, ...t }, stand);
    const before = was.grips();
    for (const [side, wall] of Object.entries(sides)) {
      const grip = before.get(`size ${side}`)!;
      const [out] = grip.ways;
      const by = dot(out, away);
      const now = was.pulled(grip, away);
      const after = now.grips();
      // it goes in as far as the doors that are in the walls beside it
      const { frames } = was.held.assembly;
      const edges = it.doors.flatMap(({ wall: other, width }) =>
        other === wall || other === facing[wall] ? [] : [dot(out, frames[`it/door_${other}_1`].p) + width / 2],
      );
      const gone = dot(out, minus(after.get(`size ${side}`)!.at, grip.at));
      const most = Math.max(by, Math.max(...edges) - dot(out, grip.at));
      near([gone], [most], 2e-3, `size ${side}`);
      near(after.get(`size ${opposite(side)}`)!.at, before.get(`size ${opposite(side)}`)!.at, 2e-3, "the other");
      for (const { wall: other } of it.doors) {
        const name = `it/door_${other}_1`;
        const moved = minus(framesIn(now)[name].p, framesIn(was)[name].p);
        near(
          moved,
          out.map((v) => (other === wall ? v * gone : 0)),
          3e-3,
          `${side}: ${name}`,
        );
      }
    }
  });
});

test("doors along a wall are pulled as far as the next one and the end of the wall, and no further", () => {
  const doors = [-2, 0, 1.5].map((at) => ({ wall: "s" as const, at, width: 1, height: 2 }));
  const room = { size: [6, 4] as Vec2, height: 2.5, wall: 0.1, at: [0, 0] as Vec2, yaw: 0, doors };
  const was = new Trial(WALLS, { room }, { position: [0, 0, 0] });
  const at = (id: string, by: number, step = 0) => {
    const next = was.pulled(was.grips().get(id)!, [by, 0, 0], step).held.entry as { room: typeof room };
    return next.room.doors.map((door) => [door.at, door.width]);
  };
  assert.deepEqual(at("door 1 middle", 9)[1], [0.5, 1]); // against the third
  assert.deepEqual(at("door 1 middle", -9)[1], [-1, 1]);
  assert.deepEqual(at("door 2 to", 9)[2], [2.05, 2.1]); // to the corner of the walls
  assert.deepEqual(at("door 1 from", -0.3, 0.25)[1], [-0.125, 1.25]); // on the grid, as wide as that is
  assert.deepEqual(at("door 1 to", -9)[1], [-0.475, 0.05]);
  const higher = was.pulled(was.grips().get("door 0 high")!, [0, 0, 9]).held.entry as { room: typeof room };
  assert.equal(higher.room.doors[0].height, 2.5);
});

test("a joint starts where it is pulled to and goes as far, within its range; its pivot goes to a side next to it", async () => {
  await check(fc.tuple(shape, joint, frame, pull), ([s, j, stand, by]) => {
    const was = new Trial(IT, { ...s, position: [0, 0, 0], joint: j }, stand);
    const grips = was.grips();
    const jointOf = (trial: Trial) => (trial.held.entry as WorldObject).joint!;
    const start = grips.get("start");
    if (start) {
      const now = was.pulled(start, by);
      const v = jointOf(now).start!;
      const [low, high] = j.range ?? (j.type === "hinge" ? [-180, 180] : [-Infinity, Infinity]);
      assert.ok(v >= low && v <= high);
      if (v > low && v < high) {
        // of all it can reach that is the point next to where it was pulled to
        const after = now.grips().get("start")!.at;
        const off = (p: Vec3) => far(p, add(start.at, by));
        for (const more of [-2, 2]) {
          const other = { ...jointOf(now), start: v + (j.type === "hinge" ? more : more / 50) };
          if (other.start < low || other.start > high) continue;
          const beside = new Trial(IT, { ...(now.held.entry as WorldObject), joint: other }, stand);
          assert.ok(off(after) < off(beside.grips().get("start")!.at) + 1e-3, `${v} or ${other.start}`);
        }
      }
    }
    for (const id of ["range low", "range high"]) {
      const grip = grips.get(id);
      if (!grip) continue;
      const next = jointOf(was.pulled(grip, by));
      const { range } = next;
      const now = jointStart(next);
      assert.ok(range![0] < range![1] && now >= range![0] && now <= range![1], JSON.stringify(range));
      if (j.type === "hinge") assert.ok(range![0] >= -180 && range![1] <= 180);
    }
  });
  const leaf: WorldObject = { box: [1, 0.05, 2], position: [0, 0, 1], joint: { type: "hinge", at: [0.3, 0, 0] } };
  const was = new Trial(IT, leaf, { position: [0, 0, 0] });
  const pivot = (by: number) =>
    (was.pulled(was.grips().get("pivot")!, [by, 0, 0], 0.05).held.entry as WorldObject).joint!.at;
  assert.deepEqual(
    [pivot(0.19), pivot(-0.31), pivot(-0.1)],
    [
      [0.5, 0, 0],
      [0, 0, 0],
      [0.2, 0, 0],
    ],
  );
});

test("a grip goes where it is seen under the mouse: along its ways, those that can be told apart from there", async () => {
  const way = turn.map((t) => rotate(poseOf({ position: [0, 0, 0], ...t }).q, [1, 0, 0]));
  await check(fc.tuple(spot, turn, spot, way), ([at, t, from, sight]) => {
    const { q } = poseOf({ position: [0, 0, 0], ...t });
    const ways = [rotate(q, [1, 0, 0]), rotate(q, [0, 1, 0]), rotate(q, [0, 0, 1])];
    const line: Sight = { from, way: sight };
    /** How far a point is beside the line of sight. */
    const beside = (p: Vec3) => {
      const by = minus(p, from);
      return far(
        by,
        sight.map((v) => v * dot(by, sight)),
      );
    };
    const two = reach({ at, ways }, line);
    assert.ok(two && beside(two) < 1e-6, "in a plane it gets there"); // two of three are always seen as ways
    const [only] = ways;
    const one = reach({ at, ways: [only] }, line);
    const straight = Math.hypot(...minus(only, sight.map((v) => v * dot(only, sight)) as Vec3));
    assert.equal(!!one, straight > 0.35, "a way that goes where one looks is none");
    if (!one) return;
    for (const more of [-0.01, 0.01]) {
      assert.ok(beside(one) <= beside(add(one, only.map((v) => v * more) as Vec3)) + 1e-9, "the point next to it");
    }
  });
  // from above a door in a wall goes along the wall, and a hatch in a floor both ways
  const above: Sight = { from: [3, 4, 9], way: [0, 0, -1] };
  near(
    reach(
      {
        at: [1, 0, 1],
        ways: [
          [1, 0, 0],
          [0, 0, 1],
        ],
      },
      above,
    )!,
    [3, 0, 1],
    1e-9,
    "door",
  );
  near(
    reach(
      {
        at: [1, 0, 1],
        ways: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      },
      above,
    )!,
    [3, 4, 1],
    1e-9,
    "hatch",
  );
  assert.equal(reach({ at: [1, 0, 1], ways: [[0, 0, 1]] }, above), undefined);
});

test("a view's two points are pulled each by itself, and in the middle both; what it sees is drawn from the one to the other", async () => {
  const seen = fc.record({ position: spot, look_at: spot, fov: fc.integer({ min: 20, max: 120 }) });
  await check(fc.tuple(seen, frame, pull), ([v, stand, by]) => {
    const was = new Trial({ kind: "view", name: "it" }, v, stand);
    const points = (trial: Trial) =>
      pointsOf(trial.held.entry as WorldView).map((p) => compose(trial.held.frame, { p, q: HERE.q }).p);
    const [eye, target] = points(was);
    const grips = was.grips();
    const [moved, stays] = [(p: Vec3) => add(p, by), (p: Vec3) => p];
    for (const [id, [first, second]] of Object.entries({
      eye: [moved, stays],
      look_at: [stays, moved],
      both: [moved, moved],
    })) {
      const now = points(was.pulled(grips.get(id)!, by));
      near(now[0], first(eye), 2e-3, `${id}: where it is`);
      near(now[1], second(target), 2e-3, `${id}: what it looks at`);
    }
    near(
      grips.get("both")!.at,
      eye.map((v, i) => (v + target[i]) / 2),
      1e-9,
      "the middle",
    );
    if (far(eye, target) < 0.1) return;
    const [sight, ...edges] = gripsOf(was.held).lines;
    near(sight[0], eye, 1e-9, "from");
    near(sight[1], target, 1e-9, "to");
    const way = minus(target, eye);
    const across = edges.slice(0, 4).map(([from, corner]) => (near(from, eye, 1e-9, "an edge"), minus(corner, target)));
    for (const off of across) near([dot(off, way)], [0], 1e-6, "its picture is as far off as what it looks at");
    const [left, right, , low] = across;
    const wide = 2 * far(eye, target) * Math.tan((v.fov * Math.PI) / 360);
    near([far(left, right), far(left, low)], [wide, (wide * 9) / 16], 1e-6, "its picture");
  });
  // on the grid of its frame, only what was moved
  const v: FixedView = { position: [0.1, 0.2, 1.6], look_at: [3, 0.2, 0], fov: 70 };
  const was = new Trial({ kind: "view", name: "it" }, v, { position: [1, 0, 0], yaw: 90 });
  const pulled = was.pulled(was.grips().get("look_at")!, [0, 0.4, 0], 0.25).held.entry;
  assert.deepEqual(pulled, { ...v, look_at: [3.5, 0.2, 0], parent: "stand" });
});

test("rows, grids and roads have their own points, and gaps in them are pieces of their path", () => {
  const object: WorldObject = { box: [0.2, 0.2, 1], position: [0, 0, 0.5] };
  const at: Turn & { position: Vec3 } = { position: [1, 2, 0], yaw: 90 };
  const pulled = (entry: Held["entry"], id: string, by: Vec3, step = 0): unknown => {
    const was = new Trial(WALLS, entry, at);
    const grip = was.grips().get(id);
    assert.ok(grip, `${id} of ${[...was.grips().keys()].join()}`);
    return Object.values(was.pulled(grip, by, step).held.entry)[0];
  };
  const row = { along: { object, path: [[0, 0], [4, 0], [4, 4]] as Vec2[], every: 1, skip: [[1.2, 1.8]] as Vec2[] } }; // prettier-ignore
  // its frame is turned by 90 degrees: along the path is along the world's y
  assert.deepEqual((pulled(row, "start", [0, 0.3, 0]) as typeof row.along & { start: number }).start, 0.8);
  assert.deepEqual((pulled(row, "every", [0, 0.5, 0]) as typeof row.along).every, 1.5);
  assert.deepEqual((pulled(row, "gap 0 to", [0, 0.4, 0]) as typeof row.along).skip, [[1.2, 2.2]]);
  assert.deepEqual((pulled(row, "gap 0 middle", [-3, 9, 0]) as typeof row.along).skip, [[6.7, 7.3]]); // round the corner
  const grid = { grid: { object, origin: [0, 0] as Vec2, count: [3, 1] as Vec2, step: [1, 1] as Vec2 } };
  assert.deepEqual((pulled(grid, "step", [5, 0.5, 0]) as typeof grid.grid).step, [1.5, 1]);
  assert.deepEqual((pulled(grid, "origin", [-0.3, 0.6, 0], 0.25) as typeof grid.grid).origin, [0.5, 0.25]);
  const road = { road: { tile: "lib/road", from: [0, 0] as Vec2, to: [6, 0] as Vec2, skip: [[1, 2]] as Vec2[] } };
  assert.deepEqual(pulled(road, "point 0", [0, -2, 0]), { ...road.road, from: [-2, 0], skip: [[3, 4]] });
  assert.deepEqual(pulled(road, "point 1", [0, 2, 0]), { ...road.road, to: [8, 0] });
});

// ------------------------------------------------------------------------------------ all of it moved, or turned

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: Vec3): Vec3 => a.map((v) => v / Math.hypot(...a)) as Vec3;
/** The same turn: q and -q are one. */
const sameTurn = (a: Pose, b: Pose, eps: number, what: string) =>
  assert.ok(Math.abs(a.q.reduce((sum, v, i) => sum + v * b.q[i], 0)) > 1 - eps, what);
const seenFrom = (eye: Vec3, p: Vec3): Sight => ({ from: eye, way: unit(minus(p, eye)) });
/** Where it is after the pointer took a grip and went on, as src/webview/editor/hand.ts has it. */
function led(grip: Grip<Pose>, from: Sight, to: Sight, keep = false): Pose {
  const own = grip.taken?.(from) ?? grip;
  const start = reach(own, from) ?? own.at;
  return own.pull(add(own.at, minus(reach(own, to) ?? start, start)), 0, keep);
}
const direction = fc.tuple(whole, fc.integer({ min: -89, max: 89 })).map(([yaw, up]) => {
  const [a, b] = [(yaw * Math.PI) / 180, (up * Math.PI) / 180];
  return [Math.cos(a) * Math.cos(b), Math.sin(a) * Math.cos(b), Math.sin(b)] as Vec3;
});
const longer = (a: Vec3, by: number): Vec3 => a.map((v) => v * by) as Vec3;

test("an arrow changes one number of where a thing is, a plane two, on the grid of the frame it is in: no others", async () => {
  await check(fc.tuple(frame, frame, pull, direction), ([stand, own, by, way]) => {
    const [around, pose] = [poseOf(stand), compose(poseOf(stand), poseOf(own))];
    const movers = moversOf({ frame: around, pose }, "move", 0.5, add(pose.p, longer(way, 6)));
    const along = relative({ ...around, p: [0, 0, 0] }, { ...HERE, p: by }).p;
    for (const { id, at, pull, look, axis, line } of movers) {
      const now = relative(around, pull(add(at, by), 0.25));
      const should = own.position.map((v, i) =>
        id.split(" ")[1].includes("XYZ"[i]) && Math.abs(along[i]) > 1e-9 ? snapValue(v + along[i], 0.25) : v,
      );
      near(now.p, should, 1e-6, id);
      sameTurn(now, poseOf(own), 1e-12, `${id} turns nothing`);
      if (look !== "arrow") continue;
      const tip = add(pose.p, longer(rotate(around.q, [axis === "X" ? 1 : 0, axis === "Y" ? 1 : 0, axis === "Z" ? 1 : 0]), 0.5)); // prettier-ignore
      near(at, tip, 1e-9, "it goes along that axis, as long as was said");
      near(line!.flat(), [...pose.p, ...tip], 1e-9, "from the thing to its tip");
    }
    assert.deepEqual(movers.slice(0, 3).map(({ id }) => id).concat(movers.at(-1)!.id), ["move X", "move Y", "move Z", "move XYZ"]); // prettier-ignore
  });
  const from = (eye: Vec3) => moversOf({ frame: HERE, pose: HERE }, "move", 1, eye).map(({ id }) => id);
  const planes = (eye: Vec3) => from(eye).filter((id) => /^move ..$/.test(id));
  assert.deepEqual(planes([4, 5, 6]), ["move YZ", "move XZ", "move XY"]);
  assert.deepEqual(planes([4, 5, 0]), ["move YZ", "move XZ"]); // the level one is seen from its edge
  assert.deepEqual(planes([0, 0, 6]), ["move XY"]);
});

test("a ring turns a thing about its own axis as far as the pointer goes round it: one angle, a whole number", async () => {
  let turns = 0;
  const some = fc.nat({ max: 32 });
  await check(fc.tuple(frame, frame, direction, some, some), ([stand, own, way, a, b]) => {
    const [around, pose] = [poseOf(stand), compose(poseOf(stand), poseOf(own))];
    const eye = add(pose.p, longer(way, 6));
    const rings = moversOf({ frame: around, pose }, "turn", 0.75, eye);
    assert.deepEqual(rings.map(({ id }) => id), ["turn X", "turn Y", "turn Z"]); // prettier-ignore
    for (const ring of rings) {
      const line = ring.line!;
      for (const p of line) near([far(p, pose.p)], [0.75], 1e-9, "as large as was said");
      const now = led(ring, seenFrom(eye, line[a]), seenFrom(eye, line[b]));
      near(now.p, pose.p, 1e-9, "it stays where it is");
      const axle = unit(cross(minus(line[8], pose.p), minus(line[24], pose.p)));
      const spin = (at: Pose) => rotate(at.q, rotate(relative(pose, HERE).q, axle));
      near(spin(now), axle, 1e-6, "it turns about the middle of the ring");
      if (Math.abs(dot(axle, seenFrom(eye, line[a]).way)) < 0.55) continue; // from its edge: below
      const point = compose(now, relative(pose, { ...HERE, p: line[a] })).p;
      near(point, line[b], 0.75 * ((0.51 * Math.PI) / 180), "what was taken is under the pointer, to half a degree");
      turns++;
    }
  });
  assert.ok(turns > 1500, `${turns}`);

  // each its own of the three numbers that world.yaml has
  const pose = poseOf({ position: [1, 2, 3], rotation: [10, 20, 30] });
  const after = (id: string, degrees: number, keep = false) => {
    const seen = (eye: Vec3) => moversOf({ frame: HERE, pose }, "turn", 1, eye).find((it) => it.id === id)!;
    const spoke = (i: number, line = seen([9, 9, 9]).line!) => minus(line[i], pose.p);
    const axle = unit(cross(spoke(8), spoke(24)));
    const eye = add(pose.p, longer(axle, 8)); // right in front of it
    const from = seen(eye).line![16];
    const to = add(pose.p, rotate(about(axle, degrees), minus(from, pose.p)));
    return turnOf(led(seen(eye), seenFrom(eye, from), seenFrom(eye, to), keep).q, 6);
  };
  assert.deepEqual(after("turn X", 25), { rotation: [35, 20, 30] });
  assert.deepEqual(after("turn Y", 25), { rotation: [10, 45, 30] });
  assert.deepEqual(after("turn Z", 25.3), { rotation: [10, 20, 55] });
  assert.deepEqual(after("turn Z", 25, true), { rotation: [10, 20, 60] }); // with Shift one in 15
});

test("a ring that is seen from its edge turns as far as the pointer goes across it", () => {
  const pose = poseOf({ position: [0, 0, 1], yaw: 40 });
  const eye: Vec3 = [0, -6, 1.5];
  const ring = moversOf({ frame: HERE, pose }, "turn", 0.75, eye).find(({ id }) => id === "turn Z")!;
  const front: Vec3 = [0, -0.75, 1];
  near(ring.at, front, 1e-9, "its front is towards the eye");
  for (const right of [-0.5, 0.3, 1.2]) {
    const { q } = led(ring, seenFrom(eye, front), seenFrom(eye, add(front, [right, 0, 0])));
    const { yaw } = turnOf(q, 3) as { yaw: number };
    near(
      [yaw],
      [40 + Math.round((right / 0.75) * (180 / Math.PI))],
      1.01,
      "its front goes to the right, and it with that",
    );
  }
});

test("what only turns about the vertical has one ring, however the frame leans that it is given in", async () => {
  await check(fc.tuple(frame, upright, direction), ([stand, own, way]) => {
    const pose = poseOf(own);
    const eye = add(pose.p, longer(way, 6));
    const [ring, ...more] = moversOf({ frame: poseOf(stand), pose, upright: true }, "turn", 1, eye);
    assert.deepEqual([ring.id, more.length], ["turn Z", 0]);
    near(ring.line!.map((p) => p[2]), ring.line!.map(() => pose.p[2]), 1e-9, "it lies level"); // prettier-ignore
    const to = add(pose.p, rotate(about([0, 0, 1], 20), minus(ring.line![16], pose.p)));
    const { q } = led(ring, seenFrom(eye, ring.line![16]), seenFrom(eye, to));
    assert.ok("yaw" in turnOf(q, 6), "it stands upright after, too");
  });
});

test("a part is put anywhere, whatever group it is in, and the other parts stay", async () => {
  await check(fc.tuple(group, frame, frame), ([entry, stand, to]) => {
    const was = new Trial(IT, entry, stand);
    for (const [path, other] of [
      ["it/a", "it/b"],
      ["it/b", "it/a"],
    ]) {
      // prettier-ignore
      const own = partStand(was.held, path)!;
      assert.deepEqual(own.put(own.stand.pose), was.held.entry, "where it is it is as it is written");
      const goal = compose(own.stand.frame, poseOf(to));
      const now = new Trial(IT, own.put(goal), stand);
      const { pose } = partStand(now.held, path)!.stand;
      near(pose.p, goal.p, 1e-3, path);
      sameTurn(pose, goal, 1e-9, path);
      const [is, before] = [now, was].map((trial) => trial.held.assembly.frames[other]);
      near(is.p, before.p, 1e-9, other);
      sameTurn(is, before, 1e-12, other);
    }
  });
  assert.equal(partStand(new Trial(IT, { box: [1, 1, 1], position: [0, 0, 0] }, { position: [0, 0, 0] }).held, "it/no"), undefined); // prettier-ignore
});
