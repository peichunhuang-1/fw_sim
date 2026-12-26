// The world as the page shows it: what world.yaml says or, ahead of that, what the mouse or a slider makes of it, with all
// of it where it is in the world. That is worked out by what writes world.yaml, too (src/editor/scene_tree.ts).

import { SceneTree } from "../../editor/scene_tree";
import { assemble, type Assembly, type AssemblyPart, corners, objectAt, sizeOf } from "../../shared/assembly";
import { DEFAULT_OBJECT_BBOX } from "../../shared/constants";
import { type Grips, gripsOf, type Held, partStand, type Stand } from "../../shared/handles";
import { HERE, type Pose, poseOf } from "../../shared/pose";
import type { AssetInfo, Vec3, WorldObject } from "../../shared/types";
import { type Holder, holderOf } from "../../shared/views";
import {
  type Edit,
  type EditorSnapshot,
  isSolid,
  same,
  type ThingRef,
  type Written,
} from "../../shared/webview_protocol";
import type { Frames } from "../../world/tree";

const NOTHING: Assembly = { parts: [], joints: [], openings: [], frames: {} };

/** A model of unknown size stands for as much as nothing in the world; here it is to be seen, and taken. */
const seen = (part: AssemblyPart): AssemblyPart =>
  part.size.some(Boolean) ? part : { ...part, size: DEFAULT_OBJECT_BBOX.map((v, i) => v * part.scale[i]) as Vec3 };

export class Shown {
  readonly tree: SceneTree;
  private readonly frames: Frames;
  private readonly made = new Map<string, Assembly>();

  /** `held`: what is held makes this of it; throws if that cannot be. */
  constructor(
    readonly snapshot: EditorSnapshot,
    held?: Edit,
  ) {
    const { scene, models } = snapshot;
    this.tree = new SceneTree(held ? structuredClone(scene) : scene, new Map(Object.entries(models)));
    if (held) this.tree.make(held);
    this.frames = this.tree.frames(true);
    if (held?.type !== "update" || !isSolid(held.ref) || !this.has(held.ref)) return;
    if (!this.tree.frames().assembly(held.ref.name).parts.length) throw new Error("nothing would be left of it");
  }

  /** All that is drawn: a view of a robot that is not there is nowhere. */
  things(): ThingRef[] {
    const all = this.tree.all().filter((ref) => ref.kind !== "view" || this.frameOf(ref));
    return (["layout", "object", "robot", "view"] as const).flatMap((kind) => all.filter((ref) => ref.kind === kind));
  }

  /** What world.yaml says of a thing. */
  entry(ref: ThingRef): Written | undefined {
    return this.tree.entry(ref) as Written | undefined;
  }

  has(ref: ThingRef): boolean {
    return !!this.entry(ref);
  }

  isLocked(ref: ThingRef): boolean {
    const entry = this.entry(ref);
    return !!entry && "locked" in entry && !!entry.locked;
  }

  /** What it goes with. */
  holderOf(ref: ThingRef): Holder | undefined {
    return holderOf(this.entry(ref));
  }

  /** Where a thing is in the world, its joint at 0. What does not work out is where it is written: the problems of the
   * world say why. */
  pose(ref: ThingRef): Pose {
    try {
      const pose = this.tree.pose(ref, this.frames);
      if (pose) return pose;
    } catch {
      // as it is written
    }
    return poseOf({ position: [0, 0, 0], ...(this.entry(ref) as Partial<WorldObject>) });
  }

  /** The height of a thing, or of a part of one, in the frame it is given in, whether world.yaml says it or not. */
  height(ref: ThingRef, path = ref.name): number {
    try {
      if (path === ref.name) return this.frames.position(path)[2];
      return objectAt(this.frames.things, path)?.position[2] ?? 0;
    } catch {
      return 0;
    }
  }

  /** What a thing is made of, and its joints, in the world; of a robot only its sign is drawn. */
  assembly(ref: ThingRef): Assembly {
    const thing = this.frames.things[ref.name];
    if (!isSolid(ref) || !thing) return NOTHING;
    let made = this.made.get(ref.name);
    if (!made) {
      try {
        made = this.frames.assembly(ref.name);
      } catch {
        made = assemble(ref.name, thing, (o) => this.sizeOf(o));
      }
      made = { ...made, parts: made.parts.map(seen) };
      this.made.set(ref.name, made);
    }
    return made;
  }

