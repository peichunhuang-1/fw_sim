// Objects and layout entries as world.yaml writes them. No vscode, no Node.

import type { LayoutEntry, LayoutItem, WorldObject, WrittenObject } from "../shared/types";

/** An object as world.yaml writes it: an automatic height back to [x, y] (and nested groups the same). */
export function forYaml(o: WorldObject): WrittenObject {
  const { autoZ, group, ...rest } = o;
  const out: WrittenObject = { ...rest };
  if (out.position && (autoZ || o.on)) out.position = [out.position[0], out.position[1]]; // its height is worked out
  if (group) out.group = Object.fromEntries(Object.entries(group).map(([k, c]) => [k, forYaml(c)]));
  return out;
}

/** The same for a layout entry: where all of it is, and what stands at its spots. */
export function layoutForYaml({ autoZ, ...e }: LayoutEntry): Record<string, unknown> {
  const item = (spec: LayoutItem) => ({ ...spec, ...(spec.object ? { object: forYaml(spec.object) } : {}) });
  return {
    ...e,
    ...("along" in e ? { along: item(e.along) } : "grid" in e ? { grid: item(e.grid) } : {}),
    ...(autoZ && e.position ? { position: e.position.slice(0, 2) } : {}),
  };
}
