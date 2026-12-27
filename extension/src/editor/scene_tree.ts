// What the World Editor does to things that are in one another's frames: each edit says where something is in the world,
// and world.yaml gets that in the frame of its parent. One way for objects, robots, layout entries and views alike.
// No vscode, no Node: the page shows with it what the mouse holds, before world.yaml has it.

import { extentOf } from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { roundNum } from "../shared/format";
import {
  add,
  compose,
  headingOf,
  HERE,
  type Pose,
  poseOf,
  quatOf,
  relative,
  roundVec,
  samePose,
  sameTurn,
  turnOf,
  upright,
  yawIn,
} from "../shared/pose";
import {
  type AssetInfo,
  type FollowView,
  type LayoutEntry,
  type Placed,
  type Vec3,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { goingWith, type Holder, holderOf, pointsOf, posed, poseOfView, withPoints } from "../shared/views";
import {
  type ArrangeOp,
  type Edit,
  type EditorSceneState,
  isSolid,
  type Placement,
  same,
  type Staying,
  type ThingKind,
  type ThingRef,
  type Written,
} from "../shared/webview_protocol";
import { expandLayoutEntry, framesOf, thingsOf } from "../world/layout_expand";
import { assetProblems } from "../world/made_of";
import { checkTree, type Frames } from "../world/tree";

type Entry = Placed &
  Partial<Pick<WorldObject, "position" | "yaw" | "rotation" | "autoZ" | "on">> &
  Partial<Pick<FollowView, "follow">>;

/** What an entry says that it is given by: the `key` of world.yaml, the `path` there, and what `thing` that is, or is a
 * part of. In the frame of a parent, or of a robot that a view follows, it goes with that; `on` something only its
 * height is that one's. */
interface Given {
  key: "parent" | "follow" | "on";
  path: string;
  thing: ThingRef;
}

const FILE = "world.yaml"; // as a message calls it
const ON_ITS_SIDE = 0.05; // how much of the vertical goes along the z of a frame, at most, that is
/** Where world.yaml has each kind of thing. */
export const SECTIONS = { object: "objects", layout: "layout", robot: "robots", view: "views" } as const;
const KINDS = Object.keys(SECTIONS) as ThingKind[];
const topOf = (path: string): string => path.split("/")[0];

/** What a part of a thing is called once that was changed: if parts have come or gone (the doors along a wall are
 * numbered), what is exactly where it was in the thing; undefined: it is gone. */
function nowCalled(path: string, was: Record<string, Pose>, is: Record<string, Pose>): string | undefined {
  if (Object.keys(was).length === Object.keys(is).length && Object.keys(is).every((name) => name in was)) return path;
  const place = (frames: Record<string, Pose>, name: string) => relative(frames[topOf(path)], frames[name]);
  const at = (frames: Record<string, Pose>, there: Pose) =>
    Object.keys(frames).filter((name) => samePose(place(frames, name), there));
  const here = at(is, place(was, path));
  if (here.length) return here.includes(path) ? path : here[0];
  // it is somewhere else; where another one was it is that one, and this one is gone
  return path in is && !at(was, place(is, path)).length ? path : undefined;
}

/** The name of a part that is called otherwise, or is in something that is. */
const renamed = (path: string, top: string): string => [top, ...path.split("/").slice(1)].join("/");

/** Of a part that is gone the innermost of what it was in that is left; one that is called as it was is another. */
const nearest = (path: string, parts: Record<string, Pose>): string | undefined =>
  path
    .split("/")
    .map((_, i, all) => all.slice(0, all.length - 1 - i).join("/"))
    .find((name) => name in parts);

/** Generates a valid unique object name like `box_1`, `chair_2`, etc. */
export function nextUniqueName(base: string, existing: Record<string, unknown>): string {
  const clean =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^[^a-z]+/, "")
      .replace(/_+$/g, "") || "obj";
  if (!(clean in existing)) return clean;
  for (let i = 1; ; i++) {
    const candidate = `${clean}_${i}`;
    if (!(candidate in existing)) return candidate;
  }
}

export class SceneTree {
  constructor(
    readonly scene: EditorSceneState,
    private readonly assets: Map<string, AssetInfo>,
  ) {}

  /** The scene as it is now, worked out; `lenient`: without what of the layout does not work out, told to `leftOut`. */
  frames(lenient = false, leftOut?: Map<string, string>): Frames {
    return framesOf({ ...this.scene, file: FILE }, this.assets, lenient, leftOut);
  }