  /** The size of an object that is no group, as large as it is drawn. */
  sizeOf(o: WorldObject): Vec3 {
    return sizeOf(o, (model) => this.model(model)?.bbox ?? DEFAULT_OBJECT_BBOX);
  }

  model(o: WorldObject): AssetInfo | undefined {
    return this.snapshot.models[o.asset ?? ""];
  }

  /** The frame it is given in, in the world; undefined: a view follows a robot that is not there. */
  private frameOf(ref: ThingRef): Pose | undefined {
    try {
      return this.tree.frameOf(ref, this.frames);
    } catch {
      return HERE;
    }
  }

  /** Whether it goes with its parent while the world runs. */
  isHeld(ref: ThingRef): boolean {
    try {
      return isSolid(ref) && !!this.frames.things[ref.name] && this.frames.isHeld(ref.name);
    } catch {
      return false;
    }
  }

  /** A thing with what is needed to change what world.yaml says of it; of a robot there is nothing to take hold of. */
  private held(ref: ThingRef, gap: number): Held | undefined {
    const entry = this.entry(ref);
    const frame = this.frameOf(ref);
    if (!entry || !frame || "robot" in entry) return undefined;
    const world = { frame, pose: this.pose(ref), assembly: this.assembly(ref) };
    return { ref, entry, ...world, sizeOf: (o) => this.sizeOf(o), gap };
  }

  /** What there is to take hold of a thing by, or of a part of it; `gap`: how far apart (m) two of these must be. */
  grips(ref: ThingRef, part: string | undefined, gap: number): Grips {
    const held = this.held(ref, gap);
    return held ? gripsOf(held, part) : { grips: [], lines: [] };
  }

  /** What some things are moved and turned by as one: where the one is, in the frame that it is given in; of several the
   * middle of all, in the world's. */
  stand(refs: ThingRef[]): Stand | undefined {
    const upright = refs.length > 0 && refs.every(({ kind }) => kind === "robot");
    const [ref, ...more] = refs;
    if (!ref) return undefined;
    if (!more.length) {
      const frame = this.frameOf(ref);
      return frame && { frame, pose: this.pose(ref), upright };
    }
    const points = refs.flatMap((it) => {
      const { parts } = this.assembly(it);
      return parts.length ? parts.flatMap(corners) : [this.pose(it).p];
    });
    const middle = [0, 1, 2].map((i) => {
      const all = points.map((p) => p[i]);
      return (Math.min(...all) + Math.max(...all)) / 2;
    }) as Vec3;
    const pose = { ...HERE, p: middle };
    return { frame: pose, pose, upright };
  }

  /** The same of a part of an object, and the object with that put elsewhere. */
  partStand(ref: ThingRef, part: string): ReturnType<typeof partStand> {
    const held = this.held(ref, 0);
    return held && partStand(held, part);
  }

  /** All that stands in the frames of some things, and in the frames of that. */
  below(refs: ThingRef[]): ThingRef[] {
    const all = refs.flatMap((ref) => this.tree.withChildren(ref).slice(1));
    return all.filter((ref, i) => all.findIndex((r) => same(r, ref)) === i);
  }

  /** Of some things those that are in the frame of no other of them. */
  outermost(refs: ThingRef[]): ThingRef[] {
    return this.tree.outermost(refs);
  }

  /** Everything that can be a parent, by the name it is given by: whole things, the parts of objects, openings. */
  parents(): string[] {
    const { objects, layout } = this.snapshot.scene;
    return [
      ...Object.keys(objects).flatMap((name) => Object.keys(this.assembly({ kind: "object", name }).frames)),
      ...Object.keys(layout).flatMap((name) => [
        name,
        ...Object.keys(this.frames.things[name]?.gaps ?? {}).map((gap) => `${name}/${gap}`),
      ]),
    ];
  }
}
