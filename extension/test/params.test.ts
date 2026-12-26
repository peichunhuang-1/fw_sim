// The tables that world.yaml is read by and the World Editor's fields are made from (src/shared/params.ts), and
// spec/world.schema.json, which others check a world.yaml with: both say the same of every key.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { ASSET_REF } from "../src/shared/constants";
import {
  type Limits,
  LAYOUT,
  LAYOUT_KINDS,
  OBJECT,
  type Row,
  SHAPES,
  type Table,
  VIEW,
  VIEW_KINDS,
} from "../src/shared/params";

type Schema = Record<string, unknown>;
const file = path.resolve(__dirname, "../../../spec/world.schema.json");
const all = JSON.parse(fs.readFileSync(file, "utf8")) as Schema & { $defs: Record<string, Schema> };

const numbers = (of: Limits, count: number, most = count): Schema => ({
  type: "array",
  items: number(of),
  minItems: count,
  maxItems: most,
});
const number = ({ min, above, max, whole }: Limits): Schema => ({
  type: whole ? "integer" : "number",
  ...(min === undefined ? {} : { minimum: min }),
  ...(above === undefined ? {} : { exclusiveMinimum: above }),
  ...(max === undefined ? {} : { maximum: max }),
});
const table = (of: Table): Schema => {
  const required = Object.keys(of).filter((key) => of[key].must);
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(of).map(([key, row]) => [key, schemaOf(row)])),
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
};
const OBJECT_SCHEMA = { object: true }; // stands for the schema of any object

/** What a schema says of a row's key. */
function schemaOf(row: Row): Schema {
  const dflt = "dflt" in row && row.dflt !== undefined && row.is !== "list" ? { default: row.dflt } : {};
  switch (row.is) {
    case "number":
      return { ...number(row), ...dflt };
    case "numbers":
      return { ...numbers(row, row.each.length), ...dflt };
    case "flag":
      return { type: "boolean" };
    case "choice": {
      const names = { type: "string", enum: row.of.filter((it) => typeof it === "string") };
      return { ...(names.enum.length < row.of.length ? { oneOf: [{ type: "boolean" }, names] } : names), ...dflt };
    }
    case "text":
      return { type: "string", minLength: 1 };
    case "color": {
      const color = numbers({ min: 0, max: 1 }, 3, row.alpha ? 4 : 3);
      return row.none ? { oneOf: [{ const: false }, color] } : color;
    }
    case "asset":
      return { type: "string", pattern: ASSET_REF.source.replaceAll("\\/", "/") };
    case "robot":
      return { type: "string", pattern: "^[a-z0-9_]+$" };
    case "object":
      return OBJECT_SCHEMA;
    case "table": {
      const keys = Object.values(row.of);
      if (!row.short) return table(row.of);
      const [first] = keys;
      assert.ok(first.is === "number");
      return { oneOf: [keys.length > 1 ? numbers(first, keys.length) : number(first), table(row.of)] };
    }
    case "list": {
      const least = row.least === undefined ? {} : { minItems: row.least };
      return { type: "array", items: schemaOf(row.of), ...least };
    }
    case "map":
      return { type: "object", propertyNames: { pattern: "^[a-z][a-z0-9_]*$" }, additionalProperties: table(row.of) };
  }
}

/** The file's schema with what it refers to in place, without its words, and without what the tables do not say: that a
 * flag that is left out is off. */
function plain(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(plain);
  if (typeof schema !== "object" || schema === null) return schema;
  const { $ref, description: _words, ...rest } = schema as Schema;
  if ($ref === "#/$defs/worldObject") return OBJECT_SCHEMA;
  if (rest.type === "boolean" && rest.default === false) delete rest.default;
  const at = (path: string) => path.split("/").reduce<unknown>((of, key) => (of as Schema)[key], all);
  const def = typeof $ref === "string" ? (plain(at($ref.replace("#/", ""))) as Schema) : {};
  return { ...def, ...Object.fromEntries(Object.entries(rest).map(([key, v]) => [key, plain(v)])) };
}

test("the schema has the keys of an object that the tables have, each within the same limits", () => {
  const { properties } = all.$defs.wholeObject as { properties: Record<string, Schema> };
  const { asset, ...shapes } = SHAPES;
  const rows: Table = { ...shapes, ...OBJECT };
  const others = ["file", "group", "position", "on", "parent", "locked"];
  assert.deepEqual(Object.keys(properties).sort(), [...Object.keys(rows), ...others].sort());
  for (const [key, row] of Object.entries(rows)) assert.deepEqual(plain(properties[key]), schemaOf(row), key);
  const beside = (all.$defs.assetObject as { properties: Record<string, Schema> }).properties;
  assert.deepEqual(plain(beside.asset), schemaOf(asset));
});

test("over what an asset says it lays the same keys: null for each, and a table by some of its own", () => {
  const { properties } = all.$defs.different as { properties: Record<string, Schema> };
  const rows: Table = { ...SHAPES, ...OBJECT };
  assert.deepEqual(Object.keys(properties).sort(), [...Object.keys(rows), "file", "position"].sort());
  const laid = (row: Row): Schema => {
    if (row.is === "map") return { type: ["object", "null"], propertyNames: { pattern: "^[a-z][a-z0-9_]*$" } };
    if (row.is !== "table") return { oneOf: [schemaOf(row), { type: "null" }] };
    const keys = Object.keys(row.of);
    const short = keys.length > 1 ? "array" : "number";
    return row.short
      ? { type: ["object", short, "null"] }
      : { type: ["object", "null"], propertyNames: { enum: keys } };
  };
  for (const [key, row] of Object.entries(rows)) assert.deepEqual(plain(properties[key]), laid(row), key);
});

test("the schema has the kinds of layout entries that the tables have, with the same keys and limits", () => {
  const { layout } = all.properties as { layout: { additionalProperties: { oneOf: Schema[] } } };
  const kinds = layout.additionalProperties.oneOf as { required: string[]; properties: Record<string, Schema> }[];
  assert.deepEqual(kinds.flatMap(({ required }) => required).sort(), [...LAYOUT_KINDS].sort());
  for (const { required, properties } of kinds) {
    const [kind] = required as [keyof typeof LAYOUT];
    assert.deepEqual(Object.keys(properties), [kind, "position", "yaw", "rotation", "parent", "locked"]);
    const { anyOf: _either, ...given } = properties[kind];
    assert.deepEqual(plain(given), table(LAYOUT[kind]), kind);
  }
});

test("the schema has the kinds of views that the tables have, with the same keys and limits", () => {
  const { views } = all.properties as { views: { additionalProperties: { oneOf: Schema[] } } };
  const kinds = views.additionalProperties.oneOf as { required: string[]; properties: Record<string, Schema> }[];
  assert.deepEqual(
    kinds.map(({ required }) => required),
    VIEW_KINDS.map((kind) => [kind]),
  );
  VIEW_KINDS.forEach((kind, i) => {
    const { parent, locked, ...properties } = kinds[i].properties;
    assert.deepEqual([!!parent, !!locked], [kind === "position", true]);
    assert.deepEqual(plain({ ...kinds[i], properties }), table(VIEW[kind]), kind);
  });
});