  private sectionOf(kind: ThingKind): Record<string, Entry> {
    return this.scene[SECTIONS[kind]];
  }

  entry(ref: ThingRef): Entry | undefined {
    return this.sectionOf(ref.kind)[ref.name];
  }

  set(ref: ThingRef, entry: Written): void {
    this.sectionOf(ref.kind)[ref.name] = entry;
  }

  /** A name for one more of a kind; of all that can be a parent none has that of another. */
  nameFor(kind: ThingKind, base: string): string {
    const { objects, layout } = this.scene;
    return nextUniqueName(base, isSolid({ kind, name: "" }) ? { ...objects, ...layout } : this.sectionOf(kind));
  }

  all(): ThingRef[] {
    return KINDS.flatMap((kind) => Object.keys(this.sectionOf(kind)).map((name) => ({ kind, name })));
  }

  private given(ref: ThingRef): Given | undefined {
    const o = this.entry(ref);
    const key = (["parent", "follow", "on"] as const).find((it) => o?.[it]);
    const path = key && o?.[key];
    if (!path) return undefined;
    const name = topOf(path);
    return {
      key,
      path,
      thing: { kind: key === "follow" ? "robot" : name in this.scene.layout ? "layout" : "object", name },
    };
  }

  /** What it is in the frame of, if of something. */
  private holder(ref: ThingRef): ThingRef | undefined {
    const given = this.given(ref);
    return given && given.key !== "on" ? given.thing : undefined;
  }

  /** What stands in the frame of a thing, or of a part of it. */
  children(ref: ThingRef): ThingRef[] {
    return this.all().filter((it) => {
      const up = this.holder(it);
      return up && same(up, ref);
    });
  }

  /** It and all that stands in its frame, however deep. */
  withChildren(ref: ThingRef): ThingRef[] {
    return [ref, ...this.children(ref).flatMap((child) => this.withChildren(child))];
  }

  /** From the outermost it is in to its own parent. */
  private ancestors(ref: ThingRef): ThingRef[] {
    const up = this.holder(ref);
    return up ? [...this.ancestors(up), up] : [];
  }

  /** Of some things those that are in no other of them, however deep, and no name twice. */
  outermost(refs: ThingRef[]): ThingRef[] {
    const there = refs.filter((ref, i) => this.entry(ref) && refs.findIndex((r) => same(r, ref)) === i);
    return there.filter((ref) => !this.ancestors(ref).some((up) => there.some((r) => same(r, up))));
  }

  /** The frame that a thing is given in, in the world as that starts; undefined: a view follows a robot that is not
   * there. Where a link of a robot is on that nobody knows here: its base stands for it. */
  frameOf(ref: ThingRef, frames = this.frames(true)): Pose | undefined {
    const o = this.entry(ref) ?? {};
    if (ref.kind !== "view" || !o.follow) return frames.parentOf(o, ref.name);
    const robot = this.pose({ kind: "robot", name: o.follow }, frames);
    return robot && (o as FollowView).mode === "world" ? { ...robot, q: HERE.q } : robot;
  }

  /** Where it is in the world; of a view also what it looks at. */
  private where(ref: ThingRef, frames = this.frames(true)): Pose[] {
    const o = this.entry(ref);
    const frame = o && this.frameOf(ref, frames);
    if (!frame) return [];
    if (isSolid(ref)) return ref.name in frames.things ? [frames.placed(ref.name)] : [];
    if (ref.kind === "robot") return [upright(compose(frame, poseOf(o as WorldRobot)))];
    const [, target] = pointsOf(o as WorldView);
    return [poseOfView(o as WorldView), { p: target, q: HERE.q }].map((pose) => compose(frame, pose));
  }

  /** Where it is in the world; of a view turned as its picture is, x to what it looks at. */
  pose(ref: ThingRef, frames = this.frames(true)): Pose | undefined {
    return this.where(ref, frames)[0];
  }

