// world.yaml (fw_world: 1 | 2) schema validation and human-readable view descriptions.
// Zero vscode dependencies so unit tests and worldc run it directly.

import * as path from "node:path";
import {
  FW_WORLD,
  FW_WORLD_SUPPORTED,
  GEO_ORIGIN,
  NAME,
  NAME_RULE,
  PHYSICS_DT,
  ROBOT_NAME_RULE,
} from "../shared/constants";
import { WorldError } from "../shared/errors";
import { TURN, VIEW, VIEW_KINDS } from "../shared/params";
import { type LayoutEntry, type World, type WorldLibraryDecl, type WorldRobot, type WorldView } from "../shared/types";
import { type Turn } from "../shared/pose";
import { formatValue, isFiniteNumber, isPlainObject, validateNameMap } from "../shared/validation";
import { checkLayoutEntry } from "./layout_schema";
import { checkObject, checkPlaced, checkPosition, vec } from "./object_schema";
import { pick, read } from "./read_params";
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

const worldErr = (msg: string) => new WorldError(msg);
const names = <T>(d: Record<string, unknown>, key: string, file: string, rule: string): Record<string, T> =>
  validateNameMap<T>(d, key, file, rule, worldErr);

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
  const [kind, ...more] = isPlainObject(v) ? VIEW_KINDS.filter((key) => key in v) : [];
  if (!isPlainObject(v) || !kind || more.length) {
    throw new WorldError(
      `${where} must be { position: [x, y, z], look_at: [x, y, z], free?: true } (fixed, or free: moved with the mouse) or { follow: <instance>, ... } (following a robot)`,
    );
  }
  const { parent: _parent, locked: _locked, ...own } = v;
  const placed = checkPlaced(v, where);
  const others = Object.fromEntries(VIEW_KINDS.filter((it) => it !== kind).flatMap((it) => Object.entries(VIEW[it])));
  const other = Object.keys(own).find((key) => !(key in VIEW[kind]) && key in others);
  if (other ?? (placed.parent && kind === "follow")) {
    throw new WorldError(`${where}: ${other ?? "parent"} is not for a view that has ${kind}`);
  }
  const { free, ...rest } = read<WorldView & { free?: boolean }>(VIEW[kind], own, where, { fill: true });
  return { ...rest, ...(free ? { free } : {}), ...placed };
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
  objects: (o: unknown, where: string) => checkObject(o, where, { top: true }),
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
