// The extension and the world server read the same documents, each with its own code (TypeScript, Python). Here random
// ones go through both, more and odder than tests/fixtures/contract.yaml has. The seed is fixed: a failure is everybody's.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { sceneOf } from "../src/editor/editor_model";
import { SceneTree } from "../src/editor/scene_tree";
import { checkRobot } from "../src/robot_yaml";
import { assemble, type AssemblyPart } from "../src/shared/assembly";
import { RobotError, WorldError } from "../src/shared/errors";
import { piecesOf } from "../src/shared/openings";
import { add, rotate } from "../src/shared/pose";
import { type Vec3, type WorldIR, type WorldObject } from "../src/shared/types";
import { expandWorld, framesOf } from "../src/world/layout_expand";
import { worldBoxes } from "../src/world/lint";
import { checkWorld } from "../src/world/schema";
import { resolveObjectForWire, wire } from "../src/world/wire";
import { objectKey } from "../src/world/world_sync";

/** Random documents, as a YAML or JSON file would hold them. */
async function documents(of: fc.Arbitrary<unknown>): Promise<unknown[]> {
  return JSON.parse(JSON.stringify(await fc.sample(of, { numRuns: 4000, seed: 1 }))) as unknown[];
}

/** Python's answer to every document: `judge` defines judge(doc), whose result is JSON. */
function inPython<T>(judge: string, docs: unknown[]): T[] {
  const r = spawnSync(
    process.env.FW_SIM_TEST_PYTHON || "python3",
    [
      "-c",
      `import json, sys\nsys.path.insert(0, sys.argv[1])\n${judge}\nprint(json.dumps([judge(d) for d in json.load(sys.stdin)]))`,
      path.resolve(__dirname, "../../../world"),
    ],
    { input: JSON.stringify(docs), encoding: "utf8", maxBuffer: 1 << 28 },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as T[];
}

/** Fails with the shortest of the documents both sides judge differently. */
function sameVerdict(docs: unknown[], here: unknown[], there: unknown[], what: string): void {
  const text = (x: unknown) => JSON.stringify(x);
  const differ = docs.map((_, i) => i).filter((i) => !same(here[i], there[i]));
  differ.sort((a, b) => text(docs[a]).length - text(docs[b]).length);
  if (!differ.length) return;
  const i = differ[0];
  assert.deepEqual(there[i], here[i], `${what} ${text(docs[i])} (${differ.length} of ${docs.length} differ)`);
}

function same(a: unknown, b: unknown): boolean {
  try {
    assert.deepEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

const ODD = fc.constantFrom<unknown>(
  ...[null, true, false, 0, 1, 2, -1, 0.5, -0.5, 90.5, 400, "", "x", "auto", " Auto ", "雷達", "r1"],
  ...[[], [1], [1, 2], [1, 2.5, 3], [0, 0, 0], [0.1, 0, 0, 0], ["a"], {}, { a: 1 }],
);
/** Mostly one of `good`, else something odd. */
const mostly = (...good: unknown[]) =>
  fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...good) }, { weight: 1, arbitrary: ODD });
/** A map with some of these keys, now and then something else instead. */
const some = (keys: Record<string, fc.Arbitrary<unknown>>, required: string[] = []) =>
  fc.oneof({ weight: 12, arbitrary: fc.record(keys, { requiredKeys: required }) }, { weight: 1, arbitrary: ODD });
const map = (names: string[], value: fc.Arbitrary<unknown>) =>
  fc.dictionary(fc.constantFrom(...names), value, { maxKeys: 2 });

