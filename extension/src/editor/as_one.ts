// Things of a world as one object, as an asset is made of one (src/assets/save_asset.ts): a thing with all that stands in
// its frame, or several. They are where they were, and move and touch one another as they did, which is for the groups
// they are in to say (world/fw_world/core/bodies.py): what is held by another is in one group with that, and what is not
// is beside all that hangs together with what it stands on. Nothing here knows what a thing is. No vscode, no Node.

import { forAllIn, objectAt } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { HERE, minus, type Pose, relative, roundVec, samePose, turnOf, upright } from "../shared/pose";
import type { AssetInfo, Vec3, WorldObject } from "../shared/types";
import { isSolid, type ThingRef } from "../shared/webview_protocol";
import { reachOf } from "../world/layout_expand";
import { assetProblems, writtenOut } from "../world/made_of";
import { Frames, rise } from "../world/tree";
import { nextUniqueName, type SceneTree } from "./scene_tree";

type Assets = Map<string, AssetInfo>;
type Group = Record<string, WorldObject>;
type Named = [string, WorldObject];

export interface One {
  /** Its origin is on what it stands on: under that of the one thing it was, or, of several or of one that is all beside
   * its origin, under the middle. One that is no group has its own. Where it was in the world it does not say. */
  object: WorldObject;
  /** What went with it and can be no part of an object: robots and views. */
  left: ThingRef[];
}

const ORIGIN: Vec3 = [0, 0, 0];
const mul = (a: Vec3, b: Vec3 = [1, 1, 1]): Vec3 => roundVec([a[0] * b[0], a[1] * b[1], a[2] * b[2]], 6);
const over = (a: Vec3, b: Vec3 = [1, 1, 1]): Vec3 => [a[0] / b[0], a[1] / b[1], a[2] / b[2]];

/** A group with more in it, each by a name that no other has. */
function withMore(group: Group, more: Named[]): Group {
  const all = { ...group };
  for (const [name, o] of more) all[nextUniqueName(name, all)] = o;
  return all;
}

/** An object without where it is, and in the frame of what. */
function itself(o: WorldObject): Omit<WorldObject, "position"> {
  const { position: _p, yaw: _y, rotation: _r, autoZ: _z, on: _on, parent: _parent, locked: _locked, ...own } = o;
  return own;
}

/** An object that is there. */
function placed(o: WorldObject, at: Pose): WorldObject {
  const turn = turnOf(at.q, 4);
  return { ...itself(o), position: roundVec(at.p, 4), ...("yaw" in turn && !turn.yaw ? {} : turn) };
}

/** A part of a group with its height said, where that is worked out. */
function exact({ autoZ, ...part }: WorldObject, assets: Assets): WorldObject {
  const [x, y] = part.position;
  return autoZ ? { ...part, position: [x, y, rise(part, assets)] } : part;
}

const eachPart = (o: WorldObject, change: (part: WorldObject, name: string) => WorldObject): WorldObject => ({
  ...o,
  group: Object.fromEntries(Object.entries(o.group ?? {}).map(([name, part]) => [name, change(part, name)])),
});

/** A group that says nothing for all that is in it: each part says that itself, and others can be in it that do not. */
function opened({ scale, color, collision, ...o }: WorldObject, assets: Assets): WorldObject {
  const { joint } = o;
  const at = joint?.at && scale ? { joint: { ...joint, at: mul(joint.at, scale) } } : {};
  return eachPart({ ...o, ...at }, (it) => {
    const part = { ...forAllIn({ ...o, color, collision }), ...it };
    if (!scale) return part;
    const { position, ...rest } = exact(part, assets);
    return { ...rest, position: mul(position, scale), scale: mul(scale, part.scale) };
  });
}

/** A group with its origin elsewhere in its own frame, and all that is in it where it was. */
function from(origin: Vec3, o: WorldObject, assets: Assets): WorldObject {
  if (!origin.some(Boolean)) return o;
  const less = (p: Vec3): Vec3 => roundVec(minus(p, over(origin, o.scale)), 4);
  const { joint } = o;
  const at = joint && (joint.at ?? (joint.type === "hinge" ? ORIGIN : undefined));
  return eachPart({ ...o, ...(joint && at ? { joint: { ...joint, at: less(at) } } : {}) }, (part) => {
    const it = origin[2] ? exact(part, assets) : part;
    return { ...it, position: less(it.position) };
  });
}

/** Things that are taken of a world, and which of them are in one group. */
class Taken {
  /** By a thing, or a part of one: what it holds, and what is beside it. */
  private readonly held = new Map<string, string[]>();
  private readonly beside = new Map<string, string[]>();

  /** `frames`: of these things alone in the world; `written`: those that are objects, as world.yaml has them. */
  constructor(
    private readonly frames: Frames,
    private readonly written: Group,
    private readonly assets: Assets,
  ) {
    for (const [name, { parent }] of Object.entries(frames.things)) {
      if (!parent) continue;
      const on = frames.solid(parent);
      const [map, at] = frames.isHeld(name)
        ? [this.held, this.holder(on)]
        : [this.beside, frames.mechanism(on).replace(/\/$/, "")];
      map.set(at, [...(map.get(at) ?? []), name]);
    }
  }

