// Reads what world.yaml says of a thing by its table (shared/params.ts): the keys that has and no others, each within its
// limits. What is wrong is said with its place in the file.

import { ASSET_REF, NAME, NAME_RULE } from "../shared/constants";
import { WorldError } from "../shared/errors";
import { applies, type Entry, type Limits, type Row, type Table } from "../shared/params";
import { type WorldObject } from "../shared/types";
import { formatValue, isFiniteNumber, isPlainObject } from "../shared/validation";

export interface Reading {
  /** What is left out gets what it is then. */
  fill?: boolean;
  /** It is laid over something else (shared/laid.ts): null takes away, and nothing has to be there. */
  patch?: boolean;
  /** Reads an object that is repeated. */
  object?: (o: unknown, where: string) => WorldObject;
}

const UNITS: Record<string, string> = { m: "metres", "°": "degrees", s: "seconds" };

const fits = (v: unknown, { min, above, max, whole }: Limits): v is number =>
  isFiniteNumber(v) &&
  (min === undefined || v >= min) &&
  (above === undefined || v > above) &&
  (max === undefined || v <= max) &&
  (!whole || Number.isInteger(v));

const words = (...some: (string | false | undefined)[]): string => some.filter(Boolean).join(" ");

/** The limits of a number in words. */
const limitsOf = ({ min, above, max }: Limits): string | undefined => {
  if (above !== undefined) return `above ${above}`;
  if (min !== undefined && max !== undefined) return `in [${min}, ${max}]`;
  return min !== undefined ? `of at least ${min}` : undefined;
};

/** The keys of a table: "{ size, at? }". */
const keysOf = (table: Table): string =>
  `{ ${Object.entries(table)
    .map(([key, { must }]) => (must ? key : `${key}?`))
    .join(", ")} }`;

/** What has to be there, in words; `of`: the entry it is in. */
function wanted(row: Row, of: Entry): string {
  const unit = "unit" in row ? (typeof row.unit === "function" ? row.unit(of) : row.unit) : undefined;
  switch (row.is) {
    case "number":
      return words(row.whole ? "a whole number" : (UNITS[unit ?? ""] ?? "a number"), limitsOf(row));
    case "numbers": {
      const each = words(row.whole && "whole numbers", limitsOf(row));
      return words(`[${row.each.join(", ")}]${each && `, each ${each}`}`, unit && `in ${UNITS[unit] ?? unit}`);
    }
    case "flag":
      return "true or false";
    case "choice":
      return `one of ${row.of.join(", ")}`;
    case "color":
      return words("[r, g, b]", row.alpha && "or [r, g, b, a]", "in [0, 1]", row.none && "or false for none");
    case "text":
      return "text";
    case "asset":
      return `"<library>/<asset_id>"`;
    case "robot":
      return "the name of a robot in the world";
    case "object":
      return "an object ({ box, cylinder, sphere, plane, asset, file, or group })";
    case "table": {
      const keys = Object.keys(row.of);
      const short = keys.length > 1 ? `[${keys.join(", ")}]` : `the ${keys[0]} alone`;
      return words(keysOf(row.of), row.short && `or ${short}`);
    }
    case "list":
      return words("a list of", row.least !== undefined && `at least ${row.least}`, `${row.one}s:`, wanted(row.of, of));
    case "map":
      return `a map of ${row.one}s: <name>: ${keysOf(row.of)}`;
  }
}

/** A table that is given by its numbers alone, in their order, with their names. */
function named(table: Table, v: unknown): unknown {
  const keys = Object.keys(table);
  const all: unknown[] = Array.isArray(v) ? v : [v];
  return isPlainObject(v) || all.length !== keys.length ? v : Object.fromEntries(keys.map((key, i) => [key, all[i]]));
}

/** The value of a key; `of`: the entry that has it. */
function valueOf(row: Row, v: unknown, where: string, of: Entry, how: Reading): unknown {
  if (how.patch && v === null) return v;
  const no = () => new WorldError(`${where} must be ${wanted(row, of)}, got ${formatValue(v)}`);
  switch (row.is) {
    case "number":
      if (fits(v, row)) return v;
      break;
    case "numbers":
      if (!Array.isArray(v) || v.length !== row.each.length || !v.every((x) => fits(x, row))) break;
      if (row.way && !v.some(Boolean)) throw new WorldError(`${where} must not be [${v.join(", ")}]`);
      return v;
    case "flag":
      if (typeof v === "boolean") return v;
      break;
    case "choice":
      if (row.of.some((one) => one === v)) return v;
      break;
    case "color": {
      if (row.none && v === false) return v;
      const long = Array.isArray(v) && (v.length === 3 || (row.alpha && v.length === 4));
      if (long && v.every((x) => fits(x, { min: 0, max: 1 }))) return v;
      break;
    }
    case "text":
      if (typeof v === "string" && v) return v;
      break;
    case "asset":
      if (typeof v === "string" && ASSET_REF.test(v)) return v;
      break;
    case "robot":
      if (typeof v === "string" && NAME.test(v)) return v;
      break;
    case "object":
      // where it is repeated is said elsewhere: of its own position only the height counts, worked out if it is left out
      if (isPlainObject(v) && how.object) return how.object({ position: [0, 0], ...v }, where);
      break;
    case "table": {
      const entry = row.short ? named(row.of, v) : v;
      if (isPlainObject(entry)) return read(row.of, entry, where, how);
      break;
    }
    case "list":
      if (!Array.isArray(v) || v.length < (row.least ?? 0)) break;
      return v.map((one, i) => valueOf(row.of, one, `${where}[${i}]`, of, { ...how, patch: false })); // it is one value
    case "map": {
      if (!isPlainObject(v)) break;
      const bad = Object.keys(v).find((name) => !NAME.test(name));
      if (bad !== undefined) throw new WorldError(`${where}.${bad}: ${NAME_RULE}`);
      const one = (it: unknown, name: string) =>
        how.patch && it === null ? it : read(row.of, it, `${where}.${name}`, how);
      return Object.fromEntries(Object.entries(v).map(([name, it]) => [name, one(it, name)]));
    }
  }
  throw no();
}

/** Of an entry what a table has; the entry may say more. */
export function pick<T>(table: Table, entry: Entry, where: string, how: Reading = {}): T {
  const out: Record<string, unknown> = {};
  for (const [key, row] of Object.entries(table)) {
    if (entry[key] !== undefined || (row.must && !how.patch))
      out[key] = valueOf(row, entry[key], `${where}.${key}`, entry, how);
    else if (how.fill && "dflt" in row && row.dflt !== undefined && applies(row, entry)) {
      out[key] = structuredClone(row.dflt);
    }
  }
  return out as T;
}

/** An entry by its table, which has all that it can say. */
export function read<T>(table: Table, v: unknown, where: string, how: Reading = {}): T {
  if (!isPlainObject(v)) throw new WorldError(`${where} must be ${keysOf(table)}, got ${formatValue(v)}`);
  const strange = Object.keys(v).find((key) => !(key in table));
  if (strange !== undefined) {
    throw new WorldError(`${where}: unknown key ${strange} (known: ${Object.keys(table).join(", ")})`);
  }
  return pick(table, v, where, how);
}
