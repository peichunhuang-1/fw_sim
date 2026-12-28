// Unit tests for where the random use of the World Editor takes the things of a world to be (test/places.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { movedBy, placesOf } from "./places";

/** A world with a frame turned by `rotation`, and a view `v` as it says, written into a folder of its own. */
function places(rotation: string, v: string) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-places-"));
  try {
    const text = `fw_world: 1\nname: p\nobjects:\n  side: { box: [0.2, 0.2, 0.2], position: [0, 0, 0], rotation: ${rotation} }\nviews:\n  v: ${v}\n`;
    return placesOf(text, path.join(folder, "world.yaml")).get("view v")!.at;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test("a view put into a turned frame where it was, and turned as it was, stays; one that is not so moves", () => {
  const free = places("[0, 0, 0]", "{ position: [1, 0, 1], look_at: [2, 0, 1] }");
  // the frame turned about z: the view's points in it, and nothing else
  const turned = places("[0, 0, 90]", "{ position: [0, -1, 1], look_at: [0, -2, 1], parent: side }");
  assert.equal(movedBy(free, turned), undefined);
  // the frame turned about x: what is up in its picture is said, or the picture would be turned about the line of sight
  const rolled = { position: "[1, 1, 0]", look_at: "[2, 1, 0]", parent: "side" };
  const say = ({ position, look_at, parent }: typeof rolled, up = "") =>
    `{ position: ${position}, look_at: ${look_at}, parent: ${parent}${up} }`;
  assert.equal(movedBy(free, places("[90, 0, 0]", say(rolled, ", up: [0, 1, 0]"))), undefined);
  const unsaid = movedBy(free, places("[90, 0, 0]", say(rolled)));
  assert.ok(unsaid && unsaid.off < 1e-9 && unsaid.dot < 0.9, JSON.stringify(unsaid));
  // looking elsewhere from where it was
  const elsewhere = movedBy(free, places("[0, 0, 0]", "{ position: [1, 0, 1], look_at: [1, 1, 1] }"));
  assert.ok(elsewhere && elsewhere.dot < 0.9, JSON.stringify(elsewhere));
});
