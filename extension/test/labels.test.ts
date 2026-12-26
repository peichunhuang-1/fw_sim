// Unit tests for where the names go on the World Editor's canvas (src/webview/editor/labels.ts).

import * as assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { type Label, placeLabels, type Point } from "../src/webview/editor/labels";

const LINE = 13; // px, a line of text
const WIDE = 600; // px, the canvas
const widthOf = ({ text }: Label): number => 6 * text.length;
const label = (text: string, over: Point[], more: Partial<Label> = {}): Label => ({
  ...{ text, color: "", font: "", over },
  ...more,
});
const box = (x: number, y: number, w: number, h: number, yaw = 0): Point[] =>
  [
    [-w, -h],
    [w, -h],
    [w, h],
    [-w, h],
  ].map(([dx, dy]) => [
    x + (dx * Math.cos(yaw) - dy * Math.sin(yaw)) / 2,
    y + (dx * Math.sin(yaw) + dy * Math.cos(yaw)) / 2,
  ]);
const where = (labels: Label[], lines = 3) =>
  Object.fromEntries(placeLabels(labels, widthOf, WIDE, lines).map(({ label, x, y }) => [label.text, [x, y]]));

test("a long wall's name is right above it, whichever way it runs", () => {
  assert.deepEqual(where([label("wall_n", box(300, 200, 400, 6))]), { wall_n: [300, 192] }); // not 200 px up
  assert.deepEqual(where([label("wall_e", box(300, 200, 6, 400))]), { wall_e: [300, -5] });
  const [x, y] = where([label("wall_d", box(300, 200, 400, 6, Math.PI / 4))]).wall_d;
  assert.equal(x, 300);
  assert.ok(y > 160 && y < 185, `${y}`); // over its middle, not over its upper end at 58
});

test("a name in another's way goes along what it names, as far as that is in view", () => {
  const [wall, floor] = [box(300, 200, 400, 6), box(300, 350, 400, 300)];
  const middle = label("lamp", box(300, 203, 10, 10));
  assert.deepEqual(where([middle, label("wall", wall)]), { lamp: [300, 193], wall: [253, 192] });
  assert.deepEqual(where([middle, label("wall", wall), label("floor", floor)]), {
    ...{ lamp: [300, 193], wall: [347, 192], floor: [253.75, 195] },
  });
  assert.deepEqual(where([label("wall", box(600, 200, 800, 6))]), { wall: [400, 192] }); // from 200 to beyond the canvas
  assert.deepEqual(where([label("far", box(800, 200, 100, 6)), label("left", box(-100, 200, 100, 6))]), {});
});

test("names in each other's way go up a line; the selected one stays, and what finds no room is left out", () => {
  const at = (text: string, more?: Partial<Label>) => label(text, [[100, 100]], more);
  assert.deepEqual(where([at("a"), at("b"), at("c"), at("d"), at("e")]), {
    ...{ a: [100, 95], b: [100, 82], c: [100, 69], d: [100, 56] },
  });
  assert.deepEqual(where([at("a"), at("b"), at("c")], 1), { a: [100, 95], b: [100, 82] });
  assert.deepEqual(where([at("a"), at("b", { first: true })]), { a: [100, 82], b: [100, 95] });
  assert.deepEqual(where([at("a", { warn: "red" }), label("b", [[112, 100]])]), { a: [100, 95], b: [112, 82] }); // the "!" too
});

test("a name goes above what is not to be written across, where that is in its way", () => {
  const named = (...clear: Point[][]) => where([label("a", [[100, 100]], { clear })]).a;
  const arrow = (x: number): Point[] => [
    [x, 120],
    [x + 2, 40],
  ];
  assert.deepEqual(named(arrow(100)), [100, 35]); // above its tip
  assert.deepEqual(named(arrow(140)), [100, 95]); // beside it
  const level = (y: number): Point[] => [
    [0, y],
    [200, y],
  ];
  assert.deepEqual(named(level(70)), [100, 95]); // the top of a ring, with room for the name in it
  assert.deepEqual(named(level(90), level(75)), [100, 70]); // out of the one's way, into the other's
});

test("whatever there is, no two names lie across each other, and each stands on or just above what it names", async () => {
  const number = (min: number, max: number) => fc.double({ min, max, noNaN: true });
  const some = fc.record({
    text: fc.string({ minLength: 1, maxLength: 20 }),
    over: fc
      .tuple(number(0, 400), number(0, 300), number(0, 200), number(0, 200), number(-4, 4))
      .map(([x, y, w, h, yaw]) => box(x, y, w, h, yaw)),
    first: fc.boolean(),
  });
  await fc.assert(
    fc.property(fc.array(some, { maxLength: 60 }), (all) => {
      const labels = all.map(({ text, over, first }) => label(text, over, { first }));
      const placed = placeLabels(labels, widthOf, WIDE, 3);
      placed.forEach(({ label, x, y }, i) => {
        const half = widthOf(label) / 2;
        for (const other of placed.slice(i + 1)) {
          const apart = Math.abs(other.x - x) >= half + widthOf(other.label) / 2 || Math.abs(other.y - y) >= LINE;
          assert.ok(apart, `${label.text} and ${other.label.text}`);
        }
        const [xs, ys] = [0, 1].map((i) => label.over.map((p) => p[i]));
        assert.ok(x >= Math.min(...xs) && x <= Math.max(...xs) && x >= 0 && x <= WIDE, `${label.text}: ${x} of ${xs}`);
        assert.ok(y <= Math.max(...ys) - 4 && y >= Math.min(...ys) - 6 - 3 * LINE, `${label.text}: ${y} of ${ys}`);
      });
      assert.ok(placed.length > 0 || labels.length === 0);
    }),
    { numRuns: 500, seed: 1 },
  );
});
