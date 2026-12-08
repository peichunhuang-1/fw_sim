// world.yaml (fw_world: 1 | 2): the world a folder describes, compiled to WorldIR JSON (wire()).
// Supports primitives (box, cylinder, sphere, plane), Asset Library references (`asset: "<lib>/<id>"`),
// local 3D model files (`file: "./assets/..."`), object groups, and declared `libraries:`.
// Nothing here imports vscode (unit tests run it directly: test/world_file.test.ts, test/assets.test.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { Document, isMap, parse, parseDocument, YAMLMap } from "yaml";
import {
  ASSET_REF,
  FOLLOW_OFFSET,
  FW_WORLD,
  FW_WORLD_SUPPORTED,
  GEO_ORIGIN,
  NAME,
  NAME_RULE,
  PHYSICS_DT,
  ROBOT_NAME_RULE,
  VIEW_FOV,
  VIEW_MODES,
  WORLD_FILE,
} from "./shared/constants";
import { WorldError } from "./shared/errors";
import {
  AssetScope,
  CollisionMode,
  Vec3,
  ViewMode,
  World,
  WorldLibraryDecl,
  WorldObject,
  WorldRobot,
  WorldView,
} from "./shared/types";
import { formatValue, isFiniteNumber, isPlainObject, parseVec3, validateNameMap } from "./shared/validation";

export {
  FOLLOW_OFFSET,
  FW_WORLD,
  FW_WORLD_SUPPORTED,
  GEO_ORIGIN,
  PHYSICS_DT,
  VIEW_FOV,
  VIEW_MODES,
  WORLD_FILE,
  WorldError,
};
export type { AssetScope, CollisionMode, Vec3, ViewMode, World, WorldLibraryDecl, WorldObject, WorldRobot, WorldView };

const KEYS = [
  "fw_world",
  "name",
  "physics_dt",
  "geo_origin",
  "ground",
  "light",
  "libraries",
  "objects",
  "robots",
  "views",
];
const FOLLOW_ONLY = ["link", "mode", "offset", "smooth"];
const COLLISION_MODES = ["coacd", "convex_hull", "box", "none"] as const;
const OBJECT_SHAPE_KEYS = ["box", "cylinder", "sphere", "plane", "asset", "file", "group"] as const;
const OBJECT_KEYS = [
  ...OBJECT_SHAPE_KEYS,
  "position",
  "yaw",
  "rotation",
  "scale",
  "color",
  "static",
  "mass",
  "collision",
];

const worldErr = (msg: string) => new WorldError(msg);
const vec = (v: unknown, where: string, positive = false): Vec3 => parseVec3(v, where, worldErr, positive);
const names = <T>(d: Record<string, unknown>, key: string, file: string, rule: string): Record<string, T> =>
  validateNameMap<T>(d, key, file, rule, worldErr);

function checkColor(v: unknown, where: string): [number, number, number] | [number, number, number, number] {
  if (
    !Array.isArray(v) ||
    (v.length !== 3 && v.length !== 4) ||
    !v.every((x) => isFiniteNumber(x) && x >= 0 && x <= 1)
  ) {
    throw new WorldError(`${where} must be [r, g, b] or [r, g, b, a] in [0, 1], got ${formatValue(v)}`);
  }
  return v.length === 3 ? [v[0], v[1], v[2]] : [v[0], v[1], v[2], v[3]];
}

