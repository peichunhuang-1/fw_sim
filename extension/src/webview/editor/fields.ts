// Fields for what world.yaml says of a thing, made from the tables of that (shared/params.ts): one for each key. What is
// left out there is empty here, with what it is then in grey, and what is emptied here is left out there. So it is with
// what an asset is made of: grey is what that says, and world.yaml gets what is different from it.

import { objectAt, saidAround, withObjectAt } from "../../shared/assembly";
import { NAME, NAME_RULE } from "../../shared/constants";
import {
  applies,
  type ChoiceRow,
  type ColorRow,
  type Entry,
  LAYOUT,
  LAYOUT_KINDS,
  type ListRow,
  type MapRow,
  type NumberRow,
  type NumbersRow,
  OBJECT,
  type Row,
  SHAPES,
  type Table,
  type TableRow,
  type TextRow,
  TURN,
  VIEW,
  VIEW_KINDS,
} from "../../shared/params";
import type { AlongSpec, AssetInfo, LayoutEntry, Vec3, WorldObject, WorldRobot, WorldView } from "../../shared/types";
import { quatOf } from "../../shared/pose";
import { aimOf, pointsOf, posed, withPoints } from "../../shared/views";
import { roundNum } from "../../shared/format";
import { assetAt, byAssets, entryFor, isMadeOfItself, repeating, withAsset, writtenOut } from "../../world/made_of";
import { hexToRgb, rgbToHex } from "./state";

/** What fields need to know of the page they are on. */
export interface Around {
  /** The assets and the world's robots that there are to choose from, by the names that a world has for them. */
  installed: string[];
  robots: string[];
  /** What is known of the assets, and of those that they are made of. */
  assets: Map<string, AssetInfo>;
  /** Which lists the user opened or shut, by where they are. */
  open: Map<string, boolean>;
  /** What an object is where it says nothing itself, by key: a value, or words for it. */
  unset: (o: WorldObject) => Entry;
  /** Something was added or taken away here: everything is to be read, and to be in world.yaml. */
  changed: () => void;
}

/** What is there to type and to choose for a value of world.yaml. */
export interface Field<T = unknown> {
  el: HTMLElement;
  /** What it says; undefined: nothing, which leaves it out. Throws Unread. */
  read: () => T;
  /** What is beside it changed: it may be called otherwise now. */
  beside?: (of: Entry) => void;
}

/** What is in an input cannot be read: that says why itself. */
export class Unread extends Error {
  constructor(readonly input: HTMLInputElement) {
    super(input.validationMessage);
  }
}

/** Where a field is. */
interface Spot {
  id: string;
  /** The entry it is in, as that is written here now. */
  of: () => Entry;
  /** What it is when it says nothing: a value, or words for it. */
  unset?: unknown;
  /** What an asset says of it, where that is more than one value. */
  under?: unknown;
}

const isEntry = (v: unknown): v is Entry => typeof v === "object" && v !== null && !Array.isArray(v);
const entryOf = (v: unknown): Entry | undefined => (isEntry(v) ? v : undefined);
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What a field says, if it can be read. */
function said<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    if (e instanceof Unread) return undefined;
    throw e;
  }
}

/** `read`, but `was` for as long as it says what it said at first: a default that is written stays written, and a colour
 * that no #rrggbb is exactly stays what it is. */
function keeping(read: () => unknown, was: unknown): () => unknown {
  const first = said(read);
  return () => {
    const now = read();
    return equal(now, first) ? was : now;
  };
}

// ----------------------------------------------------------------------------------------------- what they are made of

/** An element with some of its properties, and what is in it. */
function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...inside: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...inside);
  return el;
}

/** `title`: what it does, where its text alone does not say that. */
function button(text: string, press: () => void, title?: string): HTMLButtonElement {
  const el = make("button", { type: "button", className: "btn", textContent: text });
  if (title) Object.assign(el, { title, ariaLabel: title });
  el.addEventListener("click", press);
  return el;
}

const labelled = (text: string, htmlFor: string, ...inside: Node[]): HTMLElement =>
  make("div", { className: "field" }, make("label", { htmlFor, textContent: text }), ...inside);

const wide = (el: HTMLElement): HTMLElement => {
  el.classList.add("wide");
  return el;
};