const camera = {
  preset: mostly("d455", " D455"),
  width: mostly(640, 32),
  height: mostly(480, 24),
  fov: mostly(60, 90.5),
  intrinsics: some({ fx: mostly(20.5), fy: mostly(20.5, 300), cx: mostly(10), cy: mostly(12) }, ["fx", "fy"]),
  dlss: mostly("auto", "Quality"),
  distortion: some({
    model: mostly("plumb_bob", "equidistant", "rational_polynomial"),
    d: mostly([0.1, 0, 0, 0], [0.1, 0, 0, 0, 0], [0.1, 0, 0, 0, 0, 0, 0, 0]),
  }),
};
const ranges = { range_min: mostly(0.1, 20), range_max: mostly(5.5, 10) };
const noise = (...keys: string[]) => some(Object.fromEntries(keys.map((k) => [k, mostly(0.02, 0.1)])));
const depth = { ...camera, ...ranges, noise: noise("range", "range_scale", "dropout") };
const lidar = {
  ...ranges,
  noise: noise("range", "range_scale", "angle", "dropout", "other"),
  pattern: mostly("grid", "mid360", "height_scanner", "VLP32"),
  scan: mostly(true, false),
  samples: mostly(10, 360),
  channels: mostly(1, 4),
  downsample: mostly(1, 2),
  self_occlusion: mostly(true, false),
  ...{ fov: mostly(90, 360), horizontal_fov_min: mostly(-90), horizontal_fov_max: mostly(90) },
  ...{ vertical_fov: mostly(30), vertical_fov_min: mostly(-30), vertical_fov_max: mostly(30) },
  ...{ size: mostly([1.5, 1]), resolution: mostly(0.1), offset: mostly([0, 0.5]), height: mostly(2, -1.5) },
  ...{ direction: mostly([0, 0, -1]), align: mostly("yaw", "full") },
};
const entry = (kind: string, keys: Record<string, fc.Arbitrary<unknown>>, required: string[] = []) =>
  some({ kind: fc.constant(kind), frame: mostly("base"), rate: mostly(10, 200.5), ...keys }, ["kind", ...required]);
const sensor = fc.oneof(
  entry("imu", {}),
  entry("camera", camera),
  entry("depth", depth),
  // a lidar has many keys, and all of them at once are always wrong
  fc
    .subarray(Object.keys(lidar), { maxLength: 4 })
    .chain((ks) => entry("lidar", Object.fromEntries(Object.entries(lidar).filter(([k]) => ks.includes(k))), ks)),
  entry("joint_state", { joints: mostly(["a", "b"]) }, ["joints"]),
  entry("odometry", {}),
  entry("gps", { noise: noise("horizontal", "vertical"), origin: ODD }),
  entry("custom", { type: mostly("a_msgs/msg/B") }, ["type"]),
  entry("gamepad", {}),
);
const actuator = fc.oneof(
  entry("joint_velocity", { joints: mostly(["a", "b"]) }, ["joints"]),
  entry("base_twist", {}),
  entry("custom", { type: mostly("a_msgs/msg/B") }, ["type"]),
  entry("joint_pd", {}),
);
const robot = some(
  {
    fw_robot: mostly(1, 2),
    name: mostly("rover"),
    model: mostly("urdf/r.urdf", "r.usd"),
    sensors: fc.oneof({ weight: 12, arbitrary: map(["s1", "s2", "Bad"], sensor) }, { weight: 1, arbitrary: ODD }),
    actuators: map(["a1", "s1"], actuator),
    truth: mostly(["base"], ["base", "a1"]),
    hardware: map(["h1", "H 2"], some({ value: mostly(1, "text", [1, 2]), unit: mostly("m", "1"), doc: mostly("d") })),
  },
  ["fw_robot", "name", "model"],
);

test("random robots: the world gives the extension's verdict, word for word", async () => {
  const docs = await documents(robot);
  const here = docs.map((doc) => {
    try {
      const { sensors, actuators, truth, hardware, warnings } = checkRobot(doc);
      return { sensors, actuators, truth, hardware: hardware ?? null, warnings };
    } catch (e) {
      assert.ok(e instanceof RobotError, `${String(e)} for ${JSON.stringify(doc)}`);
      return e.message;
    }
  });
  const accepted = here.filter((v) => typeof v !== "string").length;
  assert.ok(accepted > 400 && accepted < 3600, `${accepted} of ${docs.length} are right: a dull choice of documents`);
  const there = inPython(
    `from fw_world.robot_schema import RobotError, check_robot
def judge(doc):
    try:
        r = check_robot(doc)
    except RobotError as e:
        return str(e)
    return {k: r[k] for k in ("sensors", "actuators", "truth", "hardware", "warnings")}`,
    docs,
  );
  sameVerdict(docs, here, there, "robot.yaml");
});