function checkObject(o: unknown, where: string): WorldObject {
  if (!isPlainObject(o)) {
    throw new WorldError(`${where} must be an object ({ box, cylinder, sphere, plane, asset, file, or group })`);
  }
  for (const k of Object.keys(o)) {
    if (!OBJECT_KEYS.includes(k)) {
      throw new WorldError(`${where}: unknown key ${k}`);
    }
  }
  const presentShapes = OBJECT_SHAPE_KEYS.filter((k) => k in o);
  if (presentShapes.length !== 1) {
    throw new WorldError(`${where} must specify exactly one of box, cylinder, sphere, plane, asset, file, or group`);
  }

  const out: WorldObject = {
    position: vec(o.position ?? [0, 0, 0], `${where}.position`),
  };

  if ("box" in o) {
    out.box = vec(o.box, `${where}.box`, true);
  } else if ("cylinder" in o) {
    const c = o.cylinder;
    if (Array.isArray(c) && c.length === 2 && isFiniteNumber(c[0]) && c[0] > 0 && isFiniteNumber(c[1]) && c[1] > 0) {
      out.cylinder = { radius: c[0], height: c[1] };
    } else if (
      isPlainObject(c) &&
      isFiniteNumber(c.radius) &&
      c.radius > 0 &&
      isFiniteNumber(c.height) &&
      c.height > 0
    ) {
      out.cylinder = { radius: c.radius, height: c.height };
    } else {
      throw new WorldError(`${where}.cylinder must be { radius, height } (> 0), got ${formatValue(c)}`);
    }
  } else if ("sphere" in o) {
    const s = o.sphere;
    if (isFiniteNumber(s) && s > 0) {
      out.sphere = { radius: s };
    } else if (isPlainObject(s) && isFiniteNumber(s.radius) && s.radius > 0) {
      out.sphere = { radius: s.radius };
    } else {
      throw new WorldError(`${where}.sphere must be a positive radius or { radius }, got ${formatValue(s)}`);
    }
  } else if ("plane" in o) {
    const p = o.plane;
    if (!Array.isArray(p) || p.length !== 2 || !p.every((x) => isFiniteNumber(x) && x > 0)) {
      throw new WorldError(`${where}.plane must be [x, y] (> 0) in metres, got ${formatValue(p)}`);
    }
    out.plane = [p[0], p[1]];
  } else if ("asset" in o) {
    if (typeof o.asset !== "string" || !ASSET_REF.test(o.asset)) {
      throw new WorldError(`${where}.asset must be "<library>/<asset_id>", got ${formatValue(o.asset)}`);
    }
    out.asset = o.asset;
  } else if ("file" in o) {
    if (typeof o.file !== "string" || !o.file.trim()) {
      throw new WorldError(`${where}.file must be a non-empty model file path, got ${formatValue(o.file)}`);
    }
    out.file = o.file;
  } else if ("group" in o) {
    if (!isPlainObject(o.group)) {
      throw new WorldError(`${where}.group must be a map of child objects`);
    }
    const children: Record<string, WorldObject> = {};
    for (const [childName, childSpec] of Object.entries(o.group)) {
      if (!NAME.test(childName)) throw new WorldError(`${where}.group.${childName}: ${NAME_RULE}`);
      children[childName] = checkObject(childSpec, `${where}.group.${childName}`);
    }
    out.group = children;
  }

  if (o.yaw !== undefined) {
    if (!isFiniteNumber(o.yaw)) throw new WorldError(`${where}.yaw must be degrees, got ${formatValue(o.yaw)}`);
    out.yaw = o.yaw;
  }
  if (o.rotation !== undefined) {
    out.rotation = vec(o.rotation, `${where}.rotation`);
  }
  if (o.scale !== undefined) {
    out.scale = vec(o.scale, `${where}.scale`, true);
  }
  if (o.color !== undefined) {
    out.color = checkColor(o.color, `${where}.color`);
  }
  if (o.static !== undefined) {
    if (typeof o.static !== "boolean")
      throw new WorldError(`${where}.static must be true or false, got ${formatValue(o.static)}`);
    out.static = o.static;
  }
  if (o.mass !== undefined) {
    if (!isFiniteNumber(o.mass) || o.mass <= 0) {
      throw new WorldError(`${where}.mass must be a positive number (kg), got ${formatValue(o.mass)}`);
    }
    out.mass = o.mass;
  }
  if (o.collision !== undefined) {
    if (
      typeof o.collision !== "boolean" &&
      !COLLISION_MODES.includes(o.collision as (typeof COLLISION_MODES)[number])
    ) {
      throw new WorldError(
        `${where}.collision must be a boolean or one of ${COLLISION_MODES.join(", ")}, got ${formatValue(o.collision)}`,
      );
    }
    out.collision = o.collision as CollisionMode;
  }
  return out;
}

