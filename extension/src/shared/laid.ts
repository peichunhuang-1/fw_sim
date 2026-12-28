// What is said of something that is given elsewhere, as a JSON Merge Patch (RFC 7386): each key takes the place of what is
// there, however deep, null takes that away, and a list is one value. And the way back: what has to be said to get
// something else. No vscode, no Node.

import { isPlainObject } from "./validation";

/** Whether two values of JSON are the same, in whatever order their keys are. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return keysOf(a, b).every((key) => same(a[key], b[key]));
}

const keysOf = (...some: object[]): string[] => [...new Set(some.flatMap(Object.keys))];

/** A value with a patch laid over it. */
export function laid(on: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(on) ? { ...on } : {};
  for (const [key, v] of Object.entries(patch)) {
    if (v === null) delete out[key];
    else out[key] = laid(out[key], v);
  }
  return out;
}

/** The patch over `under` that makes `is` of it, where `patch` makes `was`: what is the same as it was stays as it is
 * said, and of what is as it is `under` nothing is said (undefined). */
export function relaid(patch: unknown, under: unknown, was: unknown, is: unknown): unknown {
  if (same(was, is)) return patch;
  if (same(under, is)) return undefined;
  if (is === undefined) return null;
  if (!isPlainObject(under) || !isPlainObject(is)) return is;
  const [said, now] = isPlainObject(patch) && isPlainObject(was) ? [patch, was] : [{}, under];
  const all = keysOf(said, under, is).map((key) => [key, relaid(said[key], under[key], now[key], is[key])]);
  return Object.fromEntries(all.filter(([, v]) => v !== undefined));
}
