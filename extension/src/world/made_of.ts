// What the objects of a world are. An asset that is made of parts (asset.yaml: object) stands for what that says, as if
// it were written there, with what is written beside `asset:` laid over it, and `parts:` over its parts; one that is a
// model stands for itself. And the way back: what has to be written there to get something else. Nothing here knows what
// a thing is. No vscode, no Node.

import { objectAt } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { laid, relaid, same } from "../shared/laid";
import type { AssetInfo, LayoutEntry, LayoutItem, Patch, World, WorldObject, WrittenObject } from "../shared/types";
import { checkObject } from "./object_schema";
import { forYaml } from "./written";

type Assets = Map<string, AssetInfo>;
type Written = Record<string, unknown>;
/** Is told what is wrong, in words that go after the name of the thing: ": it is ...", ".joint.type must be ...". */
type Report = (problem: string) => void;

/** What is said of a thing, or of the part at a path in it. */
interface Layer {
  path: string[];
  patch: Patch;
  /** There is something at the path. */
  found?: () => void;
}

/** Where a thing is written; `path`: it is that part of the asset that is named there. `names`: where it is in all of
 * the thing. */
interface At {
  where: string;
  path?: string[];
  names: string[];
}

interface Making {
  assets: Assets;
  report: Report;
  /** The assets that it is a part of, one in the other. */
  within: string[];
  /** Is told which asset what is there is, be that a model or made of parts itself. */
  refs: Refs;
  /** Is told each asset that is found within itself: what it comes to would never end. */
  loops: string[];
}
/** Assets by where they are in a thing: "door/leaf"; it itself is "". */
type Refs = Map<string, string>;

const TURNS = ["yaw", "rotation"]; // two ways to say one thing
const PLACE = ["position", ...TURNS, "on", "parent", "locked"]; // of an entry of a world: where all of it is
const PLACED = [...PLACE, "autoZ"]; // the same, as it is read

const only = (o: Written, keys: string[]): Written =>
  Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k)));
const without = (o: Written, keys: string[]): Written =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const isTurned = (o: Written): boolean => TURNS.some((key) => (o[key] ?? undefined) !== undefined);
const over = (o: Written, patch: Written): Written => laid(isTurned(patch) ? without(o, TURNS) : o, patch) as Written;

const placeName = ({ where, path = [] }: At): string => (path.length ? `${where}.parts.${path.join("/")}` : where);
function inside({ where, path, names }: At, name: string): At {
  const at = { names: [...names, name] };
  return path ? { ...at, where, path: [...path, name] } : { ...at, where: `${where}.group.${name}` };
}

/** A thing as it is written, with all that is said of it and of its parts laid over it, one after the other; undefined:
 * it is taken away. Where that is wrong it is what is said last, as the rest has been read without it: of that only where
 * it puts the thing counts then. */
function made(o: Written, layers: Layer[], at: At, how: Making): WorldObject | undefined {
  const attempt = (of: Written, some: Layer[], report: Report): WorldObject | undefined => {
    const refs: Refs = new Map();
    const it = unlessWrong(of, some, at, { ...how, report, refs });
    for (const [path, ref] of refs) how.refs.set(path, ref);
    return it;
  };
  try {
    return attempt(o, layers, how.report);
  } catch (e) {
    if (!(e instanceof WorldError)) throw e;
    how.report(e.message);
  }
  const last = layers.filter(({ path, patch }) => !path.length && patch).pop();
  const less = layers.map((layer) => (layer === last ? { ...layer, patch: only(layer.patch ?? {}, PLACE) } : layer));
  try {
    return attempt(last ? o : only(o, ["asset", "parts", ...PLACE]), less, () => undefined);
  } catch {
    return { group: {}, position: [0, 0, 0] }; // an asset's own, which is said to be wrong
  }
}