function checkLibraries(d: Record<string, unknown>, file: string): Record<string, WorldLibraryDecl> {
  const raw = d.libraries ?? {};
  if (!isPlainObject(raw)) throw new WorldError(`${file}: libraries must be a map (<name>: { source, ref?, scope? })`);
  const out: Record<string, WorldLibraryDecl> = {};
  for (const [libName, entry] of Object.entries(raw)) {
    const where = `${file}: libraries.${libName}`;
    if (!/^[a-z0-9_-]+$/.test(libName)) {
      throw new WorldError(`${where}: library name uses only a-z, 0-9, _ and -`);
    }
    if (!isPlainObject(entry) || typeof entry.source !== "string" || !entry.source.trim()) {
      throw new WorldError(`${where} must be { source: <git url or path>, ref?: ..., scope?: project | global }`);
    }
    const scope = entry.scope ?? "project";
    if (scope !== "project" && scope !== "global") {
      throw new WorldError(`${where}.scope must be "project" or "global", got ${formatValue(scope)}`);
    }
    if (entry.ref !== undefined && (typeof entry.ref !== "string" || !entry.ref.trim())) {
      throw new WorldError(`${where}.ref must be a non-empty string, got ${formatValue(entry.ref)}`);
    }
    out[libName] = {
      source: entry.source.trim(),
      ...(entry.ref !== undefined ? { ref: (entry.ref as string).trim() } : {}),
      scope,
    };
  }
  return out;
}

/** world.yaml's content, checked; `file` names it in the messages and is where it lives. */
export function checkWorld(d: unknown, file: string): World {
  if (!isPlainObject(d)) throw new WorldError(`${file}: not a map (fw_world: ${FW_WORLD}, ...)`);
  if (typeof d.fw_world !== "number" || !(FW_WORLD_SUPPORTED as readonly number[]).includes(d.fw_world)) {
    throw new WorldError(`${file}: fw_world: ${FW_WORLD} is required (got ${formatValue(d.fw_world)})`);
  }
  for (const k of Object.keys(d)) {
    if (!KEYS.includes(k)) throw new WorldError(`${file}: unknown key ${k} (known: ${KEYS.join(", ")})`);
  }
  const folder = path.dirname(path.resolve(file));
  const name = d.name ?? path.basename(folder);
  if (typeof name !== "string" || !name) {
    throw new WorldError(`${file}: name must be text, got ${formatValue(name)}`);
  }
  const dt = d.physics_dt ?? PHYSICS_DT;
  if (!isFiniteNumber(dt) || dt <= 0) {
    throw new WorldError(`${file}: physics_dt must be a number of seconds above 0, got ${formatValue(dt)}`);
  }
  const g = { ...GEO_ORIGIN, ...((d.geo_origin ?? {}) as object) } as Record<string, unknown>;
  if (
    !isFiniteNumber(g.lat) ||
    !isFiniteNumber(g.lon) ||
    !isFiniteNumber(g.alt) ||
    Math.abs(g.lat) > 90 ||
    Math.abs(g.lon) > 180
  ) {
    throw new WorldError(
      `${file}: geo_origin must be { lat in [-90, 90], lon in [-180, 180], alt in m }, got ${formatValue(d.geo_origin)}`,
    );
  }
  const ground = d.ground ?? true;
  if (typeof ground !== "boolean") {
    throw new WorldError(`${file}: ground must be true or false, got ${formatValue(ground)}`);
  }
  const light = d.light ?? 1000;
  if (!isFiniteNumber(light) || light < 0) {
    throw new WorldError(
      `${file}: light (the dome light's intensity) must be a number of at least 0, got ${formatValue(light)}`,
    );
  }
  const libraries = checkLibraries(d, file);
  const objects: Record<string, WorldObject> = {};
  for (const [n, o] of Object.entries(names<unknown>(d, "objects", file, NAME_RULE))) {
    objects[n] = checkObject(o, `${file}: objects.${n}`);
  }
  const robots: Record<string, WorldRobot> = {};
  for (const [ns, r] of Object.entries(names<Record<string, unknown>>(d, "robots", file, ROBOT_NAME_RULE))) {
    if (!isPlainObject(r) || typeof r.robot !== "string" || !NAME.test(r.robot)) {
      throw new WorldError(
        `${file}: robots.${ns} must be { robot: <its robot.yaml's name>, position: [x, y, z], yaw: <degrees> }`,
      );
    }
    const yaw = r.yaw ?? 0;
    if (!isFiniteNumber(yaw)) {
      throw new WorldError(`${file}: robots.${ns}.yaw must be a number of degrees, got ${formatValue(yaw)}`);
    }
    robots[ns] = { robot: r.robot, position: vec(r.position ?? [0, 0, 0], `${file}: robots.${ns}.position`), yaw };
  }
  const views: Record<string, WorldView> = {};
  for (const [n, v] of Object.entries(names<Record<string, unknown>>(d, "views", file, NAME_RULE))) {
    views[n] = checkView(v, `${file}: views.${n}`);
  }
  return {
    file: path.resolve(file),
    folder,
    version: d.fw_world,
    name,
    physicsDt: dt,
    geoOrigin: { lat: g.lat, lon: g.lon, alt: g.alt },
    ground,
    light,
    libraries,
    objects,
    robots,
    views,
  };
}

