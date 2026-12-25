// world.yaml (fw_world: 1 | 2) schema validation and human-readable view descriptions.
// Zero vscode dependencies so unit tests and worldc run it directly.

import * as path from "node:path";
import {
  ASSET_REF,
  COLLISION_MODES,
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
} from "../shared/constants";
import { WorldError } from "../shared/errors";
import {
  type CollisionMode,
  type LayoutEntry,
  type Placed,
  type Vec3,
  type ViewMode,
  type World,
  type WorldJoint,
  type WorldLibraryDecl,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { formatValue, isFiniteNumber, isPlainObject, parseVec3, validateNameMap } from "../shared/validation";
import { checkLayoutEntry } from "./layout_schema";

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
  "layout",
];
const FOLLOW_ONLY = ["link", "mode", "offset", "smooth"];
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
  "joint",
  "on",
];
const PLACED_KEYS = ["parent", "locked"];
const PATH = /^[a-z][a-z0-9_]*(\/[a-z][a-z0-9_]*)*$/; // of an object, or of a part in one
const JOINT_KEYS = ["type", "axis", "at", "range", "start", "damping", "friction", "stiffness", "rest"];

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

function checkCylinder(c: unknown, where: string): { radius: number; height: number } {
  if (Array.isArray(c) && c.length === 2 && isFiniteNumber(c[0]) && c[0] > 0 && isFiniteNumber(c[1]) && c[1] > 0) {
    return { radius: c[0], height: c[1] };
  }
  if (isPlainObject(c) && isFiniteNumber(c.radius) && c.radius > 0 && isFiniteNumber(c.height) && c.height > 0) {
    return { radius: c.radius, height: c.height };
  }
  throw new WorldError(`${where}.cylinder must be { radius, height } (> 0), got ${formatValue(c)}`);
}

function checkSphere(s: unknown, where: string): { radius: number } {
  if (isFiniteNumber(s) && s > 0) return { radius: s };
  if (isPlainObject(s) && isFiniteNumber(s.radius) && s.radius > 0) return { radius: s.radius };
  throw new WorldError(`${where}.sphere must be a positive radius or { radius }, got ${formatValue(s)}`);
}