function unlessWrong(o: Written, layers: Layer[], at: At, how: Making): WorldObject | undefined {
  const its = layers.filter(({ path }) => !path.length);
  for (const { found } of its) found?.();
  const patches = its.flatMap(({ patch }): Written[] => (patch ? [patch] : []));
  if (patches.length < its.length) return undefined;
  const deeper = layers.filter(({ path }) => path.length);
  const { asset, parts, ...rest } = o as WrittenObject;
  const ref = patches.reduce<unknown>((last, patch) => ("asset" in patch ? patch.asset : last), asset);
  if (typeof ref !== "string") return whole([o, ...patches], deeper, at, how);

  const { assets, report, within, refs } = how;
  const [name, own] = [placeName(at), at.names.join("/")];
  if (!refs.has(own)) refs.set(own, ref); // of an asset that is another one it is the first
  if (within.includes(ref)) {
    how.loops.push(ref);
    report(`${name}: ${ref} is made of itself (${[...within, ref].join(" → ")})`);
    return undefined;
  }
  const beside = [rest, ...patches.map((patch) => without(patch, ["asset"]))];
  const flaw = within.length ? assets.get(ref)?.flaw : flawOf(ref, assets);
  if (flaw) {
    report(`${name}: ${ref} cannot be used: ${flaw}`);
    return whole([{ asset: ref }, ...beside.map((patch) => only(patch, PLACE))], [], at, how);
  }
  const said = Object.entries((ref === asset && parts) || {}); // what was said of another's parts is not for this one's
  const lost = new Set(said.map(([path]) => path));
  const mine = said.map(([path, patch]): Layer => ({ path: path.split("/"), patch, found: () => lost.delete(path) }));
  const object = assets.get(ref)?.object;
  const out = object
    ? unlessWrong(
        object,
        [...mine, ...beside.map((patch): Layer => ({ path: [], patch })), ...deeper],
        { ...at, path: at.path ?? [] },
        { ...how, within: [...within, ref] },
      )
    : whole([{ asset: ref }, ...beside], [...mine, ...deeper], at, how);
  const there = out ? [...eachPart(out).keys()].slice(1) : [];
  for (const path of lost) {
    const has = there.length ? `no such part; there are ${some(there)}` : "no parts: it is one model";
    report(`${name}.parts.${path}: ${ref} has ${has}`);
  }
  return out;
}

const some = (names: string[], most = 20): string =>
  [...names.slice(0, most), ...(names.length > most ? [`${names.length - most} more`] : [])].join(", ");

/** One thing with all that is said of it laid over it, and then what is in it, with what is said of that. */
function whole(said: Written[], deeper: Layer[], at: At, how: Making): WorldObject {
  const o = said.map((one) => without(one, ["group"])).reduce(over, {});
  const [group] = said.flatMap(({ group }) => (group === undefined ? [] : [group])).slice(-1);
  const out = checkObject(group ? { ...o, group: {} } : o, placeName(at), { top: true, whole: true });
  if (!group) return out;
  const parts = Object.entries(group as Record<string, Written>).flatMap(([name, part]) => {
    const layers = deeper.flatMap(({ path: [first, ...path], ...layer }) =>
      first === name ? [{ ...layer, path }] : [],
    );
    const it = made(part, layers, inside(at, name), how);
    return it ? [[name, it] as const] : [];
  });
  return { ...out, group: Object.fromEntries(parts) };
}

const flaws = new WeakMap<Assets, Map<string, string | undefined>>();

/** What is wrong with an asset by itself, whatever a world says of it: its asset.yaml is to be put right. */
function flawOf(ref: string, assets: Assets): string | undefined {
  let known = flaws.get(assets);
  if (!known) flaws.set(assets, (known = new Map()));
  if (known.has(ref)) return known.get(ref);
  const { object, flaw } = assets.get(ref) ?? {};
  const found = flaw ? [flaw] : [];
  const how: Making = { assets, report: (it) => void found.push(it), within: [ref], refs: new Map(), loops: [] };
  if (object) made(object, [], { where: "object", names: [] }, how);
  known.set(ref, found[0]);
  return found[0];
}

const hasAsset = (o: WorldObject): boolean => o.asset !== undefined || Object.values(o.group ?? {}).some(hasAsset);

interface Made {
  object: WorldObject;
  problems: string[];
  refs: Refs;
  /** The assets in it that are made of themselves. */
  loops: string[];
}
const done = new WeakMap<Assets, Map<string, Made>>();
const MOST = 500; // of them are kept: while one is dragged larger there is a new one at every move

/** What an object comes to, wherever it is: one that is only moved stays the same. */
function comesTo(o: WorldObject, assets: Assets): Made {
  let known = done.get(assets);
  if (!known || known.size > MOST) done.set(assets, (known = new Map()));
  const own = without({ ...o }, PLACED);
  const key = JSON.stringify(own);
  let it = known.get(key);
  if (!it) {
    const [problems, refs, loops]: [string[], Refs, string[]] = [[], new Map(), []];
    const how: Making = { assets, report: (problem) => void problems.push(problem), within: [], refs, loops };
    const written = forYaml({ ...own, position: [0, 0, 0] }) as Written;
    const object = made(written, [], { where: "", names: [] }, how) ?? { group: {}, position: [0, 0, 0] };
    known.set(key, (it = { object, problems, refs, loops }));
  }
  return it;
}