function checkView(v: unknown, where: string): WorldView {
  if (!isPlainObject(v) || "position" in v === "follow" in v) {
    throw new WorldError(
      `${where} must be { position: [x, y, z], look_at: [x, y, z], free?: true } (fixed, or free: moved with the mouse) or { follow: <instance>, ... } (following a robot)`,
    );
  }
  for (const k of Object.keys(v)) {
    if (!["position", "follow", "free", "look_at", "fov", ...FOLLOW_ONLY].includes(k)) {
      throw new WorldError(
        `${where}: unknown key ${k} (known: position, follow, free, look_at, fov, ${FOLLOW_ONLY.join(", ")})`,
      );
    }
  }
  const fov = v.fov ?? VIEW_FOV;
  if (!isFiniteNumber(fov) || fov < 1 || fov > 170) {
    throw new WorldError(`${where}.fov must be degrees in [1, 170], got ${formatValue(fov)}`);
  }
  const look_at = vec(v.look_at ?? [0, 0, 0], `${where}.look_at`);
  if ("position" in v) {
    const extra = FOLLOW_ONLY.filter((k) => k in v);
    if (extra.length) {
      throw new WorldError(
        `${where}: ${extra.join(", ")} is for a view that follows a robot (follow:), not a fixed one`,
      );
    }
    if (v.free !== undefined && typeof v.free !== "boolean") {
      throw new WorldError(`${where}.free must be true or false, got ${formatValue(v.free)}`);
    }
    return { position: vec(v.position, `${where}.position`), look_at, fov, ...(v.free ? { free: true } : {}) };
  }
  if ("free" in v) {
    throw new WorldError(`${where}: free is for a fixed view (position:), not one that follows a robot`);
  }
  if (typeof v.follow !== "string" || !NAME.test(v.follow)) {
    throw new WorldError(`${where}.follow must be an instance's name, got ${formatValue(v.follow)}`);
  }
  if (v.link !== undefined && (typeof v.link !== "string" || !v.link)) {
    throw new WorldError(`${where}.link must be a link's name, got ${formatValue(v.link)}`);
  }
  const mode = v.mode ?? "yaw";
  if (!VIEW_MODES.includes(mode as ViewMode)) {
    throw new WorldError(`${where}.mode must be one of ${VIEW_MODES.join(", ")}, got ${formatValue(mode)}`);
  }
  const smooth = v.smooth ?? 0;
  if (!isFiniteNumber(smooth) || smooth < 0) {
    throw new WorldError(`${where}.smooth must be seconds of at least 0, got ${formatValue(smooth)}`);
  }
  return {
    follow: v.follow,
    ...(v.link !== undefined ? { link: v.link as string } : {}),
    mode: mode as ViewMode,
    offset: vec(v.offset ?? FOLLOW_OFFSET, `${where}.offset`),
    look_at,
    smooth,
    fov,
  };
}

