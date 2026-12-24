// Unit tests for when a view's pictures are shown (src/webview/viewer/playout.ts).

import * as assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DELAY_MS, Playout } from "../src/webview/viewer/playout";

class Picture {
  closed = 0;
  constructor(readonly stamp: number) {}
  close() {
    this.closed++;
  }
}

/** Pictures every 1/60 s, each `lateness(i)` ms late, on a 60 Hz screen: the stamps shown at each refresh. */
function play(lateness: (i: number) => number, n = 600): { shown: number[]; pictures: Picture[]; delay: number } {
  const p = new Playout<Picture>();
  const pictures = Array.from({ length: n }, (_, i) => new Picture((i * 1000) / 60));
  const arrivals = pictures
    .map((pic, i) => ({ pic, at: 5000 + pic.stamp + lateness(i) }))
    .map((a, i, all) => ({ ...a, at: Math.max(...all.slice(0, i + 1).map((b) => b.at)) })); // one connection: in order
  const shown: number[] = [];
  let last = NaN;
  for (let vsync = 5000.3; vsync < 5000 + (n * 1000) / 60; vsync += 1000 / 60) {
    while (arrivals.length && arrivals[0].at <= vsync) {
      const a = arrivals.shift()!;
      p.push(a.pic, a.pic.stamp, a.at);
    }
    last = p.take(vsync)?.stamp ?? last;
    if (vsync > 6000) shown.push(last);
  }
  return { shown, pictures, delay: p.delay };
}
const uneven = (shown: number[]) =>
  shown.slice(1).filter((s, i) => Math.abs(s - shown[i] - 1000 / 60) > 1).length / shown.length;

test("pictures that come unevenly are shown evenly", () => {
  const late = (i: number) => [0, 14, 3, 25, 9, 1, 19][i % 7];
  const { shown, delay } = play(late);
  assert.ok(uneven(shown) < 0.02, `${uneven(shown)}`);
  assert.ok(delay <= 25, `${delay}`);
});

test("pictures that come evenly do not wait", () => {
  const { shown, delay } = play(() => 0);
  assert.ok(delay < 0.01);
  assert.ok(uneven(shown) < 0.02);
});

test("one very late picture does not make the rest wait as long, and none waits without end", () => {
  assert.ok(play((i) => (i === 300 ? 400 : 0)).delay < 1);
  assert.ok(play((i) => (i % 3) * 400).delay <= MAX_DELAY_MS);
});

test("in a hurry the newest is shown at once; what is left out is closed, once", () => {
  const p = new Playout<Picture>();
  const pics = [0, 10, 20].map((s) => new Picture(s));
  pics.forEach((pic, i) => p.push(pic, pic.stamp, 100 + 30 * i));
  assert.equal(p.take(160, true), pics[2]);
  assert.deepEqual(
    pics.map((x) => x.closed),
    [1, 1, 0],
  );
  assert.equal(p.take(1000), undefined);
});

test("a clock that starts over, and more pictures than a decoder can lend", () => {
  const p = new Playout<Picture>();
  const old = new Picture(1e6);
  p.push(old, old.stamp, 100);
  const many = Array.from({ length: 12 }, (_, i) => new Picture(i));
  for (const m of many) p.push(m, m.stamp, 200);
  assert.equal(old.closed, 1);
  assert.equal(many.filter((m) => m.closed).length, 4);
  assert.equal(p.take(1000), many[11]);
});