/** Whether an asset in an object is made of one that it is in, so that the object never ends: one that cannot be. */
export const isMadeOfItself = (o: WorldObject, assets: Assets): boolean =>
  hasAsset(o) && comesTo(o, assets).loops.length > 0;

/** An object of a world as what it is, whatever its assets are made of: only models are left of these. What is wrong is
 * reported, and left out. */
export function writtenOut(o: WorldObject, assets: Assets, report?: Report): WorldObject {
  if (!hasAsset(o)) return o;
  const { object, problems } = comesTo(o, assets);
  if (report) problems.forEach(report);
  return { ...object, ...only({ ...o }, PLACED) };
}

/** Where a path ("cab/door/leaf") is in the thing whose name it begins with: "door/leaf"; of that itself it is "". */
const below = (path: string): string => path.split("/").slice(1).join("/");

/** Which asset an object is, or what is at a path of it, be that a model or made of parts itself. */
export const assetAt = (o: WorldObject, path: string, assets: Assets): string | undefined =>
  hasAsset(o) ? comesTo(o, assets).refs.get(below(path)) : undefined;

/** What stands at the spots of a layout entry, as an object. */
export const itemOf = ({ asset, object }: LayoutItem): WorldObject => object ?? { asset, position: [0, 0, 0] };

/** The same of any entry, and where in it that is said; undefined: it has no spots. */
export function atSpots(e: LayoutEntry): { where: string; item: LayoutItem } | undefined {
  if ("road" in e) return { where: "road.tile", item: { asset: e.road.tile } };
  if ("room" in e) return undefined;
  const [kind, item] = "along" in e ? ["along", e.along] : ["grid", e.grid];
  return { where: item.object ? `${kind}.object` : kind, item };
}

/** What a layout entry says of its spots, with what stands there written out. */
export const repeating = <T extends LayoutItem>(s: T, assets: Assets): T => ({
  ...s,
  object: writtenOut(itemOf(s), assets),
});

/** What a world says of its assets that is wrong, and which assets of it are: nothing of a world can be built with
 * that. */
export function assetProblems(w: Pick<World, "file" | "objects" | "layout">, assets: Assets) {
  const out: { name: string; message: string }[] = [];
  const look = (o: WorldObject, name: string, where: string) =>
    writtenOut(o, assets, (problem) => out.push({ name, message: `${w.file}: ${where}${problem}` }));
  for (const [name, o] of Object.entries(w.objects)) look(o, name, `objects.${name}`);
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    const { item, where } = atSpots(e) ?? {};
    if (item) look(itemOf(item), name, `layout.${name}.${where}`);
  }
  return out;
}

/** What of a world is an asset that is made of parts, and which, by its path in that world as it is expanded: where the
 * parts of one are is its own affair. Of one in another only the outer one. */
export function wholesOf(w: Pick<World, "objects" | "layout">, expanded: Pick<World, "objects">, assets: Assets) {
  const out = new Map<string, string>();
  const look = (o: WorldObject, name: string): void => {
    const refs = hasAsset(o) ? comesTo(o, assets).refs : new Map<string, string>();
    const made = [...refs].filter(([, ref]) => assets.get(ref)?.object).map(([path]) => path);
    for (const path of made) {
      if (made.some((other) => other !== path && (!other || path.startsWith(`${other}/`)))) continue;
      out.set(path ? `${name}/${path}` : name, refs.get(path) ?? "");
    }
  };
  for (const [name, o] of Object.entries(w.objects)) look(o, name);
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    const { item } = atSpots(e) ?? {};
    if (!item) continue;
    for (const spot of Object.keys(expanded.objects[name]?.group ?? {})) look(itemOf(item), `${name}/${spot}`);
  }
  return out;
}

/** A thing and all that is in it, each by itself as it is written, by its path: of the thing itself that is "". */
function eachPart(o: WorldObject, path = "", out = new Map<string, Written>()): Map<string, Written> {
  const { group = {}, ...own } = o;
  out.set(path, forYaml(own));
  for (const [name, part] of Object.entries(group)) eachPart(part, path ? `${path}/${name}` : name, out);
  return out;
}

/** What is to be said of a thing in the place of `said`, which made `was` of `under`, to make `is` of that. */
function saidFor(said: Patch | undefined, under?: Written, was?: Written, is?: Written): Patch | undefined {
  if (!under || !was || !is) return relaid(said, under, was, is) as Patch | undefined;
  const all = [said ?? {}, under, was, is];
  const [patch, a, b, c] = all.map((o) => without(o, TURNS));
  const [turned, d, e, f] = all.map((o) => only(o, TURNS));
  const turn = same(e, f) ? turned : same(d, f) ? {} : isTurned(f) ? f : relaid({}, d, d, f);
  const out = { ...(relaid(patch, a, b, c) as Written | undefined), ...(turn as Written) };
  return Object.keys(out).length ? out : undefined;
}