/** What a view is, in a few words: "fixed at (-4, -4, 3)", "free from (5, 0, 2)", "follows r1 (yaw)". */
export function describeView(v: WorldView): string {
  return "follow" in v
    ? `follows ${v.follow}${v.link ? `'s ${v.link}` : ""} (${v.mode})`
    : `${v.free ? "free from" : "fixed at"} (${v.position.join(", ")})`;
}

export function loadWorld(file: string): World {
  let d: unknown;
  try {
    d = parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new WorldError(`${file}: ${(e as Error).message}`);
  }
  return checkWorld(d, file);
}

/** Which world a window has: the world.yaml at the root of its folders. */
export function locateWorld(
  folders: string[],
  chosen?: string,
): { file?: string; candidates: string[]; problem?: string } {
  const candidates = folders.map((f) => path.join(f, WORLD_FILE)).filter((f) => fs.existsSync(f));
  if (chosen && candidates.includes(chosen)) return { file: chosen, candidates };
  if (candidates.length === 1) return { file: candidates[0], candidates };
  if (!folders.length) {
    return {
      candidates,
      problem: "no folder is open: a world is a folder with world.yaml at its root (open it, or create one)",
    };
  }
  if (!candidates.length) {
    return {
      candidates,
      problem: `no world.yaml in ${folders.join(", ")}: create a default world here, or open the folder of one`,
    };
  }
  return { candidates, problem: `several folders have a world.yaml (${candidates.join(", ")}): pick one` };
}

/** A new world.yaml, every key written out with its default. */
export function defaultWorldText(name: string): string {
  return `# fw sim world (fw_world: 1): what fw_sim builds in the simulator. Edit it while the world is stopped or paused;
# editing while it runs automatically pauses with a warning. Robots come from the robots root (fwSim.robotsRoot),
# by their robot.yaml's name: import them from the Robots view, which writes them here.
fw_world: 1
name: ${name}
physics_dt: 0.002           # s, one physics step (fw's shortest period must not be shorter)
geo_origin: { lat: ${GEO_ORIGIN.lat}, lon: ${GEO_ORIGIN.lon}, alt: ${GEO_ORIGIN.alt} }   # where the world's (0, 0, 0) is on Earth (gps)
ground: true                # a ground plane at z = 0
light: 1000                 # the dome light's intensity
objects:                    # primitives (box/cylinder/sphere/plane), asset: "<lib>/<id>", file: "./...", or group:
robots:                     # <instance>: { robot: <robot.yaml's name>, position: [x, y, z], yaw: <degrees> }
views:                      # spectator cameras (the Views panel); they change at once, running or not:
                            #   <name>: { position: [x, y, z], look_at: [x, y, z] }  fixed, in the world
                            #     free: true too: the view's panel moves it with the mouse (drag: orbit, right or
                            #     Shift drag: pan, wheel: zoom, double-click: back here); not written back here
                            #   <name>: { follow: <instance>, mode: yaw, offset: [-3, 0, 1.5], look_at: [0, 0, 0], smooth: 0.3 }
                            #     following a robot (mode: yaw level, full rides along, world position only; offset and
                            #     look_at in its frame; smooth in s); fov: <horizontal degrees> on either (70)
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5] }
`;
}