function checkObjectShape(o: Record<string, unknown>, out: WorldObject, where: string): void {
  if ("box" in o) {
    out.box = vec(o.box, `${where}.box`, true);
  } else if ("cylinder" in o) {
    out.cylinder = checkCylinder(o.cylinder, where);
  } else if ("sphere" in o) {
    out.sphere = checkSphere(o.sphere, where);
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
}

function checkJoint(j: unknown, where: string): WorldJoint {
  if (!isPlainObject(j) || (j.type !== "hinge" && j.type !== "slide")) {
    throw new WorldError(`${where} must be a map with type: hinge or slide, got ${formatValue(j)}`);
  }
  for (const k of Object.keys(j)) {
    if (!JOINT_KEYS.includes(k)) throw new WorldError(`${where}: unknown key ${k} (known: ${JOINT_KEYS.join(", ")})`);
  }
  const out: WorldJoint = { type: j.type };
  if (j.axis !== undefined) out.axis = vec(j.axis, `${where}.axis`);
  if (out.axis?.every((x) => x === 0)) throw new WorldError(`${where}.axis must not be [0, 0, 0]`);
  if (j.at !== undefined) out.at = vec(j.at, `${where}.at`);
  let [lowest, highest] = j.type === "hinge" ? [-180, 180] : [-Infinity, Infinity];
  if (j.range !== undefined) {
    const r = j.range;
    if (!Array.isArray(r) || r.length !== 2 || !r.every(isFiniteNumber) || r[0] >= r[1]) {
      throw new WorldError(`${where}.range must be [lowest, highest], got ${formatValue(r)}`);
    }
    if (r[0] < lowest || r[1] > highest) {
      throw new WorldError(`${where}.range of a hinge must be within -180 and 180 degrees, got ${formatValue(r)}`);
    }
    [lowest, highest] = out.range = [r[0], r[1]];
  }
  if (j.start !== undefined) {
    if (!isFiniteNumber(j.start) || j.start < lowest || j.start > highest) {
      throw new WorldError(`${where}.start must be a number within its range, got ${formatValue(j.start)}`);
    }
    out.start = j.start;
  }
  for (const k of ["damping", "friction", "stiffness"] as const) {
    const v = j[k];
    if (v === undefined) continue;
    if (!isFiniteNumber(v) || v < 0) throw new WorldError(`${where}.${k} must be at least 0, got ${formatValue(v)}`);
    out[k] = v;
  }
  if (j.rest !== undefined) {
    if (!isFiniteNumber(j.rest)) throw new WorldError(`${where}.rest must be a number, got ${formatValue(j.rest)}`);
    if (!out.stiffness) throw new WorldError(`${where}.rest is where a spring pulls it: it needs stiffness`);
    out.rest = j.rest;
  }
  return out;
}

function checkTurn(o: Record<string, unknown>, where: string): Pick<WorldObject, "yaw" | "rotation"> {
  if (o.yaw !== undefined && !isFiniteNumber(o.yaw)) {
    throw new WorldError(`${where}.yaw must be degrees, got ${formatValue(o.yaw)}`);
  }
  return {
    ...(o.yaw !== undefined ? { yaw: o.yaw } : {}),
    ...(o.rotation !== undefined ? { rotation: vec(o.rotation, `${where}.rotation`) } : {}),
  };
}

function checkObjectOptions(o: Record<string, unknown>, out: WorldObject, where: string): void {
  Object.assign(out, checkTurn(o, where));
  if (o.scale !== undefined) out.scale = vec(o.scale, `${where}.scale`, true);
  if (o.color !== undefined) out.color = checkColor(o.color, `${where}.color`);
  if (o.static !== undefined) {
    if (typeof o.static !== "boolean") {
      throw new WorldError(`${where}.static must be true or false, got ${formatValue(o.static)}`);
    }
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
  if (o.joint !== undefined) {
    out.joint = checkJoint(o.joint, `${where}.joint`);
    if (out.static !== undefined) {
      throw new WorldError(`${where}: static is not for an object with a joint, which moves by it`);
    }
  }
}

/** What everything placed in a world can say: whose frame it is in, and that the editor is to leave it there. */
function checkPlaced(o: Record<string, unknown>, where: string): Placed {
  const { parent, locked } = o;
  if (parent !== undefined && (typeof parent !== "string" || !PATH.test(parent))) {
    throw new WorldError(
      `${where}.parent must name an object or a layout entry (or a part of one, as door/leaf), got ${formatValue(parent)}`,
    );
  }
  if (locked !== undefined && typeof locked !== "boolean") {
    throw new WorldError(`${where}.locked must be true or false, got ${formatValue(locked)}`);
  }
  return { ...(parent !== undefined ? { parent } : {}), ...(locked ? { locked } : {}) };
}

/** `position` as [x, y, z], or as [x, y] with z left to be worked out (world/tree.ts). */
function checkPosition(position: unknown, where: string): { position: Vec3; autoZ?: true } {
  if (Array.isArray(position) && position.length === 2) {
    return { position: vec([...(position as unknown[]), 0], `${where}.position`), autoZ: true };
  }
  return { position: vec(position ?? [0, 0, 0], `${where}.position`) };
}

/** An object of its own (`top`), or one in a group or a template. */
export function checkObject(o: unknown, where: string, top = false): WorldObject {
  if (!isPlainObject(o)) {
    throw new WorldError(`${where} must be an object ({ box, cylinder, sphere, plane, asset, file, or group })`);
  }
  for (const k of Object.keys(o)) {
    if (PLACED_KEYS.includes(k)) {
      if (top) continue;
      throw new WorldError(`${where}: ${k} is for an object of its own; the parts of a group are in the group's frame`);
    }
    if (!OBJECT_KEYS.includes(k)) throw new WorldError(`${where}: unknown key ${k}`);
  }
  const presentShapes = OBJECT_SHAPE_KEYS.filter((k) => k in o);
  if (presentShapes.length !== 1) {
    throw new WorldError(`${where} must specify exactly one of box, cylinder, sphere, plane, asset, file, or group`);
  }
  const out: WorldObject = { ...checkPosition(o.position, where), ...checkPlaced(o, where) };
  if (o.on !== undefined) {
    if (typeof o.on !== "string" || !PATH.test(o.on)) {
      throw new WorldError(
        `${where}.on must name an object (or a part of one, as shelf/board), got ${formatValue(o.on)}`,
      );
    }
    if (out.parent) {
      throw new WorldError(`${where}: on or parent, not both: position [x, y] stands it on its parent already`);
    }
    out.on = o.on;
  }
  checkObjectShape(o, out, where);
  checkObjectOptions(o, out, where);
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
      ...(entry.ref !== undefined ? { ref: entry.ref.trim() } : {}),
      scope,
    };
  }
  return out;
}

