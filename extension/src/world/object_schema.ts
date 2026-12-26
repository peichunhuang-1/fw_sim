// The checks of one object of world.yaml, and of what asset.yaml says an asset is made of: each key by its table
// (shared/params.ts), and what holds between them. What is written beside an `asset:` is laid over what that says
// (world/made_of.ts), so by itself it can be a part of a joint, or null, which takes away. No vscode, no Node.

import { jointEnds } from "../shared/assembly";
import { NAME, NAME_RULE } from "../shared/constants";
import { WorldError } from "../shared/errors";
import { piecesOf } from "../shared/openings";
import { OBJECT, SHAPES } from "../shared/params";
import { type Patch, type Placed, type Vec3, type WorldJoint, type WorldObject } from "../shared/types";
import { formatValue, isPlainObject, parseVec3 } from "../shared/validation";
import { pick } from "./read_params";

const SHAPE_KEYS = [...Object.keys(SHAPES), "file", "group"];
const OBJECT_KEYS = [...SHAPE_KEYS, ...Object.keys(OBJECT), "position", "on"];
const PLACED_KEYS = ["parent", "locked"];
const PART_KEYS = OBJECT_KEYS.filter((key) => key !== "on"); // what a world can say of a part of an asset
const PATH = /^[a-z][a-z0-9_]*(\/[a-z][a-z0-9_]*)*$/; // of an object, or of a part in one
const PART = /^[a-z0-9_]+(\/[a-z0-9_]+)*$/; // of one in an asset

const worldErr = (msg: string) => new WorldError(msg);
export const vec = (v: unknown, where: string, positive = false): Vec3 => parseVec3(v, where, worldErr, positive);

function checkFile(file: unknown, where: string): string {
  if (typeof file === "string" && file.trim()) return file;
  throw new WorldError(`${where}.file must be a non-empty model file path, got ${formatValue(file)}`);
}

/** What an object is, by the one key that says it. */
function checkShape(o: Record<string, unknown>, where: string, whole: boolean): Partial<WorldObject> {
  if ("file" in o) return { file: checkFile(o.file, where) };
  if ("group" in o) {
    if (!isPlainObject(o.group)) throw new WorldError(`${where}.group must be a map of child objects`);
    const group: Record<string, WorldObject> = {};
    for (const [name, part] of Object.entries(o.group)) {
      if (!NAME.test(name)) throw new WorldError(`${where}.group.${name}: ${NAME_RULE}`);
      group[name] = checkObject(part, `${where}.group.${name}`, { whole });
    }
    return { group };
  }
  return pick(SHAPES, o, where);
}

/** What holds between the numbers of a joint. */
function checkJoint(j: WorldJoint, where: string): void {
  const { type, range, start, stiffness, rest } = j;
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
export function checkPlaced(o: Record<string, unknown>, where: string): Placed {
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
export function checkPosition(position: unknown, where: string): { position: Vec3; autoZ?: true } {
  if (Array.isArray(position) && position.length === 2) {
    return { position: vec([...(position as unknown[]), 0], `${where}.position`), autoZ: true };
  }
  return { position: vec(position ?? [0, 0, 0], `${where}.position`) };
}

/** What is laid over something: each key by itself, as nothing is known here of what that says. */
function checkPatch(o: Record<string, unknown>, where: string): Record<string, unknown> {
  const { file } = o;
  return {
    ...pick<object>(SHAPES, o, where, { patch: true }),
    ...(file === undefined ? {} : { file: file && checkFile(file, where) }),
    ...pick<object>(OBJECT, o, where, { patch: true }),
  };
}

/** What a world says of the parts of an asset, by their paths. */
function checkParts(parts: unknown, where: string): Record<string, Patch> {
  if (!isPlainObject(parts)) {
    throw new WorldError(`${where} must be a map: <part of the asset>: { what is different of it }`);
  }
  const all = Object.entries(parts).map(([path, patch]): [string, Patch] => {
    const at = `${where}.${path}`;
    if (!PART.test(path)) throw new WorldError(`${at}: a part is given by its name, and those it is in: door/handle`);
    if (patch === null) return [path, patch];
    if (!isPlainObject(patch)) throw new WorldError(`${at} must be a map of what is different, or null: without it`);
    const strange = Object.keys(patch).find((key) => !PART_KEYS.includes(key));
    if (strange) throw new WorldError(`${at}: unknown key ${strange} (known: ${PART_KEYS.join(", ")})`);
    const { position, group } = patch;
    if (position !== undefined && position !== null) checkPosition(position, at);
    if (group !== undefined && group !== null) {
      throw new WorldError(
        `${at}.group: the parts in it are said by their paths too (${path}/...); null takes it away`,
      );
    }
    const rest = Object.entries({ position, group }).filter(([, v]) => v !== undefined);
    return [path, { ...checkPatch(patch, at), ...Object.fromEntries(rest) }];
  });
  return Object.fromEntries(all);
}

/** An object of its own (`top`), or one in a group or a template; `whole`: what its assets say is in it already. */
export function checkObject(o: unknown, where: string, { top = false, whole = false } = {}): WorldObject {
  if (!isPlainObject(o)) {
    throw new WorldError(`${where} must be an object ({ box, cylinder, sphere, plane, asset, file, or group })`);
  }
  const over = "asset" in o && !whole;
  for (const k of Object.keys(o)) {
    if (PLACED_KEYS.includes(k)) {
      if (top) continue;
      throw new WorldError(`${where}: ${k} is for an object of its own; the parts of a group are in the group's frame`);
    }
    if (k === "parts" && !over) throw new WorldError(`${where}: parts are those of an asset: it needs asset`);
    if (k !== "parts" && !OBJECT_KEYS.includes(k)) throw new WorldError(`${where}: unknown key ${k}`);
  }
  if (over ? "group" in o : SHAPE_KEYS.filter((k) => k in o).length !== 1) {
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
  if (over) {
    const { asset } = SHAPES;
    const parts = o.parts === undefined ? {} : { parts: checkParts(o.parts, `${where}.parts`) };
    return Object.assign(out, checkPatch(o, where), pick({ asset }, o, where), parts);
  }
  Object.assign(out, checkShape(o, where, whole));
  checkOptions(o, out, where);
  return out;
}