  /** Puts it there in the world. A height that is worked out stays so: it goes above or below that point; `exactly`: only
   * if that comes to the same, else it is written. */
  private put(ref: ThingRef, world: Pose[], exactly = false): void {
    const o = this.entry(ref);
    const frame = o && this.frameOf(ref);
    if (!frame || !world.length) return;
    const [place, target] = world.map((pose) => relative(frame, pose));
    const decimals = holderOf(o) ? 4 : 3; // a parent's turn makes odd numbers of round ones: 0.1 mm keeps the place
    if (ref.kind === "view") {
      this.set(ref, posed(o as WorldView, place, decimals, target?.p));
      return;
    }
    // a room has a place of its own within its entry's
    const within = ref.kind === "layout" ? relative(roomPose(o as LayoutEntry), HERE) : HERE;
    const moveTo = (p: Vec3) => (o.position = roundVec(compose({ ...place, p }, within).p, decimals));
    moveTo(place.p);
    if (ref.kind === "robot") {
      const yaw = roundNum(yawIn(frame, headingOf(turnOf(world[0].q, 9))), decimals);
      if (Math.abs(((yaw - (o.yaw ?? 0) + 540) % 360) - 180) > 1e-6) o.yaw = yaw;
      return;
    }
    const { q } = compose(place, within);
    if (!sameTurn(q, quatOf(o))) {
      const turn = turnOf(q, decimals);
      delete o["yaw" in turn ? "rotation" : "yaw"];
      Object.assign(o, turn);
    }
    const height = () => {
      const f = this.frames(true);
      return ref.name in f.things ? f.position(ref.name)[2] : place.p[2];
    };
    if (exactly && (o.on !== undefined || o.autoZ)) {
      if (Math.abs(height() - place.p[2]) < 0.001) return;
      delete o.autoZ;
      delete o.on;
    }
    if (o.on !== undefined || !o.autoZ) return;
    const [x, y, z] = verticalIn(frame);
    if (Math.hypot(x, y) < 1e-9 || Math.abs(z) < ON_ITS_SIDE) return; // upright, or nothing is above or below there
    for (let i = 0, p = place.p; i < 3; i++) {
      const by = (height() - p[2]) / z;
      p = add(p, [x * by, y * by, z * by]);
      moveTo(p);
    }
  }

  /** Puts a fixed view elsewhere in the frame it is given in. */
  putView(name: string, eye: Vec3, target: Vec3): void {
    const v = this.scene.views[name];
    if (!v || "follow" in v) throw new WorldError(`${FILE} has no fixed view ${name} any more`);
    this.set({ kind: "view", name }, withPoints(v, roundVec(eye, 3), roundVec(target, 3)));
  }

  /** Changes the scene, and leaves all of `stays` where it is in the world, whatever becomes of its parents; of these
   * only what `change` returns, if it does. */
  private keeping(stays: ThingRef[], change: () => ThingRef[] | void): void {
    const broken = new Map<string, string>();
    const frames = this.frames(true, broken);
    const were = stays.map((ref) => ({ ref, world: this.where(ref, frames) }));
    this.allOrNothing(() => {
      const some = change() ?? stays;
      checkTree(this.scene, FILE);
      this.refuseNewlyBroken(broken);
      for (const { ref, world } of this.fromOutside(were.filter((it) => some.includes(it.ref)))) {
        if (this.where(ref).some((pose, i) => !samePose(pose, world[i]))) this.put(ref, world, true);
      }
    });
  }

  /** A layout that does not work out is left out of the frames, so that it keeps no other edit from being made; an edit
   * that is what makes one not work out, of those `before` (name -> why) did not have, is refused. */
  /** `edit`, or, should it be refused, the scene as it was before. */
  private allOrNothing<T>(edit: () => T): T {
    const was = structuredClone(this.scene);
    try {
      return edit();
    } catch (error) {
      Object.assign(this.scene, was);
      throw error;
    }
  }

  private refuseNewlyBroken(before: Map<string, string>): void {
    const now = new Map<string, string>();
    thingsOf({ ...this.scene, objects: {}, file: FILE }, this.assets, true, now);
    for (const [name, why] of now) if (!before.has(name)) throw new WorldError(why);
  }

  /** What is in the frame of another after that one: it is given by where that one is. */
  private fromOutside<T extends { ref: ThingRef }>(some: T[]): T[] {
    const depth = ({ ref }: T) => this.ancestors(ref).length;
    return [...some].sort((a, b) => depth(a) - depth(b));
  }