/** An input for a number; `unset`: what that is when nothing is said, in grey. */
function numberInput(id: string, value: unknown, unset?: unknown, step?: number): HTMLInputElement {
  const placeholder = String(unset ?? "");
  const input = make("input", { id, type: "number", step: String(step ?? "any"), placeholder });
  const written = value === undefined || value === null ? "" : String(value);
  input.defaultValue = written === placeholder ? "" : written;
  if (typeof unset !== "number") return input;
  // the number in grey is there to go on from, with the keys and the arrows; left as it is, it is grey again
  input.addEventListener("focus", () => {
    if (input.value || input.validity.badInput) return;
    input.value = placeholder;
    input.select();
  });
  input.addEventListener("blur", () => {
    if (input.value === placeholder) input.value = "";
  });
  return input;
}

function numberIn(input: HTMLInputElement): number | undefined {
  if (input.validity.badInput) throw new Unread(input);
  return input.value === "" || input.value === input.placeholder ? undefined : Number(input.value);
}

/** Several numbers in a row, each with a name of its own. */
const rowOf = (inputs: HTMLInputElement[], names: string[]): HTMLElement => {
  inputs.forEach((input, i) => (input.ariaLabel = names[i]));
  return make("div", { className: `row${inputs.length}` }, ...inputs);
};

/** "x" is "X" to who reads it, and "width" what it is. */
const called = (name: string): string => (name.length === 1 ? name.toUpperCase() : name);
const upper = (text: string): string => text[0].toUpperCase() + text.slice(1);

/** What can be opened and shut, and is as the user left it. */
function folded(id: string, title: string, open: boolean, around: Around, ...inside: Node[]): HTMLElement {
  const summary = make("summary", { textContent: title });
  const el = make("details", { open: around.open.get(id) ?? open, ariaLabel: title }, summary, ...inside);
  summary.addEventListener("click", () => around.open.set(id, !el.open));
  return wide(el);
}

/** One of several: what it goes by, or says, with the button that takes it away beside that, and the rest below. */
function item(name: string, less: HTMLButtonElement, head: Node, ...rest: Node[]): HTMLElement {
  const el = make("div", { className: "item", ariaLabel: name }, head, less, ...rest);
  el.setAttribute("role", "group");
  return el;
}

// ------------------------------------------------------------------------------------------- one for each kind of row

function numberField(row: NumberRow, value: unknown, { id, of, unset = row.dflt }: Spot): Field {
  const input = numberInput(id, value, unset, row.step);
  const el = labelled("", id, input);
  const beside = (now: Entry) => void (el.firstElementChild!.textContent = row.label + unitOf(row, now));
  beside(of());
  return { el, beside, read: keeping(() => numberIn(input), value) };
}

const unitOf = ({ unit }: NumberRow | NumbersRow, of: Entry): string => {
  const it = typeof unit === "function" ? unit(of) : unit;
  return it ? ` (${it})` : "";
};

function numbersField(row: NumbersRow, value: unknown, { id, of, unset = row.dflt }: Spot): Field {
  const [now, empty] = [listOf(value), listOf(unset)];
  const inputs = row.each.map((_, i) => numberInput(`${id}-${i}`, now[i], empty[i], row.step));
  const names = row.each.map(called);
  const el = wide(labelled("", inputs[0].id, rowOf(inputs, names)));
  const beside = (entry: Entry) => {
    const unit = unitOf(row, entry);
    el.firstElementChild!.textContent = `${row.label} [${names.join(", ")}]${unit}`;
    inputs.forEach((input, i) => (input.ariaLabel = `${row.label} ${names[i]}${unit}`));
  };
  beside(of());
  const read = () => {
    const all = inputs.map(numberIn);
    // null: one of them alone cannot be left out, which is for the check of world.yaml to say
    return all.every((v) => v === undefined) ? undefined : all.map((v, i) => v ?? empty[i] ?? null);
  };
  return { el, beside, read: keeping(read, value) };
}

function flagField(label: string, value: unknown, { id, unset = false }: Spot): Field {
  const input = make("input", { id, type: "checkbox", defaultChecked: (value ?? unset) === true });
  const read = () => (input.checked === unset ? undefined : input.checked);
  return { el: make("label", { className: "inline" }, input, label), read: keeping(read, value) };
}