/** Resolves an object tree for WorldIR wire serialization (translating `asset:` and relative `file:` paths). */
export function resolveObjectForWire(
  obj: WorldObject,
  resolveAsset?: (ref: string) => { file: string; collision?: CollisionMode; static?: boolean; mass?: number },
  resolveFile?: (relOrAbs: string) => string,
): WorldObject {
  if (obj.group) {
    const group: Record<string, WorldObject> = {};
    for (const [k, child] of Object.entries(obj.group)) {
      group[k] = resolveObjectForWire(child, resolveAsset, resolveFile);
    }
    return { ...obj, group };
  }
  if (obj.asset && resolveAsset) {
    const resolved = resolveAsset(obj.asset);
    const out: WorldObject = {
      ...obj,
      file: resolved.file,
      ...(obj.collision === undefined && resolved.collision !== undefined ? { collision: resolved.collision } : {}),
      ...(obj.static === undefined && resolved.static !== undefined ? { static: resolved.static } : {}),
      ...(obj.mass === undefined && resolved.mass !== undefined ? { mass: resolved.mass } : {}),
    };
    delete out.asset;
    return out;
  }
  if (obj.file && resolveFile) {
    return { ...obj, file: resolveFile(obj.file) };
  }
  return obj;
}

/** What the world server builds (its FW_SIM_WORLD, JSON): robot.yaml and asset/file paths resolved for the runtime. */
export function wire(
  w: World,
  robotYaml: (robot: string) => string,
  resolveAsset?: (ref: string) => { file: string; collision?: CollisionMode; static?: boolean; mass?: number },
  resolveFile?: (relOrAbs: string) => string,
): Record<string, unknown> {
  const objects = Object.fromEntries(
    Object.entries(w.objects).map(([name, obj]) => [name, resolveObjectForWire(obj, resolveAsset, resolveFile)]),
  );
  return {
    fw_world: w.version,
    name: w.name,
    physics_dt: w.physicsDt,
    geo_origin: w.geoOrigin,
    ground: w.ground,
    light: w.light,
    objects,
    views: w.views,
    robots: Object.fromEntries(
      Object.entries(w.robots).map(([ns, r]) => [
        ns,
        { robot_yaml: robotYaml(r.robot), position: r.position, yaw: r.yaw },
      ]),
    ),
  };
}

/** What of a world a running world has to be told of at a pause (or a restart): all but its views. */
export function worldKey(w: World): string {
  return JSON.stringify([w.version, w.name, w.physicsDt, w.geoOrigin, w.ground, w.light, w.objects, w.robots]);
}

/** A free spot for a new robot: on the y axis, 1 m apart, the first y no robot of the world stands at. */
export function freeSpot(w: World): Vec3 {
  const taken = new Set(Object.values(w.robots).map((r) => `${r.position[0]},${r.position[1]}`));
  let y = 0;
  while (taken.has(`0,${y}`)) y++;
  return [0, y, 0];
}

function section(doc: Document, key: string): YAMLMap {
  let m = doc.get(key);
  if (!isMap(m)) {
    m = new YAMLMap();
    doc.set(key, m); // an empty `robots:` (null) becomes a block map; its comment stays on the key
  }
  return m as YAMLMap;
}

/** Writes one entry of `robots`, `objects`, `views`, or `libraries` (undefined: removes it), keeping comments. */
export function setEntry(
  file: string,
  key: "robots" | "objects" | "views" | "libraries",
  name: string,
  entry: WorldRobot | WorldObject | WorldView | WorldLibraryDecl | undefined,
): void {
  const doc = parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);
  const m = section(doc, key);
  if (entry === undefined) {
    m.delete(name);
  } else {
    const node = doc.createNode(entry);
    node.flow = true;
    m.set(name, node);
  }
  checkWorld(doc.toJS(), file); // never writes a world it would refuse
  fs.writeFileSync(file, doc.toString({ lineWidth: 0 })); // an entry on one line, however long
}