  /** Changes some things themselves; `stays`: what of all that stands in their frames is where it was then. What stood in
   * the frame of a part that is gone is in that of the nearest one left, where it was. */
  change(refs: ThingRef[], stays: Staying, change: () => void): void {
    const partsOf = () => {
      const frames = this.frames(true);
      return refs.map((ref) => this.framesIn(ref, frames));
    };
    const was = partsOf();
    const others = this.all().filter((ref) => !refs.some((r) => same(r, ref)));
    const given = others.flatMap((ref) => {
      const it = this.given(ref);
      const i = it ? refs.findIndex((r) => same(r, it.thing)) : -1;
      return it && i >= 0 ? [{ ref, i, ...it }] : [];
    });
    const putBack = given.map(({ ref }) => ref);
    this.keeping(putBack, () => {
      change();
      const is = partsOf();
      return given
        .filter(({ ref, i, path, key, thing }) => {
          const now = nowCalled(path, was[i], is[i]);
          const o = this.entry(ref);
          const left = key === "parent" ? nearest(path, is[i]) : undefined;
          if (now && o) o[key] = now;
          else this.setHolder(ref, left ? { parent: left } : undefined);
          return !now || (key !== "on" && (stays === "all" || (stays === "own" && now === thing.name)));
        })
        .map(({ ref }) => ref);
    });
  }

  /** The frames there are in a thing, by name, its own first. */
  private framesIn(ref: ThingRef, frames: Frames): Record<string, Pose> {
    if (isSolid(ref)) return frames.things[ref.name] ? frames.assembly(ref.name).frames : {};
    const pose = this.pose(ref, frames);
    return pose ? { [ref.name]: pose } : {};
  }

  /** Puts things elsewhere in the world; `alone`: without what stands in their frames. */
  move(places: Placement[], alone: boolean): void {
    const frames = this.frames(true);
    const lifted = places.filter((to) => this.isLifted(to, frames));
    this.change(places, alone ? "all" : "none", () => {
      const inTurn = this.fromOutside(places.map((ref) => ({ ref })));
      for (const { ref } of inTurn) this.put(ref, [poseOf(ref)], lifted.includes(ref));
    });
  }

  /** Whether another height is meant with a place. What is moved level stands on what is there, the next one of some steps;
   * and so does what is moved along the slope of something that leans. */
  private isLifted(to: Placement, frames: Frames): boolean {
    const [was] = this.where(to, frames);
    const frame = this.frameOf(to, frames);
    if (!was || !frame) return false;
    const by = (a: Pose, b: Pose) => Math.abs(a.p[2] - b.p[2]) > 1e-5;
    const level = !by(poseOf(to), was) && Math.abs(verticalIn(frame)[2]) > ON_ITS_SIDE;
    return !level && by(relative(frame, poseOf(to)), relative(frame, was));
  }

  /** What was held, let go. */
  make(edit: Edit): void {
    if (edit.type === "move") return this.move(edit.places, edit.alone);
    const { ref, entry, stays } = edit;
    const was = this.entry(ref);
    if (!was) return; // it is gone by now
    const before = this.wrongIn(ref, was as Written);
    const wrong = this.wrongIn(ref, entry).find((problem) => !before.includes(problem));
    if (wrong) throw new WorldError(wrong);
    if (ref.kind === "layout") expandLayoutEntry(entry as LayoutEntry, this.assets, `${FILE}: layout.${ref.name}`);
    this.change([ref], stays, () => this.set(ref, entry));
  }

  /** What an entry says of its assets that cannot be. */
  private wrongIn({ kind, name }: ThingRef, entry: Written): string[] {
    const only = { objects: {}, layout: {}, [SECTIONS[kind]]: { [name]: entry } };
    return assetProblems({ file: FILE, ...only }, this.assets).map(({ message }) => message);
  }

  /** From now on things go with another one, or with none: they stay where they are. */
  hang(refs: ThingRef[], to?: Holder): void {
    const says = JSON.stringify(to);
    const some = this.outermost(refs).filter((ref) => JSON.stringify(holderOf(this.entry(ref))) !== says);
    this.keeping(some, () => {
      for (const ref of some) this.setHolder(ref, to);
    });
  }

  private setHolder(ref: ThingRef, to?: Holder): void {
    const o = this.entry(ref);
    if (!o) return;
    if (ref.kind === "view") return this.set(ref, goingWith(o as WorldView, to));
    if (to && "follow" in to)
      throw new WorldError(`${ref.name} cannot go with the robot ${to.follow}: only a view can`);
    if (to) o.parent = to.parent;
    else delete o.parent;
    if (o.on !== undefined) {
      delete o.on;
      o.autoZ = true; // for as long as that puts it at the same height
    }
  }