const metres = mostly(0, 1, -2.5, 0.125);
const at = fc.oneof({ weight: 12, arbitrary: fc.tuple(metres, metres, metres) }, { weight: 1, arbitrary: ODD });
const size = mostly(1, 0.05, 2.5);
const shape = fc.oneof(
  fc.record({ box: fc.tuple(size, size, size) }),
  fc.record({ cylinder: fc.oneof(fc.tuple(size, size), fc.record({ radius: size, height: size })) }),
  fc.record({ sphere: fc.oneof(size, fc.record({ radius: size })) }),
  fc.record({ plane: fc.tuple(size, size) }),
  fc.record({ file: mostly("/a/model.usd", "/a/m.glb") }),
);
const placed = {
  position: at,
  yaw: mostly(0, 90, -45.5),
  rotation: mostly([0, 90, 0], [1.5, 0, 0]),
  scale: mostly([1, 1, 1], [2, 0.5, 1]),
  color: mostly([0.5, 0.5, 0.5], [1, 0, 0, 0.5]),
  static: mostly(true, false),
  mass: mostly(1, 2.5),
  collision: mostly("box", "none", "coacd", false),
};
const joint = some(
  {
    ...{ type: mostly("hinge", "slide"), axis: mostly([0, 0, 1], [0, 1, 0]), at: mostly([-0.5, 0, 0]) },
    ...{ range: mostly([0, 90], [-0.4, 0]), start: mostly(0, 45), damping: mostly(0, 2.5) },
    ...{ friction: mostly(0, 1.5), stiffness: mostly(0, 20), rest: mostly(-10, 0.1) },
  },
  ["type"],
);
const options = fc.oneof(
  { weight: 3, arbitrary: fc.record(placed, { requiredKeys: [] }) },
  { weight: 1, arbitrary: fc.record({ joint, position: at, mass: placed.mass }, { requiredKeys: ["joint"] }) },
);
const solid = fc.tuple(shape, options).map(([s, o]) => ({ ...s, ...o }));
const group = fc.tuple(map(["a", "b"], solid), options).map(([g, o]) => ({ group: g, ...o }));
const up = mostly([0, 1, 0], [0.2, 0, 1]);
const view = fc.oneof(
  some({ position: at, look_at: at, up, fov: mostly(60, 90), free: mostly(true, false) }, ["position"]),
  some(
    {
      ...{ follow: mostly("r1"), link: mostly("base"), mode: mostly("full", "yaw", "world") },
      ...{ offset: at, look_at: at, up },
      ...{ smooth: mostly(0, 0.3), fov: mostly(60, 90) },
    },
    ["follow"],
  ),
);
const world = fc.record(
  {
    fw_world: fc.constantFrom(1, 2),
    name: mostly("lab", "實驗室"),
    physics_dt: mostly(0.002, 0.005),
    geo_origin: some({ lat: mostly(25, -90), lon: mostly(121.5, 180), alt: mostly(10) }),
    ground: mostly(true, false),
    light: mostly(1000, 0),
    objects: map(["crate", "wall_2"], fc.oneof(solid, group)),
    robots: map(["r1", "r2"], some({ robot: mostly("rover"), position: at, yaw: mostly(90) }, ["robot"])),
    views: map(["front", "chase"], view),
  },
  { requiredKeys: ["fw_world"] },
);

