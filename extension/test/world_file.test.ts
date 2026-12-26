// Unit tests for world.yaml (src/world/{schema,io,wire}.ts): what it holds, what is refused, and that an edit keeps the rest.
//   npm test

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { GEO_ORIGIN, WORLD_FILE } from "../src/shared/constants";
import { WorldError } from "../src/shared/errors";
import { defaultWorldText, loadWorld, locateWorld, setEntry } from "../src/world/io";
import { expandWorld } from "../src/world/layout_expand";
import { checkWorld, describeView } from "../src/world/schema";
import { freeSpot, wire, worldKey } from "../src/world/wire";

const WORLDC = path.resolve(__dirname, "../../../world/fw_world/authoring/worldc.cjs");
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-world-"));

test("the default world: every key with its default, and nothing in it", () => {
  const dir = path.join(scratch(), "yard");
  fs.mkdirSync(dir);
  const file = path.join(dir, WORLD_FILE);
  fs.writeFileSync(file, defaultWorldText("yard"));
  const w = loadWorld(file);
  assert.deepEqual(
    [w.name, w.physicsDt, w.geoOrigin, w.ground, w.light, w.objects, w.robots, w.folder],
    ["yard", 0.002, GEO_ORIGIN, true, 1000, {}, {}, dir],
  );
  assert.deepEqual(
    w.views,
    { overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: 70 } },
    "a view to look at it from",
  );
});