  /** Takes things away. What stands in their frames, or on them, stays where it is, in the frame they were in. */
  remove(refs: ThingRef[]): void {
    const gone = refs.filter((ref) => this.entry(ref));
    const isGone = (ref: ThingRef) => gone.some((r) => same(r, ref));
    const left = this.all().filter((ref) => !isGone(ref));
    const hung = left.flatMap((ref) => {
      const up = this.ancestors(ref);
      let i = up.length;
      while (i > 0 && isGone(up[i - 1])) i--; // of those right above it that go the outermost: the frame that was in
      return i < up.length ? [{ ref, to: holderOf(this.entry(up[i])) }] : [];
    });
    const standing = left.filter((ref) => {
      const given = this.given(ref);
      return given?.key === "on" && isGone(given.thing);
    });
    this.keeping([...hung.map(({ ref }) => ref), ...standing], () => {
      for (const { ref, to } of hung) this.setHolder(ref, to);
      for (const ref of standing) this.setHolder(ref);
      for (const { kind, name } of gone) delete this.sectionOf(kind)[name];
    });
  }

  /** Copies things, with all that stands in their frames, half a metre further; the copies of `refs`. */
  duplicate(refs: ThingRef[]): ThingRef[] {
    const broken = new Map<string, string>();
    thingsOf({ ...this.scene, objects: {}, file: FILE }, this.assets, true, broken);
    return this.allOrNothing(() => this.copied(refs, broken));
  }

  private copied(refs: ThingRef[], broken: Map<string, string>): ThingRef[] {
    const groups = this.outermost(refs).map((top) =>
      this.withChildren(top).map((of) => {
        const copy: ThingRef = { kind: of.kind, name: this.nameFor(of.kind, of.name) };
        this.set(copy, structuredClone(this.entry(of)) as Written);
        return { of, copy };
      }),
    );
    const allCopies = groups.flat();
    for (const { copy } of allCopies) {
      const given = this.given(copy);
      const own = allCopies.find(({ of }) => given && same(of, given.thing));
      if (given && own) this.entry(copy)![given.key] = renamed(given.path, own.copy.name);
    }
    const further = (pose: Pose): Pose => ({ ...pose, p: add(pose.p, [0.5, 0.5, 0]) });
    const copies = groups.map(([{ copy }]) => {
      this.put(copy, this.where(copy).map(further));
      return copy;
    });
    this.refuseNewlyBroken(broken);
    return copies;
  }

  /** Lines things up on the middle of the first one, along x (or y) of the world, or spaces their middles evenly between
   * those of the outermost two. What is locked stays where it is. */
  arrange(refs: ThingRef[], op: ArrangeOp, alone: boolean): void {
    const frames = this.frames(true);
    const axis = op.endsWith("X") ? 0 : 1;
    const all = refs.flatMap((ref) =>
      this.where(ref, frames)
        .slice(0, 1)
        .map((pose) => {
          const parts = isSolid(ref) && ref.name in frames.things ? frames.assembly(ref.name).parts : [];
          const { xs, ys } = extentOf(parts, HERE);
          const [low, high] = parts.length ? [xs, ys][axis] : [pose.p[axis], pose.p[axis]];
          return { ref, pose, middle: (low + high) / 2 };
        }),
    );
    if (all.length < 2) return;
    const sorted = [...all].sort((a, b) => a.middle - b.middle);
    const [low, high] = [sorted[0].middle, sorted[sorted.length - 1].middle];
    const wanted = op.startsWith("align")
      ? all.map((it) => ({ ...it, to: all[0].middle }))
      : sorted.map((it, i) => ({ ...it, to: low + ((high - low) * i) / (sorted.length - 1) }));
    const places = wanted
      .filter(({ ref, middle, to }) => Math.abs(middle - to) > 1e-6 && !this.entry(ref)?.locked)
      .map(({ ref, pose, middle, to }): Placement => {
        const position: Vec3 = [...pose.p];
        position[axis] += to - middle;
        return { ...ref, position, ...turnOf(pose.q, 6) };
      });
    this.move(places, alone);
  }

  lock(refs: ThingRef[], locked: boolean): void {
    for (const ref of refs) {
      const o = this.entry(ref);
      if (o && locked) o.locked = true;
      else if (o) delete o.locked;
    }
  }
}

/** The vertical as a frame has it. */
const verticalIn = (frame: Pose): Vec3 => relative({ p: HERE.p, q: frame.q }, { p: [0, 0, 1], q: HERE.q }).p;

const roomPose = (e: LayoutEntry): Pose =>
  "room" in e ? poseOf({ position: [e.room.at[0], e.room.at[1], 0], yaw: e.room.yaw }) : HERE;