  /** What is to be in one group with what is on a path: that, or the group in which it is one piece with what is weighed
   * together, as that is without what it holds. */
  private holder(path: string): string {
    const { frames } = this;
    const names = path.split("/");
    let moves = frames.isHeld(names[0]);
    let weighed: string | undefined;
    names.forEach((_, i) => {
      const at = names.slice(0, i + 1).join("/");
      const o = objectAt(frames.things, at);
      if (o && (o.joint ?? (!moves && frames.isFree(o)))) [moves, weighed] = [true, undefined];
      if (o?.group && o.mass !== undefined) weighed ??= at;
    });
    return (moves && weighed) || path;
  }

  /** Things as they are in a frame that is given in the world. */
  inFrame(frame: Pose, names: string[]): Named[] {
    return names.map((name) => [name, placed(this.thing(name), relative(frame, this.frames.placed(name)))]);
  }

  /** A thing with all that belongs with it. */
  private thing(name: string): WorldObject {
    const written = this.written[name] as WorldObject | undefined;
    const { gaps: _gaps, ...o } = written ? writtenOut(written, this.assets) : this.frames.things[name];
    return this.whole(name, placed(o, HERE));
  }

  /** What there is at a path, with what it holds in one group with it, and with the others beside that. */
  private whole(path: string, o: WorldObject): WorldObject {
    const { frames, held, beside } = this;
    if (![...held.keys(), ...beside.keys()].some((at) => at === path || at.startsWith(`${path}/`))) return o;
    const name = path.slice(path.lastIndexOf("/") + 1);
    let own = o.group ? eachPart(opened(o, this.assets), (part, its) => this.whole(`${path}/${its}`, part)) : o;
    const on = this.inFrame(frames.of(path, path), held.get(path) ?? []);
    if (on.length) {
      const { group, mass } = own;
      own = group && mass === undefined ? { ...own, group: withMore(group, on) } : this.inGroup(name, own, on, true);
    }
    const home = path === name ? frames.placed(path) : frames.of(path, path); // with a joint of its own at 0
    const others = this.inFrame(home, beside.get(path) ?? []);
    if (!others.length) return own;
    const { group, joint } = own;
    const stands = group && !joint && !frames.isFree(own) && !Object.values(group).some((part) => part.joint);
    return stands ? { ...own, group: withMore(group, others) } : this.inGroup(name, own, others, false);
  }

  /** A thing in a group that is where it was, with others; `moves`: it is all of that that is free or on its joint. */
  inGroup(name: string, o: WorldObject, others: Named[], moves: boolean): WorldObject {
    const { position, yaw, rotation, joint, static: fixed, ...rest } = exact(o, this.assets);
    const own = joint ? { joint } : fixed === undefined ? {} : { static: fixed };
    const all = joint
      ? { joint: { ...joint, ...(joint.at ? { at: mul(joint.at, o.scale) } : {}) } }
      : this.frames.isFree(o)
        ? { static: false }
        : {};
    const inside = { ...rest, ...(moves ? (fixed ? own : {}) : own), position: ORIGIN };
    return {
      position,
      ...(yaw === undefined ? {} : { yaw }),
      ...(rotation ? { rotation } : {}),
      ...(moves ? all : {}),
      group: withMore({ [name]: inside }, others),
    };
  }
}

export function asOne(tree: SceneTree, refs: ThingRef[], assets: Assets): One {
  const outermost = tree.outermost(refs);
  const all = outermost.flatMap((ref) => tree.withChildren(ref));
  const names = all.filter(isSolid).map(({ name }) => name);
  const tops = outermost.filter(isSolid).map(({ name }) => name);
  if (!tops.length) throw new WorldError("an asset is made of objects or layout entries: none of these is one");
  const its = <T>(section: Record<string, T>) =>
    Object.fromEntries(Object.entries(section).filter(([name]) => names.includes(name)));
  const { objects, layout } = tree.scene;
  const [wrong] = assetProblems({ file: "world.yaml", objects: its(objects), layout: its(layout) }, assets);
  if (wrong) throw new WorldError(wrong.message);

  // what they are in the frame of is not taken with them: they stand there by themselves
  const world = tree.frames();
  const things = names.map((name): Named => {
    const o = world.things[name];
    return [name, tops.includes(name) ? placed(o, world.placed(name)) : o];
  });
  const frames = new Frames(Object.fromEntries(things), assets, (name) => name);
  const taken = new Taken(frames, its(objects), assets);

  // one has its own axes, upright; several have those of the world, and none hangs on another
  const isOne = tops.length === 1;
  const frame = isOne ? upright(frames.placed(tops[0])) : HERE;
  const some = taken.inFrame(frame, tops);
  const apart = ([name, o]: Named): Named => [name, !isOne && o.joint ? taken.inGroup(name, o, [], false) : o];
  const isUpright = isOne && samePose(relative(frame, frames.placed(tops[0])), HERE);
  const object: WorldObject = isUpright ? some[0][1] : { position: ORIGIN, group: withMore({}, some.map(apart)) };
  const left = all.filter((ref) => !isSolid(ref));
  if (!object.group) return { object, left };

  // it stands on what the lowest of them stands on
  const levels = names.map((name) => {
    const at = relative(frame, frames.placed(name));
    return at.p[2] - rise(placed(frames.things[name], at), assets);
  });
  const { xs, ys } = reachOf(object, assets) ?? { xs: [0, 0], ys: [0, 0] };
  const isIn = isOne && [xs, ys].every(([low, high]) => low <= 0 && high >= 0);
  const [x, y] = isIn ? ORIGIN : [xs, ys].map(([low, high]) => (low + high) / 2);
  return { object: from(roundVec([x, y, Math.min(...levels)], 4), object, assets), left };
}