test("views: fixed and following, their defaults, what is refused, and what the world gets", () => {
  const w = checkWorld(
    {
      fw_world: 1,
      views: {
        top: { position: [0, 0, 10] },
        orbit: { position: [5, 0, 2], free: true },
        chase: { follow: "r1", smooth: 0.5 },
        cockpit: { follow: "r1", link: "cam_link", mode: "full", offset: [0, 0, 0.1], look_at: [1, 0, 0], fov: 90 },
      },
    },
    "/tmp/w/world.yaml",
  );
  assert.deepEqual(w.views.top, { position: [0, 0, 10], look_at: [0, 0, 0], fov: 70 });
  assert.deepEqual(w.views.chase, {
    follow: "r1",
    mode: "yaw",
    offset: [-3, 0, 1.5],
    look_at: [0, 0, 0],
    smooth: 0.5,
    fov: 70,
  });
  assert.equal((w.views.cockpit as { link: string }).link, "cam_link");
  assert.equal(describeView(w.views.top), "fixed at (0, 0, 10)");
  assert.deepEqual(w.views.orbit, { position: [5, 0, 2], look_at: [0, 0, 0], fov: 70, free: true });
  assert.equal(describeView(w.views.orbit), "free from (5, 0, 2)");
  assert.equal(describeView({ ...w.views.orbit, parent: "desk" }), "free from (5, 0, 2) in desk's frame");
  assert.equal(describeView(w.views.cockpit), "follows r1's cam_link (full)");
  assert.deepEqual(wire(w, (r) => r).views, w.views);
  const locked = checkWorld({ fw_world: 1, views: { v: { follow: "r1", locked: true } } }, "/tmp/w/world.yaml");
  assert.deepEqual(expandWorld(locked, new Map()).views.v, { ...w.views.chase, smooth: 0 });
  const bad: [unknown, RegExp][] = [
    [{ position: [0, 0, 1], follow: "r1" }, /must be \{ position/],
    [{}, /must be \{ position/],
    [{ position: [0, 0, 1], mode: "yaw" }, /mode is not for a view that has position/],
    [{ follow: "R1" }, /follow must be the name of a robot/],
    [{ follow: "r1", mode: "orbit" }, /mode must be one of full, yaw, world/],
    [{ follow: "r1", fov: 200 }, /fov must be degrees in \[1, 170\]/],
    [{ follow: "r1", smooth: -1 }, /smooth must be seconds/],
    [{ follow: "r1", zoom: 2 }, /unknown key zoom/],
    [{ follow: "r1", link: "" }, /link must be text/],
    [{ follow: "r1", free: true }, /free is not for a view that has follow/],
    [{ follow: "r1", parent: "desk" }, /parent is not for a view that has follow/],
    [{ position: [0, 0, 1], free: "yes" }, /free must be true or false/],
  ];
  for (const [v, says] of bad) {
    assert.throws(
      () => checkWorld({ fw_world: 1, views: { v } }, "w.yaml"),
      (e: Error) => e instanceof WorldError && says.test(e.message),
      JSON.stringify(v),
    );
  }
  // the views are no simulation: a world that differs only in them needs nothing at a pause
  const other = checkWorld({ fw_world: 1, views: { top: { position: [1, 1, 1] } } }, "/tmp/w/world.yaml");
  assert.equal(worldKey(other), worldKey(w));
  assert.notEqual(worldKey(checkWorld({ fw_world: 1, light: 5 }, "/tmp/w/world.yaml")), worldKey(w));
});

test("a world with objects and robots; name defaults to the folder's", () => {
  const w = checkWorld(
    {
      fw_world: 1,
      physics_dt: 0.001,
      geo_origin: { lat: 25 },
      ground: false,
      light: 0,
      objects: { wall: { box: [0.2, 4, 2], position: [3, 0, 1] } },
      robots: { r1: { robot: "rover", position: [0, 1, 0], yaw: 90 }, r2: { robot: "rover" } },
    },
    "/tmp/somewhere/w/world.yaml",
  );
  assert.equal(w.name, "w");
  assert.deepEqual(w.geoOrigin, { ...GEO_ORIGIN, lat: 25 });
  assert.deepEqual(w.robots.r2, { robot: "rover", position: [0, 0, 0], yaw: 0 });
  assert.deepEqual(freeSpot(w), [0, 2, 0]); // r2 at y 0, r1 at y 1
  const j = wire(w, (r) => `/robots/${r}/robot.yaml`);
  assert.deepEqual(j.robots, {
    r1: { robot_yaml: "/robots/rover/robot.yaml", position: [0, 1, 0], yaw: 90 },
    r2: { robot_yaml: "/robots/rover/robot.yaml", position: [0, 0, 0], yaw: 0 },
  });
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
  for (const [d, says] of bad)
    assert.throws(
      () => checkWorld(d, "w.yaml"),
      (e: Error) => e instanceof WorldError && says.test(e.message),
      JSON.stringify(d),
    );
});

test("an edit writes one entry and keeps the rest of the file, comments too", () => {
  const dir = scratch();
  const file = path.join(dir, WORLD_FILE);
  fs.writeFileSync(file, defaultWorldText("x"));
  setEntry(file, "robots", "r1", { robot: "rover", position: [0, 0, 0], yaw: 0 });
  setEntry(file, "robots", "r2", { robot: "rover", position: [0, 1, 0], yaw: 0 });
  setEntry(file, "objects", "wall", { box: [0.2, 4, 2], position: [3, 0, 1] });
  setEntry(file, "robots", "r1", undefined);
  setEntry(file, "views", "chase", {
    follow: "r2",
    mode: "yaw",
    offset: [-3, 0, 1.5],
    look_at: [0, 0, 0],
    smooth: 0.3,
    fov: 70,
  });
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /# spectator cameras/);
  assert.match(
    text,
    /^ {2}chase: \{ follow: r2, mode: yaw, offset: \[-3, 0, 1\.5\], look_at: \[0, 0, 0\], smooth: 0\.3, fov: 70 \}$/m,
    "one line",
  );
  assert.deepEqual(Object.keys(loadWorld(file).views), ["overview", "chase"]);
  assert.match(text, /# where the world's \(0, 0, 0\) is on Earth/);
  assert.match(text, /r2: \{ robot: rover, position: \[0, 1, 0\], yaw: 0 \}/);
  const w = loadWorld(file);
  assert.deepEqual(Object.keys(w.robots), ["r2"]);
  assert.deepEqual(w.objects.wall, { box: [0.2, 4, 2], position: [3, 0, 1] });
  assert.equal(parse(text).name, "x");
  assert.throws(() => setEntry(file, "robots", "r3", { robot: "Bad", position: [0, 0, 0], yaw: 0 }), WorldError);
  assert.deepEqual(Object.keys(loadWorld(file).robots), ["r2"], "a refused edit writes nothing");
});

test("an edit puts a new file in the old one's place: a link to it and its mode stay, nothing is left beside it", () => {
  const dir = scratch();
  const kept = path.join(dir, "kept");
  fs.mkdirSync(kept);
  const [link, file] = [path.join(dir, WORLD_FILE), path.join(kept, WORLD_FILE)];
  fs.writeFileSync(file, defaultWorldText("x"));
  fs.chmodSync(file, 0o600); // less than a new one gets
  fs.symlinkSync(file, link);
  const before = fs.openSync(file, "r"); // who reads it now has the old one to the end
  setEntry(link, "objects", "crate", { box: [1, 1, 1], position: [0, 0, 0.5] });
  assert.deepEqual([Object.keys(loadWorld(file).objects), fs.readlinkSync(link)], [["crate"], file]);
  assert.equal(fs.readFileSync(before, "utf8"), defaultWorldText("x"));
  fs.closeSync(before);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(kept), [WORLD_FILE]);
});

test("a folder that takes no new file: world.yaml is written over; one that is only to be read is refused", (t) => {
  if (process.getuid?.() === 0) return t.skip("root may write everything");
  const dir = scratch();
  const file = path.join(dir, WORLD_FILE);
  fs.writeFileSync(file, defaultWorldText("x"));
  fs.chmodSync(dir, 0o555);
  setEntry(file, "objects", "crate", { box: [1, 1, 1], position: [0, 0, 0.5] });
  fs.chmodSync(dir, 0o755);
  assert.deepEqual(Object.keys(loadWorld(file).objects), ["crate"]);
  fs.chmodSync(file, 0o444);
  assert.throws(() => setEntry(file, "objects", "crate", undefined), /EACCES/);
  assert.deepEqual(Object.keys(loadWorld(file).objects), ["crate"]);
});

test("a disk that takes only part of an edit: world.yaml stays as it was, and the error says so", () => {
  const dir = scratch();
  const file = path.join(dir, WORLD_FILE);
  const text = `${defaultWorldText("x")}${"# a line of its own\n".repeat(400)}`;
  fs.writeFileSync(file, text);
  // a file may have 4 KiB in this shell: the write is cut short there, as it is on a disk with one block left
  const set = [process.execPath, WORLDC, "set", file, "objects", "crate", '{"box":[1,1,1]}'];
  const r = spawnSync("bash", ["-c", 'trap "" XFSZ; ulimit -f 4; exec "$@"', "bash", ...set], { encoding: "utf8" });
  assert.match(r.stdout + r.stderr, /EFBIG/);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.deepEqual(fs.readdirSync(dir), [WORLD_FILE]);
});

test("which world a window has", () => {
  const a = scratch(),
    b = scratch(),
    c = scratch();
  fs.writeFileSync(path.join(a, WORLD_FILE), defaultWorldText("a"));
  fs.writeFileSync(path.join(b, WORLD_FILE), defaultWorldText("b"));
  assert.match(locateWorld([]).problem!, /no folder is open/);
  assert.match(locateWorld([c]).problem!, /no world.yaml in/);
  assert.equal(locateWorld([a, c]).file, path.join(a, WORLD_FILE));
  const two = locateWorld([a, b]);
  assert.ok(!two.file && /several folders/.test(two.problem!) && two.candidates.length === 2);
  assert.equal(locateWorld([a, b], path.join(b, WORLD_FILE)).file, path.join(b, WORLD_FILE));
});

test("checkWorld rejects non-object geo_origin values", () => {
  assert.throws(() => checkWorld({ fw_world: 1, geo_origin: "bad" }, "/w/world.yaml"), /geo_origin/);
  assert.throws(() => checkWorld({ fw_world: 1, geo_origin: 42 }, "/w/world.yaml"), /geo_origin/);
  assert.throws(() => checkWorld({ fw_world: 1, geo_origin: [1, 2, 3] }, "/w/world.yaml"), /geo_origin/);
});
