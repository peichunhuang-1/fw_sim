// Where the mouse takes a view in its panel (src/webview/viewer/mouse.ts): what is seen of it, whatever is up.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { compose, dot, HERE, longer, minus, type Pose, quatOf, rotate, unit } from "../src/shared/pose";
import type { Vec3 } from "../src/shared/types";
import { poseOfView } from "../src/shared/views";
import { type FreeView, orbited, panned, zoomed } from "../src/webview/viewer/mouse";

const metres = fc.integer({ min: -60, max: 60 }).map((v) => v / 10);
const vec = fc.tuple(metres, metres, metres);
const px = fc.integer({ min: -400, max: 400 });
const some = vec.filter((v) => v.some(Boolean));
/** What a view sees from, and how far; now and then it looks straight up or down. */
const view = fc
  .record({ look_at: vec, off: fc.oneof(some, fc.constantFrom<Vec3>([0, 0, 5], [0, 0, -5])), up: some })
  .map(({ look_at, off, up }): FreeView => ({ position: minus(look_at, longer(off, -1)), look_at, up, fov: 70 }));
const upright = view.map((v): FreeView => ({ ...v, up: [0, 0, 1] }));
const turned = fc.tuple(vec, fc.tuple(px, px, px)).map(([p, rotation]): Pose => ({ p, q: quatOf({ rotation }) }));

const inFrame = (frame: Pose, v: FreeView): FreeView => {
  const at = (p: Vec3): Vec3 => compose(frame, { p, q: HERE.q }).p;
  return { ...v, position: at(v.position), look_at: at(v.look_at), up: rotate(frame.q, v.up) };
};
const far = (a: Vec3, b: Vec3) => Math.hypot(...minus(a, b));
const same = (a: FreeView, b: FreeView) =>
  assert.ok(far(a.position, b.position) < 1e-6 && far(a.look_at, b.look_at) < 1e-6, JSON.stringify([a, b]));
/** By how many degrees the picture of one is turned from that of the other. */
const between = (a: FreeView, b: FreeView): number => {
  const [p, q] = [poseOfView(a).q, poseOfView(b).q];
  return (Math.acos(Math.min(1, Math.abs(p.reduce((sum, v, i) => sum + v * q[i], 0)))) * 360) / Math.PI;
};
const over = (v: FreeView): number => Math.asin(dot(unit(minus(v.position, v.look_at)), unit(v.up)));

test("a drag goes round what is looked at: as far as before, sideways about what is up, never over the top", async () => {
  await fc.assert(
    fc.property(view, px, px, (v, dx, dy) => {
      const is = orbited(v, dx, dy);
      assert.deepEqual([is.look_at, is.up, is.fov], [v.look_at, v.up, v.fov]);
      assert.ok(Math.abs(far(is.position, is.look_at) - far(v.position, v.look_at)) < 1e-9);
      const [was, now] = [over(v), over(is)];
      assert.ok(Math.abs(now - Math.max(-1.5, Math.min(was + dy * 0.005, 1.5))) < 1e-6, `${was} ${now}`);
      // there and back again, if it was not at the top
      if (Math.max(Math.abs(was), Math.abs(was + dy * 0.005)) < 1.5) same(orbited(orbited(is, 0, -dy), -dx, 0), v);
    }),
    { numRuns: 1000, seed: 1 },
  );
});

test("a small drag changes the picture a little, also of a view from straight above", async () => {
  await fc.assert(
    fc.property(upright, fc.constantFrom(-1, 0, 1), fc.constantFrom(-1, 0, 1), (v, dx, dy) => {
      const steep = Math.abs(over(v)) > 1.5; // brought to 86 degrees over level
      assert.ok(between(orbited(v, dx, dy), v) < (steep ? 4.6 : 0.5), `${between(orbited(v, dx, dy), v)}`);
    }),
    { numRuns: 1000, seed: 2 },
  );
  const top: FreeView = { position: [0, 0, 9], look_at: [0, 0, 0], up: [0, 0, 1], fov: 70 };
  assert.ok(between(orbited(top, 0, -1), top) < 4.6);
});

test("whatever frame a view is given in, the mouse does the same to its picture", async () => {
  await fc.assert(
    fc.property(upright, turned, px, px, (v, frame, dx, dy) => {
      if (Math.abs(over(v)) > 1.57) return; // x of the frame is up there
      for (const moved of [
        (it: FreeView) => orbited(it, dx, dy),
        (it: FreeView) => panned(it, dx, dy, 1280),
        (it: FreeView) => zoomed(it, dy),
      ]) {
        same(moved(inFrame(frame, v)), inFrame(frame, moved(v)));
      }
    }),
    { numRuns: 1000, seed: 3 },
  );
});

test("what it looks at stays under the pointer that shifts it, and the wheel brings it nearer", () => {
  const v: FreeView = { position: [-2, 0, 0], look_at: [0, 0, 0], up: [0, 0, 1], fov: 90 };
  // 90 degrees wide at 2 m: the picture is 4 m wide there; right is -y
  assert.deepEqual(
    panned(v, 100, 0, 400).look_at.map((x) => Math.round(x * 1e6) / 1e6 || 0),
    [0, 1, 0],
  );
  assert.deepEqual(
    panned(v, 0, 100, 400).look_at.map((x) => Math.round(x * 1e6) / 1e6 || 0),
    [0, 0, 1],
  );
  assert.ok(far(zoomed(v, -100).position, v.look_at) < 2 && far(zoomed(v, 100).position, v.look_at) > 2);
  assert.ok(Math.abs(far(zoomed(v, -1e6).position, v.look_at) - 0.1) < 1e-9);
  assert.ok(Math.abs(far(zoomed(v, 1e6).position, v.look_at) - 500) < 1e-9);
});
