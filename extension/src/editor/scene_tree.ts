// What the World Editor does to things that are in one another's frames: each edit says where something is in the world,
// and world.yaml gets that in the frame of its parent. One way for objects, robots, layout entries and views alike.
// Zero vscode dependencies.

import { extentOf } from "../shared/assembly";
import { roundNum } from "../shared/format";
import {
  add,
  compose,
  headingOf,
  HERE,
  type Pose,
  poseOf,
  type Quat,
  quatOf,
  relative,
  roundVec,
  samePose,
  turnOf,
  upright,
  yawIn,
} from "../shared/pose";
import {
  type LayoutEntry,
  type Placed,
  type Vec3,
  type World,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import {
  type ArrangeOp,
  isSolid,
  type Placement,
  same,
  type ThingKind,
  type ThingRef,
} from "../shared/webview_protocol";
import { framesOf } from "../world/layout_expand";
import { type AssetInfo } from "../world/lint";
import { checkTree } from "../world/schema";
import { type Frames } from "../world/tree";

/** What the World Editor edits of a world, as world.yaml has it. */
export type EditorSceneState = Required<Pick<World, "objects" | "robots" | "layout" | "views">>;
type Entry = Placed & Partial<Pick<WorldObject, "position" | "yaw" | "rotation" | "autoZ" | "on">>;

const FILE = "world.yaml"; // as a message calls it
const SECTIONS = { object: "objects", layout: "layout", robot: "robots", view: "views" } as const;
const KINDS = Object.keys(SECTIONS) as ThingKind[];
const topOf = (path: string): string => path.split("/")[0];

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

  /** The scene as it is now, worked out. */
  frames(): Frames {
    return framesOf({ ...this.scene, file: FILE }, this.assets);
  }

  private sectionOf(kind: ThingKind): Record<string, Entry> {
    return this.scene[SECTIONS[kind]] as Record<string, Entry>;
  }

  entry(ref: ThingRef): Entry | undefined {
    return this.sectionOf(ref.kind)[ref.name];
  }

  private all(): ThingRef[] {
    return KINDS.flatMap((kind) => Object.keys(this.sectionOf(kind)).map((name) => ({ kind, name })));
  }

  /** What stands in the frame of a thing, or of a part of it. */
  children(ref: ThingRef): ThingRef[] {
    return isSolid(ref) ? this.all().filter((it) => topOf(this.entry(it)?.parent ?? "") === ref.name) : [];
  }

  /** It and all that stands in its frame, however deep. */
  withChildren(ref: ThingRef): ThingRef[] {
    return [ref, ...this.children(ref).flatMap((child) => this.withChildren(child))];
  }

  /** From the outermost it is in to its own parent. */
  private ancestors(ref: ThingRef): ThingRef[] {
    const parent = this.entry(ref)?.parent;
    if (!parent) return [];
    const name = topOf(parent);
    const up: ThingRef = { kind: name in this.scene.layout ? "layout" : "object", name };
    return [...this.ancestors(up), up];
  }

  /** Of some things those that are in no other of them, however deep, and no name twice. */
  private outermost(refs: ThingRef[]): ThingRef[] {
    const there = refs.filter((ref, i) => this.entry(ref) && refs.findIndex((r) => same(r, ref)) === i);
    return there.filter((ref) => !this.ancestors(ref).some((up) => there.some((r) => same(r, up))));
  }

  /** Where it is in the world; of a view where it is and what it looks at. */
  private where(ref: ThingRef, frames = this.frames()): Pose[] {
    const o = this.entry(ref);
    if (!o) return [];
    if (isSolid(ref)) return [frames.placed(ref.name)];
    const frame = frames.parentOf(o, ref.name);
    if (ref.kind === "view") return viewPoints(o as WorldView).map((p) => compose(frame, p));
    return [upright(compose(frame, poseOf(o as WorldRobot)))];
  }

  pose(ref: ThingRef): Pose | undefined {
    return this.where(ref)[0];
  }

  /** Puts it there in the world. A height that is worked out stays so: it goes above or below that point; `exactly`: only
   * if that comes to the same. */
  private put(ref: ThingRef, world: Pose[], exactly = false): void {
    const o = this.entry(ref);
    if (!o || !world.length) return;
    const frame = this.frames().parentOf(o, ref.name);
    const [place, ...more] = world.map((pose) => relative(frame, pose));
    const decimals = o.parent ? 4 : 3; // a parent's turn makes odd numbers of round ones: 0.1 mm keeps the place
    if (ref.kind === "view") {
      if (!more.length) return;
      Object.assign(o, { position: roundVec(place.p, decimals), look_at: roundVec(more[0].p, decimals) });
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
    if (o.on !== undefined || !o.autoZ) return;
    const height = () => this.frames().position(ref.name)[2];
    if (exactly) {
      if (Math.abs(height() - place.p[2]) > 0.001) delete o.autoZ;
      return;
    }
    const [x, y, z] = relative(frame, { p: add(frame.p, [0, 0, 1]), q: HERE.q }).p; // the vertical, as the frame has it
    if (Math.hypot(x, y) < 1e-9 || Math.abs(z) < 0.05) return; // upright, or on its side: nothing is above or below
    for (let i = 0, p = place.p; i < 3; i++) {
      const by = (height() - p[2]) / z;
      p = add(p, [x * by, y * by, z * by]);
      moveTo(p);
    }
  }

  /** Changes the scene, and leaves all of `stays` where it is in the world, whatever becomes of its parents. */
  private keeping(stays: ThingRef[], change: () => void): void {
    const frames = this.frames();
    const were = stays.map((ref) => ({ ref, world: this.where(ref, frames) }));
    change();
    checkTree(this.scene, FILE);
    for (const { ref, world } of this.fromOutside(were)) {
      if (this.where(ref).some((pose, i) => !samePose(pose, world[i]))) this.put(ref, world, true);
    }
  }

  /** What is in the frame of another after that one: it is given by where that one is. */
  private fromOutside<T extends { ref: ThingRef }>(some: T[]): T[] {
    const depth = ({ ref }: T) => this.ancestors(ref).length;
    return [...some].sort((a, b) => depth(a) - depth(b));
  }

  /** Changes some things themselves; `alone`: what stands in their frames stays where it is. */
  change(refs: ThingRef[], alone: boolean, change: () => void): void {
    const children = refs.flatMap((ref) => this.children(ref));
    this.keeping(alone ? children.filter((ref) => !refs.some((r) => same(r, ref))) : [], change);
  }

  /** Puts things elsewhere in the world; `alone`: without what stands in their frames. */
  move(places: Placement[], alone: boolean): void {
    this.change(places, alone, () => {
      for (const { ref } of this.fromOutside(places.map((ref) => ({ ref })))) this.put(ref, [poseOf(ref)]);
    });
  }

  /** Gives things a parent, or none: they stay where they are, and go with it from now on. */
  hang(refs: ThingRef[], parent: string | undefined): void {
    const some = this.outermost(refs).filter((ref) => this.entry(ref)?.parent !== parent);
    this.keeping(some, () => {
      for (const ref of some) this.setParent(ref, parent);
    });
  }

  private setParent(ref: ThingRef, parent: string | undefined): void {
    const o = this.entry(ref);
    if (!o) return;
    if (parent) o.parent = parent;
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
      return i < up.length ? [{ ref, parent: this.entry(up[i])?.parent }] : [];
    });
    const standing = left.filter((ref) => gone.some(({ name }) => name === topOf(this.entry(ref)?.on ?? "")));
    this.keeping([...hung.map(({ ref }) => ref), ...standing], () => {
      for (const { ref, parent } of hung) this.setParent(ref, parent);
      for (const ref of standing) this.setParent(ref, undefined);
      for (const { kind, name } of gone) delete this.sectionOf(kind)[name];
    });
  }

  /** Copies things, with all that stands in their frames, half a metre further; the copies of `refs`. */
  duplicate(refs: ThingRef[]): ThingRef[] {
    return this.outermost(refs).map((top) => {
      const names = new Map<string, string>(); // of what can be a parent
      const copies = this.withChildren(top).map((ref) => {
        const section = this.sectionOf(ref.kind);
        const name = nextUniqueName(ref.name, isSolid(ref) ? { ...this.scene.objects, ...this.scene.layout } : section);
        section[name] = structuredClone(section[ref.name]);
        if (isSolid(ref)) names.set(ref.name, name);
        return { kind: ref.kind, name };
      });
      const renamed = (path: string): string => {
        const [first, ...rest] = path.split("/");
        return [names.get(first) ?? first, ...rest].join("/");
      };
      for (const [i, copy] of copies.entries()) {
        const o = this.entry(copy);
        if (o?.parent && i) o.parent = renamed(o.parent);
        if (o?.on) o.on = renamed(o.on);
      }
      const further = (pose: Pose): Pose => ({ ...pose, p: add(pose.p, [0.5, 0.5, 0]) });
      this.put(copies[0], this.where(copies[0]).map(further));
      return copies[0];
    });
  }

  /** Lines things up on the middle of the first one, along x (or y) of the world, or spaces their middles evenly between
   * those of the outermost two. What is locked stays where it is. */
  arrange(refs: ThingRef[], op: ArrangeOp, alone: boolean): void {
    const frames = this.frames();
    const axis = op.endsWith("X") ? 0 : 1;
    const all = refs.flatMap((ref) =>
      this.where(ref, frames)
        .slice(0, 1)
        .map((pose) => {
          const parts = isSolid(ref) ? frames.assembly(ref.name).parts : [];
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

const viewPoints = (v: WorldView): Pose[] =>
  "follow" in v ? [] : [v.position, v.look_at].map((p) => ({ p, q: HERE.q }));

const roomPose = (e: LayoutEntry): Pose =>
  "room" in e ? poseOf({ position: [e.room.at[0], e.room.at[1], 0], yaw: e.room.yaw }) : HERE;

/** Whether two turns are one, but for what a millionth of a degree makes. */
const sameTurn = (a: Quat, b: Quat): boolean => Math.abs(a.reduce((sum, v, i) => sum + v * b[i], 0)) > 1 - 1e-12;