function checkView(v: unknown, where: string): WorldView {
  if (!isPlainObject(v) || "position" in v === "follow" in v) {
    throw new WorldError(
      `${where} must be { position: [x, y, z], look_at: [x, y, z], free?: true } (fixed, or free: moved with the mouse) or { follow: <instance>, ... } (following a robot)`,
    );
  }
  for (const k of Object.keys(v)) {
    if (!["position", "follow", "free", "look_at", "fov", ...PLACED_KEYS, ...FOLLOW_ONLY].includes(k)) {
      throw new WorldError(
        `${where}: unknown key ${k} (known: position, follow, free, look_at, fov, ${[...PLACED_KEYS, ...FOLLOW_ONLY].join(", ")})`,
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
    const placed = checkPlaced(v, where);
    return {
      position: vec(v.position, `${where}.position`),
      look_at,
      fov,
      ...(v.free ? { free: true } : {}),
      ...placed,
    };
  }
  const placed = PLACED_KEYS.filter((k) => k in v);
  if (placed.length) {
    throw new WorldError(
      `${where}: ${placed.join(", ")} is for a fixed view (position:), not one that follows a robot`,
    );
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
    ...(v.link !== undefined ? { link: v.link } : {}),
    mode: mode as ViewMode,
    offset: vec(v.offset ?? FOLLOW_OFFSET, `${where}.offset`),
    look_at,
    smooth,
    fov,
  };
}

/** What things are given by, `parent` and `on`, is there, and none is given by itself, however far around. */
export function checkTree(w: Required<Pick<World, "objects" | "layout" | "robots" | "views">>, file: string): void {
  type Given = Placed & { on?: string };
  const things: Record<string, Given> = { ...w.objects, ...w.layout };
  const next = (o: Given): string | undefined => (o.parent ?? o.on)?.split("/")[0];
  for (const section of ["objects", "layout", "robots", "views"] as const) {
    for (const [name, o] of Object.entries(w[section] as Record<string, Given>)) {
      const where = `${file}: ${section}.${name}.${o.parent ? "parent" : "on"}`;
      const way = [name];
      for (let at = next(o); at; at = next(things[at])) {
        if (!(at in things)) {
          const robot = at in w.robots ? " (a robot is no parent; a view follows one: follow)" : "";
          throw new WorldError(`${where}: there is no object or layout entry ${at}${robot}`);
        }
        if (section !== "robots" && section !== "views" && at === name) {
          throw new WorldError(`${where}: it would be given by itself: ${[...way, name].join(" → ")}`);
        }
        if (way.includes(at, 1)) break; // the ring is another's, which says so
        way.push(at);
      }
    }
  }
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
  if (d.geo_origin !== undefined && !isPlainObject(d.geo_origin)) {
    throw new WorldError(
      `${file}: geo_origin must be { lat in [-90, 90], lon in [-180, 180], alt in m }, got ${formatValue(d.geo_origin)}`,
    );
  }
  const g: Record<string, unknown> = { ...GEO_ORIGIN, ...(d.geo_origin ?? {}) };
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
    objects[n] = checkObject(o, `${file}: objects.${n}`, true);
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
    robots[ns] = {
      robot: r.robot,
      position: vec(r.position ?? [0, 0, 0], `${file}: robots.${ns}.position`),
      yaw,
      ...checkPlaced(r, `${file}: robots.${ns}`),
    };
  }
  const views: Record<string, WorldView> = {};
  for (const [n, v] of Object.entries(names<Record<string, unknown>>(d, "views", file, NAME_RULE))) {
    views[n] = checkView(v, `${file}: views.${n}`);
  }
  const layout: Record<string, LayoutEntry> = {};
  for (const [n, v] of Object.entries(names<unknown>(d, "layout", file, NAME_RULE))) {
    if (n in objects) throw new WorldError(`${file}: layout.${n} and objects.${n}: one name for each`);
    layout[n] = checkLayoutEntry(v, `${file}: layout.${n}`, checkObject, (o, where) => ({
      ...("position" in o ? checkPosition(o.position, where) : {}),
      ...checkTurn(o, where),
      ...checkPlaced(o, where),
    }));
  }
  checkTree({ objects, layout, robots, views }, file);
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
    layout,
  };
}

/** What a view is, in a few words: "fixed at (-4, -4, 3)", "free from (5, 0, 2) in desk's frame", "follows r1 (yaw)". */
export function describeView(v: WorldView): string {
  if ("follow" in v) return `follows ${v.follow}${v.link ? `'s ${v.link}` : ""} (${v.mode})`;
  const frame = v.parent ? ` in ${v.parent}'s frame` : "";
  return `${v.free ? "free from" : "fixed at"} (${v.position.join(", ")})${frame}`;
}
