// The world as the page shows it: what world.yaml says and, ahead of that, what the mouse or a slider holds, with all
// of it where it is in the world. That is worked out by what writes world.yaml, too (src/editor/scene_tree.ts).

import { SceneTree } from "../../editor/scene_tree";
import { assemble, type Assembly, type AssemblyPart, objectAt, sizeOf } from "../../shared/assembly";
import { DEFAULT_OBJECT_BBOX } from "../../shared/constants";
import { type Grips, gripsOf } from "../../shared/handles";
import { HERE, type Pose, poseOf } from "../../shared/pose";
import type { AssetInfo, Vec3, WorldObject } from "../../shared/types";
import { type Holder, holderOf } from "../../shared/views";
import {
  type EditorSnapshot,
  isSolid,
  same,
  type Staying,
  type ThingRef,
  type Written,
} from "../../shared/webview_protocol";
import type { Frames } from "../../world/tree";

/** What something that is held makes of a thing. */
export interface Draft {
  ref: ThingRef;
  change: (entry: Written) => Written;
  stays: Staying;
}

const NOTHING: Assembly = { parts: [], joints: [], openings: [], frames: {} };

/** A model of unknown size stands for as much as nothing in the world; here it is to be seen, and taken. */
const seen = (part: AssemblyPart): AssemblyPart =>
  part.size.some(Boolean) ? part : { ...part, size: DEFAULT_OBJECT_BBOX.map((v, i) => v * part.scale[i]) as Vec3 };

export class Shown {
  readonly tree: SceneTree;
  private readonly frames: Frames;
  private readonly made = new Map<string, Assembly>();

  /** Throws if the draft cannot be. */
  constructor(
    readonly snapshot: EditorSnapshot,
    draft?: Draft,
  ) {
    const { scene, models } = snapshot;
    this.tree = new SceneTree(draft ? structuredClone(scene) : scene, new Map(Object.entries(models)));
    if (draft) this.apply(draft);
    this.frames = this.tree.frames(true);
  }

  private apply({ ref, change, stays }: Draft): void {
    const { tree } = this;
    const was = tree.entry(ref);
    if (!was) return;
    tree.change([ref], stays, () => tree.set(ref, change(was as Written)));
    if (isSolid(ref) && !tree.frames().assembly(ref.name).parts.length) throw new Error("nothing would be left of it");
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

  /** What there is to take hold of a thing by, or of a part of it; `gap`: how far apart (m) two of these must be. */
  grips(ref: ThingRef, part: string | undefined, gap: number): Grips {
    const entry = this.entry(ref);
    const frame = this.frameOf(ref);
    if (!entry || !frame || ref.kind === "robot") return { grips: [], lines: [] };
    const held = { ref, entry: entry, frame, pose: this.pose(ref), gap };
    return gripsOf({ ...held, assembly: this.assembly(ref), sizeOf: (o) => this.sizeOf(o) }, part);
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
