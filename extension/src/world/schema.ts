// world.yaml (fw_world: 1 | 2) schema validation and human-readable view descriptions.
// Zero vscode dependencies so unit tests and worldc run it directly.

import * as path from "node:path";
import { jointEnds } from "../shared/assembly";
import {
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
import { piecesOf } from "../shared/openings";
import { OBJECT, SHAPES, TURN } from "../shared/params";
import {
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
import { type Turn } from "../shared/pose";
import { formatValue, isFiniteNumber, isPlainObject, parseVec3, validateNameMap } from "../shared/validation";
import { checkLayoutEntry } from "./layout_schema";
import { pick } from "./read_params";
import { checkTree } from "./tree";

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
const OBJECT_SHAPE_KEYS = [...Object.keys(SHAPES), "file", "group"];
const OBJECT_KEYS = [...OBJECT_SHAPE_KEYS, ...Object.keys(OBJECT), "position", "on"];
const PLACED_KEYS = ["parent", "locked"];
const PATH = /^[a-z][a-z0-9_]*(\/[a-z][a-z0-9_]*)*$/; // of an object, or of a part in one

const worldErr = (msg: string) => new WorldError(msg);
const vec = (v: unknown, where: string, positive = false): Vec3 => parseVec3(v, where, worldErr, positive);
const names = <T>(d: Record<string, unknown>, key: string, file: string, rule: string): Record<string, T> =>
  validateNameMap<T>(d, key, file, rule, worldErr);

/** What an object is, by the one key that says it. */
function checkShape(o: Record<string, unknown>, where: string): Partial<WorldObject> {
  if ("file" in o) {
    if (typeof o.file !== "string" || !o.file.trim()) {
      throw new WorldError(`${where}.file must be a non-empty model file path, got ${formatValue(o.file)}`);
    }
    return { file: o.file };
  }
  if ("group" in o) {
    if (!isPlainObject(o.group)) throw new WorldError(`${where}.group must be a map of child objects`);
    const group: Record<string, WorldObject> = {};
    for (const [name, part] of Object.entries(o.group)) {
      if (!NAME.test(name)) throw new WorldError(`${where}.group.${name}: ${NAME_RULE}`);
      group[name] = checkObject(part, `${where}.group.${name}`);
    }
    return { group };
  }
  return pick(SHAPES, o, where);
}

/** What holds between the numbers of a joint. */
function checkJoint(j: WorldJoint, where: string): void {
  const { type, axis, range, start, stiffness, rest } = j;
  if (axis?.every((x) => x === 0)) throw new WorldError(`${where}.axis must not be [0, 0, 0]`);
  if (range && range[0] >= range[1]) {
    throw new WorldError(`${where}.range must be [lowest, highest], got ${formatValue(range)}`);
  }
  if (type === "hinge" && range && (range[0] < -180 || range[1] > 180)) {
    throw new WorldError(`${where}.range of a hinge must be within -180 and 180 degrees, got ${formatValue(range)}`);
  }
  const [lowest, highest] = jointEnds(j);
  if (start !== undefined && (start < lowest || start > highest)) {
    throw new WorldError(`${where}.start must be a number within its range, got ${start}`);
  }
  if (rest !== undefined && !stiffness) {
    throw new WorldError(`${where}.rest is where a spring pulls it: it needs stiffness`);
  }
}

/** The rest that an object can say of itself, and what holds between that and its shape. */
function checkOptions(o: Record<string, unknown>, out: WorldObject, where: string): void {
  Object.assign(out, pick(OBJECT, o, where));
  if (out.joint) {
    checkJoint(out.joint, `${where}.joint`);
    if (out.static !== undefined) {
      throw new WorldError(`${where}: static is not for an object with a joint, which moves by it`);
    }
  }
  if (out.openings) {
    if (!out.box) throw new WorldError(`${where}: openings are for a box`);
    if (!piecesOf(out.box, out.openings).length)
      throw new WorldError(`${where}: its openings leave nothing of the box`);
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
  Object.assign(out, checkShape(o, where));
  checkOptions(o, out, where);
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

function checkRobot(r: unknown, where: string): WorldRobot {
  if (!isPlainObject(r) || typeof r.robot !== "string" || !NAME.test(r.robot)) {
    throw new WorldError(`${where} must be { robot: <its robot.yaml's name>, position: [x, y, z], yaw: <degrees> }`);
  }
  const yaw = r.yaw ?? 0;
  if (!isFiniteNumber(yaw)) {
    throw new WorldError(`${where}.yaw must be a number of degrees, got ${formatValue(yaw)}`);
  }
  const position = vec(r.position ?? [0, 0, 0], `${where}.position`);
  return { robot: r.robot, position, yaw, ...checkPlaced(r, where) };
}

const checkLayout = (v: unknown, where: string): LayoutEntry =>
  checkLayoutEntry(v, where, checkObject, (o, at) => ({
    ...("position" in o ? checkPosition(o.position, at) : {}),
    ...pick<Turn>(TURN, o, at),
    ...checkPlaced(o, at),
  }));

const ENTRIES = {
  objects: (o: unknown, where: string) => checkObject(o, where, true),
  layout: checkLayout,
  robots: checkRobot,
  views: checkView,
};
type Section = keyof typeof ENTRIES;
type EntryOf<S extends Section> = ReturnType<(typeof ENTRIES)[S]>;

/** What a section of world.yaml says under a name, checked by itself: nothing here knows of the rest of the world. */
export const checkEntry = <S extends Section>(section: S, name: string, v: unknown, file: string): EntryOf<S> =>
  ENTRIES[section](v, `${file}: ${section}.${name}`) as EntryOf<S>;

const checkSection = <S extends Section>(d: Record<string, unknown>, section: S, file: string, rule = NAME_RULE) => {
  const all = Object.entries(names<unknown>(d, section, file, rule));
  return Object.fromEntries(all.map(([name, v]) => [name, checkEntry(section, name, v, file)]));
};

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
  const objects = checkSection(d, "objects", file);
  const robots = checkSection(d, "robots", file, ROBOT_NAME_RULE);
  const views = checkSection(d, "views", file);
  const layout = checkSection(d, "layout", file);
  const twice = Object.keys(layout).find((n) => n in objects);
  if (twice) throw new WorldError(`${file}: layout.${twice} and objects.${twice}: one name for each`);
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