/** An object with nothing said of it but which assets it and its parts are. */
function plain({ asset, parts = {} }: WorldObject, assets: Assets): WorldObject {
  const others = Object.entries(parts).flatMap(([path, it]) => (it?.asset ? [[path, { asset: it.asset }]] : []));
  return writtenOut({ asset, position: [0, 0, 0], parts: Object.fromEntries(others) }, assets);
}

/** The object of a group that a path of it goes through first, if that is written there. */
const partOn = (o: WorldObject, path: string): [string, WorldObject] | undefined => {
  const [, name = ""] = path.split("/");
  const part = o.group?.[name];
  return part && [name, part];
};

/** What the assets of an object say of it, or of what is at a path of it, whatever is said of that where the object is
 * written; undefined: all of it is written there. */
export function byAssets(o: WorldObject, path: string, assets: Assets): Partial<WorldObject> | undefined {
  const [, part] = partOn(o, path) ?? [];
  if (part) return byAssets(part, below(path), assets);
  const is = o.asset ? objectAt({ [path.split("/")[0]]: plain(o, assets) }, path) : undefined;
  return is && !below(path) ? without({ ...is }, PLACED) : is; // where all of it is, only the world says
}

/** What is to be written in the place of `o` for what it is to become: beside an asset only what is different from what
 * that says; where that cannot be said there, or of its parts, all of the thing is written out. */
export function entryFor(o: WorldObject, is: WorldObject, assets: Assets): WorldObject {
  const was = writtenOut(o, assets);
  if (same(was, is)) return o;
  if (o.group && is.group) {
    const parts = Object.entries(is.group).map(([name, part]) => {
      const written = o.group?.[name];
      return [name, written ? entryFor(written, part, assets) : part];
    });
    return { ...is, group: Object.fromEntries(parts) };
  }
  const { asset, parts = {}, ...beside } = o;
  if (!asset) return is;
  const all = [plain(o, assets), was, is].map((it) => eachPart(it));
  const own = saidFor(without(beside, PLACED), ...all.map((it) => without(it.get("") ?? {}, PLACE)));

  const next: Record<string, Patch> = {};
  const isAway = (path: string) => Object.keys(next).some((it) => next[it] === null && path.startsWith(`${it}/`));
  for (const path of new Set([parts, ...all.map(Object.fromEntries)].flatMap<string>(Object.keys))) {
    const patch = path && !isAway(path) ? saidFor(parts[path], ...all.map((it) => it.get(path))) : undefined;
    if (patch !== undefined) next[path] = patch;
  }
  const entry = {
    asset,
    ...only({ ...is }, PLACED),
    ...own,
    ...(Object.keys(next).length ? { parts: next } : {}),
  } as WorldObject;
  return same(writtenOut(entry, assets), is) || !isRight(is) ? entry : is;
}

/** Whether an object, written out, is one that can be: else that is to be said of it as it is written. */
function isRight(o: WorldObject): boolean {
  try {
    return !!checkObject(forYaml(o), "", { top: true, whole: true });
  } catch (e) {
    if (e instanceof WorldError) return false;
    throw e;
  }
}

/** An object that is another asset, or in which what is at a path is. All that is said of the one before stays that can
 * be said of this one too, else only where it is; what is said of the parts of that is gone. */
export function withAsset(o: WorldObject, path: string, ref: string, assets: Assets): WorldObject {
  const [name, part] = partOn(o, path) ?? [];
  if (name && part) return { ...o, group: { ...o.group, [name]: withAsset(part, below(path), ref, assets) } };
  const at = below(path);
  const { parts = {}, ...own } = o;
  const others = Object.entries(parts).filter(([it]) => at && it !== at && !it.startsWith(`${at}/`));
  const less: WorldObject = { ...own, ...(others.length ? { parts: Object.fromEntries(others) } : {}) };
  const saying = (keep: (said: Written) => Written): WorldObject => {
    if (!at) return { ...keep(less as unknown as Written), asset: ref } as unknown as WorldObject;
    const { asset: _asset, ...said } = parts[at] ?? {};
    const patch = { ...(assetAt(less, path, assets) === ref ? {} : { asset: ref }), ...keep(said) };
    return Object.keys(patch).length ? { ...less, parts: { ...less.parts, [at]: patch } } : less;
  };
  const wrong = (it: WorldObject): number => comesTo(it, assets).problems.length;
  const all = saying((said) => said);
  return wrong(all) > wrong(o) ? saying((said) => only(said, PLACED)) : all;
}
