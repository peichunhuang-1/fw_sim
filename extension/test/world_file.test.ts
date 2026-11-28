// Unit tests for world.yaml (src/world_file.ts): what it holds, what is refused, and that an edit keeps the rest.
//   npm test

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { checkWorld, defaultWorldText, freeSpot, GEO_ORIGIN, loadWorld, locateWorld, setEntry, wire, WORLD_FILE, WorldError } from "../src/world_file";

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-world-"));

test("the default world: every key with its default, and nothing in it", () => {
  const dir = path.join(scratch(), "yard");
  fs.mkdirSync(dir);
  const file = path.join(dir, WORLD_FILE);
  fs.writeFileSync(file, defaultWorldText("yard"));
  const w = loadWorld(file);
  assert.deepEqual([w.name, w.physicsDt, w.geoOrigin, w.ground, w.light, w.objects, w.robots, w.folder],
    ["yard", 0.002, GEO_ORIGIN, true, 1000, {}, {}, dir]);
});

test("a world with objects and robots; name defaults to the folder's", () => {
  const w = checkWorld({
    fw_world: 1, physics_dt: 0.001, geo_origin: { lat: 25 }, ground: false, light: 0,
    objects: { wall: { box: [0.2, 4, 2], position: [3, 0, 1] } },
    robots: { r1: { robot: "rover", position: [0, 1, 0], yaw: 90 }, r2: { robot: "rover" } },
  }, "/tmp/somewhere/w/world.yaml");
  assert.equal(w.name, "w");
  assert.deepEqual(w.geoOrigin, { ...GEO_ORIGIN, lat: 25 });
  assert.deepEqual(w.robots.r2, { robot: "rover", position: [0, 0, 0], yaw: 0 });
  assert.deepEqual(freeSpot(w), [0, 2, 0]); // r2 at y 0, r1 at y 1
  const j = wire(w, (r) => `/robots/${r}/robot.yaml`);
  assert.deepEqual(j.robots, { r1: { robot_yaml: "/robots/rover/robot.yaml", position: [0, 1, 0], yaw: 90 },
                               r2: { robot_yaml: "/robots/rover/robot.yaml", position: [0, 0, 0], yaw: 0 } });
  assert.deepEqual([j.fw_world, j.physics_dt, j.ground, j.light], [1, 0.001, false, 0]);
});

test("what is refused, and why", () => {
  const bad: [unknown, RegExp][] = [
    [{}, /fw_world: 1 is required/],
    [{ fw_world: 1, extra: 1 }, /unknown key extra/],
    [{ fw_world: 1, physics_dt: 0 }, /physics_dt must be/],
    [{ fw_world: 1, geo_origin: { lat: 91 } }, /geo_origin must be/],
    [{ fw_world: 1, ground: "yes" }, /ground must be true or false/],
    [{ fw_world: 1, objects: { Wall: { box: [1, 1, 1] } } }, /objects.Wall: a name uses only a-z, 0-9 and _/],
    [{ fw_world: 1, objects: { wall: { box: [1, 0, 1] } } }, /box must be \[x, y, z\], each above 0/],
    [{ fw_world: 1, robots: { r1: { robot: "Rover" } } }, /robots.r1 must be \{ robot:/],
    [{ fw_world: 1, robots: { "R-1": { robot: "rover" } } }, /a robot's name uses only a-z, 0-9 and _/],
    [{ fw_world: 1, robots: { r1: { robot: "rover", position: [0, 0] } } }, /position must be \[x, y, z\]/],
  ];
  for (const [d, says] of bad) assert.throws(() => checkWorld(d, "w.yaml"), (e: Error) => e instanceof WorldError && says.test(e.message), JSON.stringify(d));
});

test("an edit writes one entry and keeps the rest of the file, comments too", () => {
  const dir = scratch();
  const file = path.join(dir, WORLD_FILE);
  fs.writeFileSync(file, defaultWorldText("x"));
  setEntry(file, "robots", "r1", { robot: "rover", position: [0, 0, 0], yaw: 0 });
  setEntry(file, "robots", "r2", { robot: "rover", position: [0, 1, 0], yaw: 0 });
  setEntry(file, "objects", "wall", { box: [0.2, 4, 2], position: [3, 0, 1] });
  setEntry(file, "robots", "r1", undefined);
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /# where the world's \(0, 0, 0\) is on Earth/);
  assert.match(text, /r2: \{ robot: rover, position: \[ 0, 1, 0 \], yaw: 0 \}/);
  const w = loadWorld(file);
  assert.deepEqual(Object.keys(w.robots), ["r2"]);
  assert.deepEqual(w.objects.wall, { box: [0.2, 4, 2], position: [3, 0, 1] });
  assert.equal(parse(text).name, "x");
  assert.throws(() => setEntry(file, "robots", "r3", { robot: "Bad", position: [0, 0, 0], yaw: 0 }), WorldError);
  assert.deepEqual(Object.keys(loadWorld(file).robots), ["r2"], "a refused edit writes nothing");
});

test("which world a window has", () => {
  const a = scratch(), b = scratch(), c = scratch();
  fs.writeFileSync(path.join(a, WORLD_FILE), defaultWorldText("a"));
  fs.writeFileSync(path.join(b, WORLD_FILE), defaultWorldText("b"));
  assert.match(locateWorld([]).problem!, /no folder is open/);
  assert.match(locateWorld([c]).problem!, /no world.yaml in/);
  assert.equal(locateWorld([a, c]).file, path.join(a, WORLD_FILE));
  const two = locateWorld([a, b]);
  assert.ok(!two.file && /several folders/.test(two.problem!) && two.candidates.length === 2);
  assert.equal(locateWorld([a, b], path.join(b, WORLD_FILE)).file, path.join(b, WORLD_FILE));
});
