// Synchronizes a paused running world (its static objects and robot instances) with world.yaml.
// Respects BackendCapabilities.hot_edit_topology ("in_place" vs "rebuild_on_pause").
// Nothing here imports vscode so it can be unit-tested independently.

import {
  type BackendCapabilities,
  DEFAULT_CAPABILITIES,
  type World,
  type WorldIR,
  type WorldObject,
  type WorldRobot,
} from "../shared/types";
import { type InstanceSummary, type WorldStatus } from "../world_client";

export interface SyncableWorld {
  readonly state: { readonly instances: InstanceSummary[] };
  readonly capabilities?: BackendCapabilities;
  request(cmd: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

function describeObject(name: string, o: WorldObject): string {
  const pos = `(${o.position.join(", ")})`;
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
const EXTRAS = ["yaw", "rotation", "scale", "color", "static", "mass", "collision"] as const;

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
  if (src.joint) out.joint = Object.fromEntries(Object.entries(src.joint).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Object.fromEntries(
    Object.keys(out)
      .sort()
      .map((k) => [k, out[k]]),
  );
}

function movedRobot(want: WorldRobot, inst: InstanceSummary): boolean {
  return (
    want.robot !== inst.robot ||
    JSON.stringify(want.position) !== JSON.stringify(inst.position) ||
    want.yaw !== inst.yaw
  );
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

/** Whether a running world, by its status, has all that `world` (`ir`: compiled for it) says; its views aside. */
export function inStep(world: World, ir: WorldIR, s: WorldStatus): boolean {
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
 * Brings the running (paused) world in line with `world`:
 * - For "rebuild_on_pause" backends (e.g. Genesis, MuJoCo), sends `reload_world` with the full compiled WorldIR.
 * - For "in_place" backends (e.g. Isaac Sim, Mock), applies incremental object and robot diffs.
 * Returns a human-readable summary line per applied change.
 */
export async function syncWorldToRunning(
  ctl: SyncableWorld,
  world: World,
  placeRobot: (ns: string, entry: WorldRobot) => Promise<void>,
  buildWorldIR?: (w: World) => WorldIR,
): Promise<string[]> {
  const caps = ctl.capabilities ?? DEFAULT_CAPABILITIES;
  if (caps.hot_edit_topology === "rebuild_on_pause" && buildWorldIR) {
    await ctl.request("reload_world", { world: buildWorldIR(world) }, 300_000);
    return [
      `rebuilt scene (${Object.keys(world.objects).length} object(s), ${Object.keys(world.robots).length} robot(s))`,
    ];
  }

  const live = new Map(ctl.state.instances.map((i) => [i.ns, i]));
  const out: string[] = [];

  const status = (await ctl.request("status")) as { objects?: Record<string, WorldObject> };
  const currentObjects = status.objects ?? {};
  const desiredObjects = buildWorldIR ? buildWorldIR(world).objects : world.objects;

  for (const name of Object.keys(currentObjects)) {
    if (desiredObjects[name]) continue;
    await ctl.request("remove_object", { name });
    out.push(`object ${name} removed`);
  }
  for (const [name, o] of Object.entries(desiredObjects)) {
    if (currentObjects[name] && objectKey(currentObjects[name]) === objectKey(o)) continue;
    await ctl.request("upsert_object", { name, spec: o });
    out.push(describeObject(name, world.objects[name] ?? o));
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