function choiceField(row: ChoiceRow, value: unknown, { id, unset = row.unset ?? "default" }: Spot): Field {
  // true and false are other words for some of the rest: only what is written so is shown so
  const offered = row.of.filter((it) => typeof it === "string" || it === value);
  const option = (says: string, textContent: string, defaultSelected: boolean) =>
    make("option", { value: says, textContent, defaultSelected });
  const dflt = offered.find((it) => it === unset);
  const now = value ?? dflt;
  const none = row.must || dflt !== undefined ? [] : [option("", String(unset), now === undefined)];
  const select = make("select", { id }, ...none, ...offered.map((it) => option(String(it), String(it), it === now)));
  const read = () => {
    const chosen = offered.find((it) => String(it) === select.value);
    return chosen === dflt ? undefined : chosen;
  };
  return { el: labelled(row.label, id, select), read: keeping(read, value) };
}

function textField(row: TextRow, value: unknown, { id, unset = row.unset ?? "" }: Spot): Field {
  const defaultValue = typeof value === "string" ? value : "";
  const input = make("input", { id, type: "text", defaultValue, placeholder: String(unset), spellcheck: false });
  return { el: labelled(row.label, id, input), read: () => input.value.trim() || undefined };
}

/** One of several things that have names. */
function nameField(label: string, value: unknown, { id }: Spot, all: string[]): Field {
  const names = [...new Set([...(typeof value === "string" ? [value] : []), ...all])].sort();
  const options = names.map((name) => make("option", { textContent: name, defaultSelected: name === value }));
  const select = make("select", { id }, ...options);
  return { el: wide(labelled(label, id, select)), read: () => select.value };
}

function colorField(row: ColorRow, value: unknown, { id, unset = row.unset }: Spot): Field {
  const own = Array.isArray(value) ? (value as number[]) : undefined;
  const drawn = Array.isArray(unset) ? (unset as number[]) : [0.5, 0.5, 0.5];
  let given = !!own;
  const swatch = make("input", { id, type: "color", className: "color-swatch", defaultValue: rgbToHex(own ?? drawn) });
  const solid = row.alpha ? numberInput(`${id}-solid`, own && (own[3] ?? 1), drawn[3] ?? 1, 0.1) : undefined;
  if (solid) solid.ariaLabel = `${row.label}: how solid it is, 0 to 1`;
  const there = make("input", { type: "checkbox", defaultChecked: value !== false, hidden: !row.none });
  there.ariaLabel = `${row.label}: there is one`;
  const drop = () => {
    given = false;
    swatch.value = rgbToHex(drawn);
    show();
  };
  const none = button("×", drop, `${row.label}: none of its own`);
  const show = () => {
    swatch.disabled = !there.checked;
    swatch.classList.toggle("left-out", !given);
    swatch.title = given || typeof unset !== "string" ? "" : unset;
    none.disabled = !there.checked || !given;
  };
  there.addEventListener("change", show);
  swatch.addEventListener("input", () => {
    given = true;
    show();
  });
  show();
  const parts = make("div", { className: "color" }, there, swatch, ...(solid ? [solid] : []), none);
  const el = labelled(row.label + (solid ? ", and how solid it is (0 to 1)" : ""), id, parts);
  const read = () => {
    if (!there.checked) return false;
    const typed = solid && numberIn(solid);
    if (!given && typed === undefined) return undefined;
    const alpha = solid && (typed ?? drawn[3]);
    return [...hexToRgb(swatch.value), ...(alpha === undefined ? [] : [alpha])];
  };
  return { el: solid ? wide(el) : el, read: keeping(read, value) };
}

/** What can be added and taken away again is folded; what cannot is there with its fields alone. */
function tableField(row: TableRow, value: unknown, { id, of, under }: Spot, around: Around): Field {
  const { fresh, label } = row;
  const own = isEntry(value) ? tableFields(row.of, value, id, around, { under: entryOf(under) }) : undefined;
  let read = (): unknown => own?.read();
  if (!fresh) return { el: wide(own?.el ?? make("div")), read };
  const change = button(`${own ? "Take away the" : "Add a"} ${label.toLowerCase()}`, () => {
    const one = own ? undefined : (under ?? fresh(of())); // that of the asset again, if it has one
    read = () => one;
    around.changed();
  });
  const title = own ? label : `${label} (none)`;
  return { el: folded(id, title, false, around, ...(own ? [own.el] : []), change), read: () => read() };
}