test("random worlds: the world server builds what the extension accepts, and keeps its objects as they were sent", async () => {
  const sent: WorldIR[] = [];
  for (const doc of await documents(world)) {
    try {
      sent.push(wire(checkWorld(doc, "/w/world.yaml"), (r) => `/robots/${r}/robot.yaml`));
    } catch (e) {
      assert.ok(e instanceof WorldError, `${String(e)} for ${JSON.stringify(doc)}`);
    }
  }
  assert.ok(sent.length > 300 && sent.length < 3600, `${sent.length} of 4000 are right: a dull choice of documents`);
  const kept = inPython<WorldIR | string>(
    `from fw_world.world_schema import world_spec
def judge(doc):
    try:
        return world_spec(doc)
    except Exception as e:
        return f"{type(e).__name__}: {e}"`,
    sent,
  );
  const objects = (w: WorldIR | string) =>
    typeof w === "string" ? w : Object.fromEntries(Object.entries(w.objects).map(([n, o]) => [n, objectKey(o)]));
  sameVerdict(sent, sent.map(objects), kept.map(objects), "the world");
  const settings = (w: WorldIR | string) => {
    if (typeof w === "string") return w;
    const { lat, lon, alt } = w.geo_origin;
    return [
      w.name,
      w.physics_dt,
      Array.isArray(w.geo_origin) ? w.geo_origin : [lat, lon, alt],
      w.ground,
      w.light,
      w.robots,
    ];
  };
  sameVerdict(sent, sent.map(settings), kept.map(settings), "the world");
});

/** Where the world has each object that is no group. */
type Places = Record<string, { position: number[]; quat: number[] }>;
const real = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((v) => v / 100);
const vec3 = (min: number, max: number) => fc.tuple(real(min, max), real(min, max), real(min, max));
const pose = {
  yaw: real(-180, 180),
  rotation: vec3(-180, 180),
  scale: vec3(0.5, 2),
  joint: fc
    .record({
      type: fc.constantFrom("hinge", "slide"),
      axis: vec3(0.1, 1),
      at: vec3(-1, 1),
      range: fc.constantFrom([-90, 90], [10, 90], [-0.4, -0.1]),
    })
    .chain((j) => fc.option(fc.double({ min: 0, max: 1, noNaN: true })).map((k) => started(j, k))),
};
const started = <T extends { range: readonly number[] }>(j: T, k: number | null) =>
  k === null ? j : { ...j, start: Math.min(j.range[0] + k * (j.range[1] - j.range[0]), j.range[1]) };
const opening = fc.record({ at: fc.tuple(real(-1, 1), real(-1, 1)), size: fc.tuple(real(0.1, 1), real(0.1, 1)) });
const opened = fc
  .record({ box: vec3(0.1, 2), openings: fc.dictionary(fc.constantFrom("door", "hatch"), opening, { minKeys: 1 }) })
  .filter(({ box, openings }) => piecesOf(box, openings).length > 0);
const { tree } = fc.letrec<{ tree: unknown }>((tie) => ({
  tree: fc
    .tuple(
      fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.record({ box: vec3(0.1, 2) }),
        opened,
        fc.record({ cylinder: fc.record({ radius: real(0.1, 1), height: real(0.1, 1) }) }),
        fc.record({ group: fc.dictionary(fc.constantFrom("a", "b", "c"), tie("tree"), { minKeys: 1, maxKeys: 3 }) }),
      ),
      fc.record({ position: vec3(-3, 3), ...pose }, { requiredKeys: ["position"] }),
    )
    .map(([what, where]) => ({ ...what, ...where })),
}));

test("random groups: the World Editor draws each part where the world puts it, its joints at their start", async () => {
  const docs = (await documents(tree)).slice(0, 1000);
  const checked = docs.map((o) => checkWorld({ fw_world: 2, objects: { o } }, "w").objects.o);
  assert.ok(checked.filter((o) => assemble("o", o, () => [1, 1, 1]).joints.length > 1).length > 100);
  const there = inPython<Places>(
    `from fw_world.core.bodies import flatten_objects
from fw_world.world_schema import object_spec
def judge(o):
    return {name: {k: p[k] for k in ("position", "quat")} for name, p in flatten_objects({"o": object_spec("o", o)})}`,
    checked.map((o) => resolveObjectForWire(o)),
  );
  checked.forEach((o, i) => samePlaces(assemble("o", o, () => [1, 1, 1]).parts, there[i], docs[i], 1e-6));
});

