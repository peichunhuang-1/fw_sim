// The checks of `layout:` entries in world.yaml: each kind by its table (shared/params.ts), and what holds between its
// keys.

import { WorldError } from "../shared/errors";
import { applies, LAYOUT, LAYOUT_KINDS, type LayoutKind } from "../shared/params";
import { type AlongSpec, type LayoutEntry, type LayoutPlace, type WorldObject } from "../shared/types";
import { formatValue, isPlainObject } from "../shared/validation";
import { read } from "./read_params";

const PLACE = ["position", "yaw", "rotation", "parent", "locked"]; // beside the kind: where all of it is, and in whose frame
const ITEM = /^[nab]\d+$/; // what an along calls its items

const err = (msg: string) => new WorldError(msg);

/** What stands at each spot is one of the two. */
function checkItem(o: object, where: string): void {
  if ("asset" in o === "object" in o) throw err(`${where}: give asset: <library>/<id> or object: { box: ..., ... }`);
}

function checkAlong(s: AlongSpec, given: object, where: string): void {
  if (!s.stretch) {
    if (s.every === undefined) throw err(`${where}: give every: how far it is from one to the next (or stretch: true)`);
    if (s.openings) throw err(`${where}.openings are for what is made as long as the path: they need stretch: true`);
    return;
  }
  const { cylinder, sphere, file, box, yaw, rotation = [0, 0, yaw ?? 0], scale } = s.object ?? {};
  if (cylinder ?? sphere) throw err(`${where}.stretch: what is round cannot be stretched`);
  if (file) throw err(`${where}.stretch: how long a file: is nobody knows; import it (fw-sim asset import)`);
  if (rotation[1] || rotation[2])
    throw err(`${where}.object: what is stretched has its x along the path: only roll it`);
  if (s.openings && (!box || scale))
    throw err(`${where}.openings are for a box, as large as it says: object: { box: [...] }`);
  const odd = Object.entries(LAYOUT.along).find(([key, row]) => key in given && !applies(row, { ...s }))?.[0];
  if (odd) throw err(`${where}.${odd} is not for what is stretched: that fills the path from end to end`);
  if (!s.openings) return;
  for (const [name, { through }] of Object.entries(s.openings)) {
    if (ITEM.test(name)) throw err(`${where}.openings.${name}: the items are called so (n1, n2, ...)`);
    if (through === "x") throw err(`${where}.openings.${name}.through: x goes along the path; give y or z`);
  }
}

/** One `layout:` entry, checked (checkWorld calls it; checkObject checks an `object:` template, checkPlace where all of
 * it is). */
export function checkLayoutEntry(
  v: unknown,
  where: string,
  checkObject: (o: unknown, where: string) => WorldObject,
  checkPlace: (o: Record<string, unknown>, where: string) => LayoutPlace,
): LayoutEntry {
  const [kind, ...more] = isPlainObject(v) ? Object.keys(v).filter((k) => !PLACE.includes(k)) : [];
  if (!isPlainObject(v) || more.length || !LAYOUT_KINDS.includes(kind as LayoutKind)) {
    const kinds = LAYOUT_KINDS.map((k) => `{ ${k}: ... }`).join(", ");
    throw err(`${where} must be one of ${kinds} (and ${PLACE.join(", ")} of all of it), got ${formatValue(v)}`);
  }
  const at = `${where}.${kind}`;
  const given = v[kind];
  if ((kind === "along" || kind === "grid") && isPlainObject(given)) checkItem(given, at);
  const spec: object = read(LAYOUT[kind as LayoutKind], given, at, { fill: true, object: checkObject });
  if (kind === "along") checkAlong(spec as AlongSpec, given as object, at);
  return { [kind]: spec, ...checkPlace(v, where) } as LayoutEntry;
}