function listField(row: ListRow, value: unknown, { id, of }: Spot, around: Around): Field {
  const ones = listOf(value).map((one, i) => {
    const label = `${upper(row.one)} ${i + 1}`;
    return { label, ...fieldOf({ ...row.of, label }, one, { id: `${id}-${i}`, of }, around) };
  });
  let now: Pick<Field, "read">[] = ones;
  const become = (next: typeof now) => {
    now = next;
    around.changed();
  };
  const els = ones.map((one) => {
    const less = button("×", () => become(now.filter((it) => it !== one)), `Take away ${one.label.toLowerCase()}`);
    less.disabled = ones.length <= (row.least ?? 0);
    const head = make("span", { className: "label", textContent: one.label });
    return row.of.is === "table" ? item(one.label, less, head, one.el) : item(one.label, less, one.el);
  });
  const more = button(`Add a ${row.one}`, () => {
    const one = row.fresh(of());
    become([...now, { read: () => one }]);
  });
  const read = () => (now.length ? now.map((it) => it.read()) : undefined);
  const el = folded(id, `${row.label} (${els.length})`, els.length > 0, around, ...els, more);
  return { el, read: keeping(read, value) };
}

/** Of what has names of its own, too: one that is called otherwise is the same one. */
function mapField(row: MapRow, value: unknown, { id, of, under }: Spot, around: Around): Field {
  const ones = Object.entries(isEntry(value) ? value : {}).map(([was, one], i) => {
    const input = make("input", { type: "text", defaultValue: was, spellcheck: false });
    input.ariaLabel = `Name of ${row.one} ${was}`;
    input.addEventListener("input", () => input.setCustomValidity(""));
    const fields = tableFields(row.of, entryOf(one) ?? {}, `${id}-${i}`, around, {
      under: entryOf(entryOf(under)?.[was]),
    });
    return { was, input, name: () => input.value.trim(), ...fields };
  });
  let now: (Pick<Field, "read"> & { name: () => string })[] = ones;
  const become = (next: typeof now) => {
    now = next;
    around.changed();
  };
  const els = ones.map((one) => {
    const less = button("×", () => become(now.filter((it) => it !== one)), `Take away ${row.one} ${one.was}`);
    return item(one.was, less, one.input, one.el);
  });
  const more = button(`Add an ${row.one}`, () => {
    const one = row.fresh(of());
    const names = now.map((it) => it.name());
    let n = 1;
    while (names.includes(`${row.one}_${n}`)) n++;
    become([...now, { name: () => `${row.one}_${n}`, read: () => one }]);
  });
  const read = () => {
    const names = now.map((it) => it.name());
    for (const { was, input, name } of ones.filter((it) => now.includes(it))) {
      const twice = name() !== was && names.filter((it) => it === name()).length > 1;
      if (NAME.test(name()) && !twice) continue;
      input.setCustomValidity(twice ? `There is another ${row.one} of this name` : upper(NAME_RULE));
      throw new Unread(input);
    }
    return now.length ? Object.fromEntries(now.map((it, i) => [names[i], it.read()])) : undefined;
  };
  const el = folded(id, `${row.label} (${els.length})`, els.length > 0, around, ...els, more);
  return { el, read: keeping(read, value) };
}

function fieldOf(row: Row, value: unknown, spot: Spot, around: Around): Field {
  switch (row.is) {
    case "number":
      return numberField(row, value, spot);
    case "numbers":
      return numbersField(row, value, spot);
    case "flag":
      return flagField(row.label, value, spot);
    case "choice":
      return choiceField(row, value, spot);
    case "color":
      return colorField(row, value, spot);
    case "text":
      return textField(row, value, spot);
    case "asset":
      return nameField(row.label, value, spot, around.installed);
    case "robot":
      return nameField(row.label, value, spot, around.robots);
    case "object": {
      // where it is repeated is said by the rest: of its own position there is only the height
      const place = { height: AUTOMATIC, across: false };
      const { el, read } = objectFields(value as WorldObject, "", spot.id, around, place);
      return { el: folded(spot.id, row.label, true, around, el), read };
    }
    case "table":
      return tableField(row, value, spot, around);
    case "list":
      return listField(row, value, spot, around);
    case "map":
      return mapField(row, value, spot, around);
  }
}

// --------------------------------------------------------------------------------------------------- whole entries