/** The parts, by the names the world has for them: what is left of a box with openings is a group there. */
function inWorld(parts: AssemblyPart[]): AssemblyPart[] {
  const seen = new Map<string, number>();
  return parts.map((part) => {
    if (!part.spec.openings) return part;
    const i = (seen.get(part.name) ?? 0) + 1;
    seen.set(part.name, i);
    return { ...part, name: `${part.name}/p${i}` };
  });
}

function samePlaces(all: AssemblyPart[], there: Places, doc: unknown, eps: number): void {
  const parts = inWorld(all);
  assert.deepEqual(parts.map((p) => p.name).sort(), Object.keys(there).sort());
  for (const { name, pose: here } of parts) {
    const { position, quat } = there[name];
    const off = Math.hypot(...here.p.map((v, k) => v - position[k]));
    const turned = 1 - Math.abs(here.q.reduce((sum, v, k) => sum + v * quat[k], 0));
    assert.ok(off < eps && turned < 1e-9, `${name} of ${JSON.stringify(doc)}: ${off} m, ${turned}`);
  }
}

/** What a view looks at, now and then what is right below or above, or nearly; and what is up in its picture, or not. */
const looks = fc
  .record(
    {
      eye: vec3(-3, 3),
      look_at: vec3(-3, 3),
      right: fc.constantFrom<Vec3>([0, 0, -2], [0, 0, 1], [1e-3, 0, -2], [0, -1e-3, -2], [0, 0.02, -2]),
      up: vec3(-1, 1).filter((v) => v.some(Boolean)),
    },
    { requiredKeys: ["eye", "look_at"] },
  )
  .map(({ eye, look_at, right, up }) => ({ eye, look_at: right ? add(eye, right) : look_at, ...(up ? { up } : {}) }));
/** A few of those, some without a joint, some free or with free parts, and most in the frame of one before it, or of a
 * part of that; a view and a robot in the frame of one of them; and a view that follows that robot. */
const family = fc
  .tuple(
    fc.array(fc.tuple(tree, fc.boolean(), fc.option(fc.tuple(fc.nat(), fc.nat()), { freq: 4 }), fc.nat({ max: 5 })), {
      minLength: 2,
      maxLength: 5,
    }),
    fc.tuple(looks, looks, fc.constantFrom("full", "yaw", "world"), vec3(-3, 3), real(-180, 180)),
    fc.nat(),
  )
  .map(([all, [fixed, riding, mode, position, yaw], on]) => {
    const objects: Record<string, WorldObject> = {};
    const within = (path: string, o: WorldObject): string[] => [
      path,
      ...Object.keys(o.openings ?? {}).map((name) => `${path}/${name}`),
      ...Object.entries(o.group ?? {}).flatMap(([name, part]) => within(`${path}/${name}`, part)),
    ];
    const each = (o: WorldObject, change: (o: WorldObject) => void) => {
      change(o);
      Object.values(o.group ?? {}).forEach((part) => each(part, change));
    };
    all.forEach(([o, free, up, kind], i) => {
      const paths = Object.entries(objects).flatMap(([name, before]) => within(name, before));
      const name = `o${i}`;
      objects[name] = structuredClone(o) as WorldObject;
      if (kind < 2) each(objects[name], (part) => delete part.joint);
      if (kind === 2) Object.values(objects[name].group ?? {}).forEach((part) => part.joint ?? (part.static = false));
      if (free && !objects[name].joint) objects[name].static = false;
      if (up && paths.length) objects[name].parent = paths[(up[0] * 7 + up[1]) % paths.length];
    });
    const paths = Object.entries(objects).flatMap(([name, o]) => within(name, o));
    const parent = paths[on % paths.length];
    const [{ eye, ...sees }, { eye: offset, ...seen }] = [fixed, riding];
    const views = { v: { position: eye, ...sees, parent }, w: { follow: "r1", mode, offset, ...seen } };
    const robots = { r1: { robot: "rover", position, yaw, parent } };
    return { fw_world: 2, objects: Object.fromEntries(Object.entries(objects).reverse()), robots, views };
  });

