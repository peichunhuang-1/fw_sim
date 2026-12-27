// The world as the page shows it: what world.yaml says or, ahead of that, what the mouse or a slider makes of it, with all
// of it where it is in the world. That is worked out by what writes world.yaml, too (src/editor/scene_tree.ts).

import { SceneTree } from "../../editor/scene_tree";
import {
  assemble,
  type Assembly,
  type AssemblyPart,
  corners,
  objectAt,
  sizeOf,
  withObjectAt,
} from "../../shared/assembly";
import { DEFAULT_OBJECT_BBOX } from "../../shared/constants";
import { WorldError } from "../../shared/errors";
import { type Grips, gripsOf, type Held, making, partStand, type Stand } from "../../shared/handles";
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
import { entryFor, repeating, writtenOut } from "../../world/made_of";
import type { Frames } from "../../world/tree";

const NOTHING: Assembly = { parts: [], joints: [], openings: [], frames: {} };

/** A model of unknown size stands for as much as nothing in the world; here it is to be seen, and taken. */
const seen = (part: AssemblyPart): AssemblyPart =>
  part.size.some(Boolean) ? part : { ...part, size: DEFAULT_OBJECT_BBOX.map((v, i) => v * part.scale[i]) as Vec3 };

/** What is known of the assets, by the snapshot that says it: what things come to with them is kept with that. */
const assetsOf = new WeakMap<EditorSnapshot, Map<string, AssetInfo>>();

export class Shown {
  readonly tree: SceneTree;
  readonly assets: Map<string, AssetInfo>;
  private readonly frames: Frames;
  private readonly made = new Map<string, Assembly>();

  /** `held`: what is held makes this of it; throws if that cannot be. */
  constructor(
    readonly snapshot: EditorSnapshot,
    held?: Edit,
  ) {
    const { scene, models } = snapshot;
    this.assets = assetsOf.get(snapshot) ?? new Map(Object.entries(models));
    assetsOf.set(snapshot, this.assets);
    this.tree = new SceneTree(held ? structuredClone(scene) : scene, this.assets);
    if (held) this.tree.make(held);
    this.frames = this.tree.frames(true);
    if (held?.type !== "update" || !isSolid(held.ref) || !this.has(held.ref)) return;
    if (!this.frames.things[held.ref.name] || !this.frames.assembly(held.ref.name).parts.length) {
      throw new Error("nothing would be left of it");
    }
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

  /** What there is at a path of the objects ("cab/door"), be that written in world.yaml or what an asset is made of. */
  objectAt(path: string): WorldObject | undefined {
    const [name] = path.split("/");
    const o = this.tree.scene.objects[name];
    return o && objectAt({ [name]: writtenOut(o, this.assets) }, path);
  }

  /** What world.yaml says of an object if what is at a path of it is changed, whatever is held of it now. */
  changed(path: string, change: (o: WorldObject) => WorldObject): WorldObject | undefined {
    const [name] = path.split("/");
    const written = this.snapshot.scene.objects[name];
    const whole = written && writtenOut(written, this.assets);
    const o = whole && objectAt({ [name]: whole }, path);
    return o && entryFor(written, withObjectAt(whole, path, change(o)), this.assets);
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
    } catch (e) {
      if (!(e instanceof WorldError)) throw e;
    }
    return poseOf({ position: [0, 0, 0], ...(this.entry(ref) as Partial<WorldObject>) });
  }

  /** The height of a thing, or of a part of one, in the frame it is given in, whether world.yaml says it or not. */
  height(ref: ThingRef, path = ref.name): number {
    if (!isSolid(ref) || !this.frames.things[ref.name]) return 0;
    try {
      if (path === ref.name) return this.frames.position(path)[2];
      return objectAt(this.frames.things, path)?.position[2] ?? 0;
    } catch (e) {
      if (!(e instanceof WorldError)) throw e;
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
      } catch (e) {
        if (!(e instanceof WorldError)) throw e;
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
    } catch (e) {
      if (!(e instanceof WorldError)) throw e;
      return HERE;
    }
  }

  /** Whether it goes with its parent while the world runs. */
  isHeld(ref: ThingRef): boolean {
    try {
      return isSolid(ref) && !!this.frames.things[ref.name] && this.frames.isHeld(ref.name);
    } catch (e) {
      if (!(e instanceof WorldError)) throw e;
      return false;
    }
  }

  /** A thing with what is needed to change it, as if what its assets are made of were written in world.yaml: `written`
   * has the way back. Of a robot there is nothing to take hold of. */
  private held(ref: ThingRef, gap: number): Held | undefined {
    const entry = this.entry(ref);
    const frame = this.frameOf(ref);
    if (!entry || !frame || "robot" in entry) return undefined;
    const world = { frame, pose: this.pose(ref), assembly: this.assembly(ref) };
    const whole = () => {
      if ("along" in entry) return { ...entry, along: repeating(entry.along, this.assets) };
      return ref.kind === "object" ? writtenOut(entry as WorldObject, this.assets) : entry;
    };
    return { ref, entry: whole(), ...world, sizeOf: (o) => this.sizeOf(o), gap };
  }

  /** What world.yaml has to say of a thing for it to be what was made of it. */
  private written(ref: ThingRef, made: Held["entry"]): Held["entry"] {
    const entry = this.entry(ref) as Held["entry"];
    if (ref.kind === "object") return entryFor(entry as WorldObject, made as WorldObject, this.assets);
    if (!("along" in made && "along" in entry)) return made;
    const { object } = entry.along; // that is no part of what is made of it
    const along = { ...made.along, object };
    if (!object) delete along.object;
    return { ...made, along };
  }

  /** What there is to take hold of a thing by, or of a part of it; `gap`: how far apart (m) two of these must be. */
  grips(ref: ThingRef, part: string | undefined, gap: number): Grips {
    const held = this.held(ref, gap);
    const { grips, lines } = held ? gripsOf(held, part) : { grips: [], lines: [] };
    return { grips: grips.map((grip) => making(grip, (made) => this.written(ref, made))), lines };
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
    const own = held && partStand(held, part);
    return own && { ...own, put: (to) => this.written(ref, own.put(to)) };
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