const stack = (...inside: Node[]): HTMLElement => make("div", { className: "fields" }, ...inside);

/** What there is to know of an entry besides what it says. */
interface Known {
  /** What a key is that nothing is said of, where that depends on what the entry is of: a value, or words for it. */
  unset?: Entry;
  /** What an asset says of it. The entry has that too, but for what is taken away of it. */
  under?: Entry;
  /** The entry as what it comes to: some of what there is to say of it depends on that. */
  as?: (entry: Entry) => Entry;
}
const IN_PARTS: Row["is"][] = ["table", "list", "map", "object", "asset", "robot"];
/** Whether it is one value, whose field can say nothing; the others have what there is. */
const isValue = ({ is }: Row): boolean => !IN_PARTS.includes(is);

/** An entry by its table: a field for each row that says something of it. What it says besides stays as it is. */
function tableFields(table: Table, entry: Entry, id: string, around: Around, known: Known = {}): Field<Entry> {
  const { unset = {}, under = {}, as = (of) => of } = known;
  // of what stands there one is given, an asset or an object: that is what it has
  const either = ({ is, must }: Row, key: string) => !must && (is === "asset" || is === "object") && !(key in entry);
  const rows = Object.entries(table).filter(([key, row]) => !row.aside && !either(row, key));
  /** Whether it says something of such an entry: what is typed for it itself does not change that. */
  const fits = (key: string, row: Row, of: Entry) => applies(row, { ...of, [key]: entry[key] });
  /** Whether it is as the asset says where nothing is said of it here; else that is taken away. */
  const isLeft = (key: string, row: Row) => isValue(row) && (key in entry || !fits(key, row, as(entry)));
  const given = (key: string, row: Row): unknown => (isLeft(key, row) ? under[key] : undefined);
  const left = (key: string, row: Row): unknown =>
    given(key, row) ?? unset[key] ?? ("dflt" in row ? row.dflt : undefined);
  /** What is said of it here; null: that it is not as the asset says, but nothing. */
  const own = (key: string, row: Row): unknown => {
    if (!isValue(row) || !(key in under)) return entry[key];
    return !isLeft(key, row) ? null : equal(entry[key], under[key]) ? undefined : entry[key];
  };
  const fields: { key: string; row: Row; field: Field }[] = [];
  /** The entry as it is written here now, with what it is where nothing is said. */
  const now = (): Entry => {
    const all = fields.map(({ key, row, field }) => {
      const isWords = given(key, row) === undefined && typeof left(key, row) === "string";
      return [key, said(field.read) ?? (isWords ? undefined : left(key, row))];
    });
    return as({ ...entry, ...Object.fromEntries(all) });
  };
  for (const [key, row] of rows) {
    const spot: Spot = { id: `${id}-${key}`, of: now, unset: left(key, row), under: under[key] };
    fields.push({ key, row, field: fieldOf(row, own(key, row), spot, around) });
  }
  const first = now();
  const el = stack(...fields.map(({ field }) => field.el));
  const show = () => {
    const of = now();
    for (const { key, row, field } of fields) {
      field.el.hidden = !fits(key, row, of);
      field.el.classList.toggle("left-out", isValue(row) && said(field.read) === undefined);
      field.beside?.(of);
    }
  };
  for (const type of ["input", "change"]) el.addEventListener(type, show);
  show();
  const read = () => {
    const out: Record<string, unknown> = { ...entry };
    const of = now();
    for (const { key, row, field } of fields) {
      const counts = fits(key, row, of);
      if (!counts && !fits(key, row, first)) continue; // it says nothing, and did not before
      let value = counts ? field.read() : undefined;
      if (counts && value === undefined) value = given(key, row);
      if (value === undefined || value === null) delete out[key];
      else out[key] = value;
    }
    return out;
  };
  return { el, read };
}

/** Where something is. `height`: what that is now, or words for it, if it can be left out and is worked out then.
 * `across`: whether it has a place of its own there, or only a height. */
interface Place {
  height?: number | string;
  across?: boolean;
}
const AUTOMATIC = "automatic";
type Placed = Partial<Pick<WorldObject, "position" | "autoZ" | "on" | "yaw" | "rotation">>;
/** Fields that write into an entry what more than one key of it says. */
interface Writing {
  el: HTMLElement;
  write: (entry: Placed) => void;
}