test("random parents: the world has each thing where the World Editor shows it, and holds what goes along", async () => {
  const docs = (await documents(family)).slice(0, 1000);
  const checked = docs.map((doc) => checkWorld(doc, "w"));
  const expanded = checked.map((w) => expandWorld(w, new Map()));
  const sent = expanded.map((w) => wire(w, String));
  const held = sent.flatMap((ir) => Object.values(ir.objects).filter((o) => o.parent));
  assert.ok(held.length > 500 && held.some((o) => o.joint) && held.some((o) => o.group), "a dull choice of documents");
  const going = sent.filter((ir) => "parent" in ir.views.v).length;
  assert.ok(going > 500 && going < 950, `${going} of 1000 views go with something: a dull choice of documents`);
  type Seen = { v: Vec3[]; w: Vec3[] };
  const there = inPython<{ places: Places; trees: string[][]; views: Seen }>(
    `import math
from fw_world.backends.mock import MockBackend
from fw_world.core.bodies import assemble, flatten_objects
from fw_world.core.view_math import safe_look, view_pose
from fw_world.kinematics import cross, yaw_quat
from fw_world.world_schema import world_spec
def seen(view, frame):
    eye, target, up = safe_look(*view_pose(view, frame))
    way = (target - eye) / math.dist(target, eye)
    side = cross(way, up)
    return [v.tolist() for v in (eye, way, cross(side, way) / math.hypot(*side))]
def judge(w):
    world = world_spec(w)
    objects, views, robot, backend = world["objects"], world["views"], world["robots"]["r1"], MockBackend()
    backend.startup({**world, "robots": {}})
    rides = robot["position"], yaw_quat(math.radians(robot["yaw"]))
    return {
        "views": {"v": seen(views["v"], backend.frame_of(views["v"])), "w": seen(views["w"], rides)},
        "places": {name: {k: p[k] for k in ("position", "quat")} for name, p in flatten_objects(objects)},
        "trees": sorted(sorted(part.name for body in root.tree() for part in body.parts) for root in assemble(objects)),
    }`,
    sent,
  );
  checked.forEach((w, i) => {
    const frames = framesOf(w, new Map());
    const parts = Object.keys(w.objects).flatMap((name) => frames.assembly(name).parts);
    samePlaces(parts, there[i].places, docs[i], 1e-5); // what is not held is sent to a millionth of a metre and a degree
    const editor = new SceneTree(sceneOf(w), new Map());
    for (const name of ["v", "w"] as const) {
      const { p, q } = editor.pose({ kind: "view", name })!;
      const seen = [p, rotate(q, [1, 0, 0]), rotate(q, [0, 0, 1])]; // from where, which way, and what is up in the picture
      seen.forEach((here, k) => {
        const off = Math.hypot(...here.map((v, axis) => v - there[i].views[name][k][axis]));
        assert.ok(off < 1e-5, `${name} of ${JSON.stringify(docs[i])}: ${k}, ${off}`);
      });
    }
    // and what hangs together there, and so does not collide with itself, is what the check takes for that
    const trees = new Map<string, Set<string>>();
    for (const { name, tree } of worldBoxes(expanded[i].objects, new Map())) {
      trees.set(tree, (trees.get(tree) ?? new Set()).add(name));
    }
    // there the pieces of a box with openings that stands still are each by themselves
    const whole = (all: Iterable<string>[]) => [...new Set(all.map((names) => [...new Set(names)].sort().join(" ")))];
    const { trees: known } = there[i];
    assert.deepEqual(
      whole([...trees.values()]).sort(),
      whole(
        known.filter((names) => names.length).map((names) => names.map((name) => name.replace(/\/p\d$/, ""))),
      ).sort(),
      JSON.stringify(docs[i]),
    );
  });
});
