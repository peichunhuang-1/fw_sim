// Synchronizes a paused running world (its static objects and robot instances) with world.yaml.
// Respects BackendCapabilities.hot_edit_topology ("in_place" vs "rebuild_on_pause").
// Nothing here imports vscode so it can be unit-tested independently.

import { isDeepStrictEqual } from "node:util";
import {
  type BackendCapabilities,
  DEFAULT_CAPABILITIES,
  type World,
  type WorldObject,
  type WorldRobot,
} from "../shared/types";
import { type InstanceSummary, type WorldStatus } from "../world_client";
import { type Compiled } from "./wire";

export interface SyncableWorld {
  readonly state: { readonly instances: InstanceSummary[] };
  readonly capabilities?: BackendCapabilities;
  request(cmd: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

function describeObject(name: string, o: WorldObject): string {
  const pos = `(${o.position.join(", ")})${o.parent ? ` of ${o.parent}` : ""}`;
  if (o.box) return `box ${name} at ${pos}, size ${o.box.join(" × ")}`;
  if (o.cylinder) return `cylinder ${name} at ${pos} (r=${o.cylinder.radius}, h=${o.cylinder.height})`;
  if (o.sphere) return `sphere ${name} at ${pos} (r=${o.sphere.radius})`;
  if (o.plane) return `plane ${name} at ${pos}`;
  if (o.asset) return `asset ${name} (${o.asset}) at ${pos}`;
  if (o.file) return `mesh ${name} (${o.file}) at ${pos}`;
  if (o.group) return `group ${name} (${Object.keys(o.group).length} child(ren)) at ${pos}`;
  return `object ${name} at ${pos}`;
}

const SHAPES = ["box", "cylinder", "sphere", "plane", "file", "group"] as const;
const EXTRAS = ["yaw", "rotation", "scale", "color", "static", "mass", "collision", "parent"] as const;

/** An object as the world server keeps it (world_schema.object_spec): its shape in one form, only the keys it reads,
 *  keys in order. Two objects are the same object in the world when these are equal. */
export function objectKey(o: unknown): string {
  return JSON.stringify(canonicalObject(o));
}

function canonicalObject(o: unknown): Record<string, unknown> {
  const src = (o ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { position: src.position ?? [0, 0, 0] };
  const shape = SHAPES.find((k) => src[k] !== undefined && src[k] !== null);
  if (shape === "cylinder") {
    const c = src.cylinder as number[] | { radius: number; height: number };
    out.cylinder = Array.isArray(c) ? { height: c[1], radius: c[0] } : { height: c.height, radius: c.radius };
  } else if (shape === "sphere") {
    const r = src.sphere as number | { radius: number };
    out.sphere = { radius: typeof r === "number" ? r : r.radius };
  } else if (shape === "group") {
    const g = src.group as Record<string, unknown>;
    out.group = Object.fromEntries(
      Object.keys(g)
        .sort()
        .map((k) => [k, canonicalObject(g[k])]),
    );
  } else if (shape) {
    out[shape] = src[shape];
  }
  for (const k of EXTRAS) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  if (out.yaw === 0) delete out.yaw; // as one that is not given
  if (src.joint) out.joint = Object.fromEntries(Object.entries(src.joint).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Object.fromEntries(
    Object.keys(out)
      .sort()
      .map((k) => [k, out[k]]),
  );
}

const keyOf = (objects: Record<string, WorldObject>, name: string): string => objectKey(objects[name]);
const holderOf = (o?: WorldObject): string | undefined => o?.parent?.split("/")[0];

/** The names of objects, each after that of what holds it. */
function parentsFirst(objects: Record<string, WorldObject>): string[] {
  const depth = (name: string): number => {
    const parent = holderOf(objects[name]);
    return parent ? 1 + depth(parent) : 0;
  };
  return Object.keys(objects).sort((a, b) => depth(a) - depth(b));
}

function movedRobot(want: WorldRobot, inst: InstanceSummary): boolean {
  return (
    want.robot !== inst.robot ||
    JSON.stringify(want.position) !== JSON.stringify(inst.position) ||
    want.yaw !== inst.yaw
  );
}

/** Where the objects of an expanded world are in the next one that are somewhere else there, or that `strayed` names;
 * undefined: something else of them, or of the robots, is not the same either, or one is elsewhere on what holds it. */
export function movedObjects(
  before: World,
  after: World,
  strayed: string[] = [],
): ({ name: string } & Pick<WorldObject, "position" | "yaw" | "rotation">)[] | undefined {
  const [was, is] = [before, after].map(({ objects }) => objects);
  const still = (o: WorldObject): Partial<WorldObject> => {
    const { position: _p, yaw: _y, rotation: _r, ...rest } = o;
    return o.parent ? o : rest;
  };
  const names = Object.keys(is);
  const others =
    names.length !== Object.keys(was).length ||
    names.some((n) => !was[n] || !isDeepStrictEqual(still(was[n]), still(is[n]))) ||
    !isDeepStrictEqual(before.robots, after.robots);
  if (others) return undefined;
  const moved = names.filter((n) => strayed.includes(n) || objectKey(was[n]) !== objectKey(is[n]));
  if (moved.some((n) => is[n].parent !== undefined)) return undefined; // one that is held is sent again
  return moved.map((name) => {
    const { position, yaw = 0, rotation } = is[name];
    return { name, position, ...(rotation ? { rotation } : { yaw }) };
  });
}

/** What a running world was built with, by what its status says of it. */
export function builtWorld(world: World, s: WorldStatus): World {
  return {
    ...world,
    name: s.name,
    physicsDt: s.physics_dt,
    geoOrigin: s.geo_origin ?? world.geoOrigin,
    ground: s.ground ?? world.ground,
    light: s.light ?? world.light,
  };
}

/** Whether a running world, by its status, has all that a world says; its views aside. */
export function inStep({ world, ir }: Compiled, s: WorldStatus): boolean {
  const built = builtWorld(world, s);
  const { lat, lon, alt } = built.geoOrigin;
  const g = world.geoOrigin;
  const has = s.objects ?? {};
  const names = Object.keys(ir.objects);
  return (
    built.name === world.name &&
    built.physicsDt === world.physicsDt &&
    lat === g.lat &&
    lon === g.lon &&
    alt === g.alt &&
    built.ground === world.ground &&
    built.light === world.light &&
    names.length === Object.keys(has).length &&
    names.every((n) => has[n] && objectKey(has[n]) === objectKey(ir.objects[n])) &&
    s.instances.length === Object.keys(world.robots).length &&
    s.instances.every((i) => world.robots[i.ns] && !movedRobot(world.robots[i.ns], i))
  );
}

/**
 * Brings the running (paused) world in line with another:
 * - For "rebuild_on_pause" backends (e.g. Genesis, MuJoCo), sends `reload_world` with the full compiled WorldIR.
 * - For "in_place" backends (e.g. Isaac Sim, Mock), applies incremental object and robot diffs.
 * Returns a human-readable summary line per applied change.
 */
export async function syncWorldToRunning(
  ctl: SyncableWorld,
  { world, ir }: Compiled,
  placeRobot: (ns: string, entry: WorldRobot) => Promise<void>,
): Promise<string[]> {
  const caps = ctl.capabilities ?? DEFAULT_CAPABILITIES;
  if (caps.hot_edit_topology === "rebuild_on_pause") {
    await ctl.request("reload_world", { world: ir }, 300_000);
    return [
      `rebuilt scene (${Object.keys(world.objects).length} object(s), ${Object.keys(world.robots).length} robot(s))`,
    ];
  }

  const live = new Map(ctl.state.instances.map((i) => [i.ns, i]));
  const out: string[] = [];

  const status = (await ctl.request("status")) as { objects?: Record<string, WorldObject> };
  const currentObjects = status.objects ?? {};
  const desiredObjects = ir.objects;

  const same = (name: string) =>
    !!desiredObjects[name] && !!currentObjects[name] && keyOf(currentObjects, name) === keyOf(desiredObjects, name);
  // what is held goes before its parent does, or changes; and comes back after that
  const gone = new Set<string>();
  for (const name of parentsFirst(currentObjects)) {
    const parent = holderOf(currentObjects[name]);
    if (!desiredObjects[name] || (parent && (gone.has(parent) || !same(name)))) gone.add(name);
  }
  for (const name of [...gone].reverse()) {
    await ctl.request("remove_object", { name });
    if (!desiredObjects[name]) out.push(`object ${name} removed`);
  }
  for (const name of parentsFirst(desiredObjects)) {
    if (same(name) && !gone.has(name)) continue;
    await ctl.request("upsert_object", { name, spec: desiredObjects[name] });
    if (!same(name)) out.push(describeObject(name, world.objects[name] ?? desiredObjects[name]));
  }

  for (const [ns, inst] of live) {
    const want = world.robots[ns];
    const moved = want && movedRobot(want, inst);
    if (!want || moved) {
      await ctl.request("remove_instance", { ns });
      out.push(`${ns} removed${moved ? " (placed again below)" : ""}`);
      live.delete(ns);
    }
  }
  for (const [ns, entry] of Object.entries(world.robots)) {
    if (live.has(ns)) continue;
    await placeRobot(ns, entry);
    out.push(`${ns} (${entry.robot}) placed at (${entry.position.join(", ")}), yaw ${entry.yaw}°`);
  }

  return out;
}