/** `by`: as an asset says it. */
function placeField(o: Placed, id: string, { height, across = true }: Place, by: Placed = {}): Writing {
  const own = o.position ?? [0, 0, 0];
  const automatic = !!o.autoZ || o.on !== undefined;
  const level = automatic || by.autoZ ? undefined : by.position?.[2]; // where nothing is said; else it is worked out
  const names = ["X", "Y", "Z"].slice(across ? 0 : 2);
  const inputs = names.map((name) => {
    const i = "XYZ".indexOf(name);
    if (i < 2 || height === undefined) return numberInput(`${id}-position-${i}`, own[i], by.position?.[i], 0.1);
    const [z, unset] = automatic ? [undefined, height] : [own[2], level ?? AUTOMATIC];
    return numberInput(`${id}-position-2`, z, unset, 0.1);
  });
  const row = rowOf(
    inputs,
    names.map((name) => `Position ${name} (m)`),
  );
  const first = inputs.map(numberIn);
  const write = (out: Placed) => {
    const now = inputs.map(numberIn);
    if (equal(now, first)) return;
    const [x = by.position?.[0], y = by.position?.[1], z = level] = across ? now : [own[0], own[1], now[0]];
    out.position = [x ?? null, y ?? null, z ?? (height === undefined ? null : 0)] as Vec3;
    if (z === undefined) {
      if (o.on === undefined) out.autoZ = true;
      return;
    }
    delete out.autoZ;
    delete out.on;
  };
  return { el: wide(labelled(`Position [${names.join(", ")}] (m)`, inputs[0].id, row)), write };
}

const anglesOf = ({ yaw = 0, rotation = [0, 0, yaw] }: Placed): Vec3 => rotation;

/** Which way it is turned: about all three axes, or, of what always stands upright, about the vertical. `by`: as an asset
 * says it. */
function turnField(o: Placed, id: string, by: Placed = {}, upright = false): Writing {
  const { step } = TURN.yaw;
  const [angles, unset] = [o, by].map((it) => anglesOf(it).slice(upright ? 2 : 0));
  const inputs = angles.map((v, i) => numberInput(`${id}-rotation-${i}`, v, unset[i], step));
  const turn = `${TURN.yaw.label} (°)`;
  const first = inputs.map(numberIn);
  const write = (out: Placed) => {
    const now = inputs.map(numberIn);
    if (equal(now, first)) return;
    const all = now.map((v, i) => v ?? unset[i]);
    const [x, y, z] = upright ? [0, 0, ...all] : all;
    delete out.yaw;
    delete out.rotation;
    if (x || y) out.rotation = [x, y, z];
    else if (z || unset.some(Boolean)) out.yaw = z;
  };
  if (upright) return { el: wide(labelled(turn, inputs[0].id, inputs[0])), write };
  const row = rowOf(inputs, [`${TURN.rotation.label} X (°)`, `${TURN.rotation.label} Y (°)`, turn]);
  return { el: wide(labelled(`${TURN.rotation.label} [X, Y, yaw] (°)`, inputs[0].id, row)), write };
}

/** An entry with fields for where it is, and `rest` for all else that `whole` reads. */
function withPlace<T extends Placed>(place: Writing[], whole: () => T, ...rest: HTMLElement[]): Field<T> {
  const read = () => {
    const out = whole();
    for (const { write } of place) write(out);
    return out;
  };
  return { el: stack(...place.map(({ el }) => el), ...rest.map(wide)), read };
}

/** An object, one of world.yaml's own or one that is repeated, or the part at a path of it ("cab/door"), be that written
 * there or what an asset is made of: it reads all of the object. */
