// Shared validation helpers for world.yaml, robot.yaml, and configuration parsing.

import { NAME } from "./constants";
import { Vec3 } from "./types";

export const isFiniteNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

export const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Format a value in an error message consistently with Python's protocol.py (_show). */
export const formatValue = (x: unknown): string => JSON.stringify(x === undefined ? null : x);

export function parseVec3(v: unknown, where: string, makeError: (msg: string) => Error, positive = false): Vec3 {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isFiniteNumber) || (positive && v.some((x) => x <= 0))) {
    throw makeError(`${where} must be [x, y, z]${positive ? ", each above 0" : ""} in metres, got ${formatValue(v)}`);
  }
  return [v[0], v[1], v[2]];
}

export function validateNameMap<T>(
  d: Record<string, unknown>,
  key: string,
  file: string,
  rule: string,
  makeError: (msg: string) => Error,
): Record<string, T> {
  const m = d[key] ?? {};
  if (!isPlainObject(m)) {
    throw makeError(`${file}: ${key} must be a map (name: ...)`);
  }
  for (const k of Object.keys(m)) {
    if (!NAME.test(k)) {
      throw makeError(`${file}: ${key}.${k}: ${rule}`);
    }
  }
  return m as Record<string, T>;
}