export function objectFields(
  object: WorldObject,
  path: string,
  id: string,
  around: Around,
  place: Place,
): Field<WorldObject> {
  const { assets, installed } = around;
  const whole = writtenOut(object, assets);
  const all = { [path.split("/")[0]]: whole };
  const o = objectAt(all, path)!;
  const under = byAssets(object, path, assets) ?? {};
  const { asset, ...shapes } = SHAPES;
  const shape = Object.entries(shapes).filter(([key]) => key in o);
  const { yaw: _yaw, rotation: _rotation, ...rest } = OBJECT;
  const table: Table = { ...Object.fromEntries(shape), ...rest };
  const known = { unset: { ...around.unset(o), ...saidAround(all, path) }, under: under as Entry };
  const { el, read } = tableFields(table, { ...o }, id, around, known);
  const turned = [placeField(o, id, place, under), turnField(o, id, under)];

  // which one it is says the entry of the object, not what that comes to
  const ref = assetAt(object, path, assets);
  // only those it can be: not one that the part is in, nor one made of that, which is refused as made of itself
  const can = installed.filter((it) => it === ref || !isMadeOfItself(withAsset(object, path, it, assets), assets));
  const name = ref && nameField(asset.label, ref, { id: `${id}-asset`, of: () => ({}) }, can);
  const own = withPlace(turned, () => read() as unknown as WorldObject, ...(name ? [name.el] : []), el);
  const next = (): WorldObject => {
    const said = entryFor(object, withObjectAt(whole, path, own.read()), assets);
    const chosen = name ? String(name.read()) : ref;
    return !chosen || chosen === ref ? said : withAsset(said, path, chosen, assets);
  };
  return { el: own.el, read: next };
}

export function layoutFields(e: LayoutEntry, id: string, around: Around, place: Place): Field<LayoutEntry> {
  const kind = LAYOUT_KINDS.find((it) => it in e)!;
  const isRow = kind === "along" || kind === "grid";
  const as = (s: Entry) => (isRow ? { ...repeating(s as unknown as AlongSpec, around.assets) } : s);
  const { el, read } = tableFields(LAYOUT[kind], (e as unknown as Record<string, Entry>)[kind], id, around, { as });
  return withPlace([placeField(e, id, place), turnField(e, id)], () => ({ ...e, [kind]: read() }), el);
}

/** A robot stands upright, at the height it is given. */
export function robotFields(r: WorldRobot, id: string): Field<WorldRobot> {
  return withPlace([placeField(r, id, {}), turnField(r, id, {}, true)], () => ({ ...r }));
}

/** Which way a view looks and how its picture is turned, as angles. What it looks at says the most of that, so each shows
 * what is typed for the other; `now`: the view as it is written beside this, `target`: the inputs of what it looks at. */
function aimField(id: string, now: () => WorldView, target: HTMLInputElement[]): Field<Vec3 | undefined> {
  const angles = [0, 1, 2].map((i) => numberInput(`${id}-aim-${i}`, undefined, undefined, 5));
  let { up } = now();
  const show = () => {
    const aim = aimOf({ ...now(), up });
    angles.forEach((input, i) => (input.value = String(roundNum([aim.up, aim.yaw, aim.roll][i], 2))));
  };
  const typed = () => {
    if (angles.some((it) => it.value === "")) return; // half typed
    const [above, yaw, roll] = angles.map((it) => Number(it.value));
    const v = now();
    const looks = posed({ ...v, up }, { p: pointsOf(v)[0], q: quatOf({ rotation: [roll, -above, yaw] }) }, 3);
    ({ up } = looks);
    looks.look_at.forEach((it, i) => (target[i].value = String(it)));
  };
  for (const input of angles) input.addEventListener("input", typed);
  show();
  const row = rowOf(angles, ["Up (°)", "Yaw (°)", "Roll (°)"]);
  const el = wide(labelled("Direction [up, yaw, roll] (°)", angles[0].id, row));
  return { el, read: () => up, beside: show };
}

export function viewFields(v: WorldView, id: string, around: Around): Field<WorldView> {
  const kind = VIEW_KINDS.find((it) => it in v)!;
  const { el, read } = tableFields(VIEW[kind], { ...v }, id, around);
  const inputs = (key: string) => [0, 1, 2].map((i) => el.querySelector<HTMLInputElement>(`#${id}-${key}-${i}`)!);
  const [eye, target] = [inputs("follow" in v ? "offset" : "position"), inputs("look_at")];
  const said = (all: HTMLInputElement[]) => all.map((it) => Number(it.value || it.placeholder)) as Vec3;
  const aim = aimField(id, () => withPoints(v, said(eye), said(target)), target);
  for (const input of [...eye, ...target]) input.addEventListener("input", () => aim.beside?.({}));
  target[0].closest(".field")!.after(aim.el);
  return {
    el,
    read: () => {
      const { up: _up, ...rest } = read() as unknown as WorldView;
      const up = aim.read();
      return { ...rest, ...(up ? { up } : {}) };
    },
  };
}
