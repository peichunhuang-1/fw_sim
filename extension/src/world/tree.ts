// The one tree of a world: what has a `parent` is given in that one's frame, whatever it is, and a height that
// world.yaml leaves out is that of what is right below. Nothing here knows what a thing is; how large a model is and how
// it stands, its asset says. No vscode, no Node.

import {
  assemble,
  type Assembly,
  type AssemblyPart,
  corners,
  extentOf,
  inside,
  objectAt,
  outline,
  sizeOf,
} from "../shared/assembly";
import { WorldError } from "../shared/errors";
import { roundNum } from "../shared/format";
import { compose, HERE, type Pose, poseOf, relative, rotate } from "../shared/pose";
import { type Placed, type Vec3, type WorldObject } from "../shared/types";
import { type AssetInfo } from "./lint";

/** What can be a parent, by name: the objects, and the layout's entries as the groups they stand for. */
export type Things = Record<string, WorldObject>;

const mm = (z: number): number => roundNum(z, 3);

/** The height an asset's base goes to by its placement: the floor (0), or sunk so a flat ground piece's walking
 * surface (its surface_height: a road's asphalt, below its kerbs; else its top) is just above the floor, a few mm
 * per layer (roads over pavements over lawns, none at the same height). */
export function autoZ(a: AssetInfo | undefined): number {
  if (a?.placement === "ground" && a.bbox) return mm(0.002 * ((a.layer ?? 1) + 1) - (a.surfaceHeight ?? a.bbox[2]));
  return 0;
}

/** A model's origin is its base, a group's too; that of anything else is its middle. */
const standsOnOrigin = (o: WorldObject): boolean => !!(o.asset ?? o.file ?? o.group);

/** How far above what it stands on an object's origin is. */
export function rise(o: WorldObject, assets: Map<string, AssetInfo>): number {
  if (o.asset) return autoZ(assets.get(o.asset));
  if (standsOnOrigin(o)) return 0;
  const { joint: _joint, ...still } = o;
  const [part] = assemble("", { ...still, position: [0, 0, 0] }, (it) => sizeOf(it, () => [0, 0, 0])).parts;
  return o.sphere ? part.size[2] / 2 : -Math.min(...corners(part).map((c) => c[2]));
}

/** Everything of a world as it stands at the start, worked out as it is asked for. */
export class Frames {
  private readonly done = new Map<string, Assembly>();

  /** `where`: how a message names a thing ("<file>: objects.desk"). */
  constructor(
    readonly things: Things,
    private readonly assets: Map<string, AssetInfo>,
    private readonly where: (name: string) => string,
  ) {}

  /** A thing and all that is in it, in the world. (checkWorld has seen to it that none is given by itself.) */
  assembly(name: string): Assembly {
    let made = this.done.get(name);
    if (!made) {
      const o = { ...this.things[name], position: this.position(name) };
      made = assemble(name, o, (part) => this.sizeOf(part), this.parentOf(o, this.where(name)));
      this.done.set(name, made);
    }
    return made;
  }

  /** The frame an entry is given in; `where` names it. */
  parentOf(o: Placed, where: string): Pose {
    return o.parent ? this.of(o.parent, `${where}.parent`) : HERE;
  }

  /** Where a thing is, or a part of one ("door/leaf"); `where`: what asks for it. */
  of(path: string, where: string): Pose {
    const [top] = path.split("/");
    const frame = this.things[top] && this.assembly(top).frames[path];
    if (!frame) throw new WorldError(`${where}: there is no ${path}`);
    return frame;
  }

  /** Where a thing is in its parent's frame, with the height that world.yaml leaves out. */
  position(name: string): Vec3 {
    const o = this.things[name];
    const [x, y] = o.position;
    if (o.on !== undefined) {
      const where = `${this.where(name)}.on`;
      const tops = this.partsOf(o.on, HERE, where).map((part) => this.topOf(part));
      return [x, y, mm(Math.max(...(tops.length ? tops : [this.of(o.on, where).p[2]])) + rise(o, this.assets))];
    }
    if (!o.autoZ) return o.position;
    return [x, y, mm((o.parent ? this.ground(o.parent, x, y, name) : 0) + rise(o, this.assets))];
  }

  /** Where a thing is in the world, its own joint at 0: what world.yaml gives, in its parent's frame. */
  placed(name: string): Pose {
    const o = this.things[name];
    return compose(this.parentOf(o, this.where(name)), poseOf({ ...o, position: this.position(name) }));
  }

  /** How far a thing goes along its own x and y, from its origin (m). */
  extent(name: string): { xs: [number, number]; ys: [number, number] } {
    const { parts, frames } = this.assembly(name);
    return extentOf(parts, frames[name]);
  }

  /** Whether what is there moves while the world runs: it is free or on a joint, in something that is, or fixed to it. */
  moves(path: string): boolean {
    const names = path.split("/");
    const within = names.map((_, i) => objectAt(this.things, names.slice(0, i + 1).join("/")));
    if (within.some((o) => o && (o.joint || this.isFree(o)))) return true;
    const parent = this.things[names[0]]?.parent;
    return parent !== undefined && this.moves(parent);
  }

  /** What is free only starts where it is put, whatever its parent does then. */
  isFree(o: WorldObject): boolean {
    return !o.joint && (o.static ?? (o.asset ? this.assets.get(o.asset)?.static : true)) === false;
  }

  /** How high the ground is in the frame of `path` at (x, y): the top of what is there, or, beside all of it, the level
   * it stands on itself. */
  private ground(path: string, x: number, y: number, asks: string): number {
    const where = `${this.where(asks)}.parent`;
    const parts = this.partsOf(path, this.of(path, where), where);
    const under = parts.filter((part) => inside(outline(part), x, y));
    if (under.length) return Math.max(...under.map((part) => this.topOf(part)));
    const o = objectAt(this.things, path);
    return !o || standsOnOrigin(o) ? 0 : -parts[0].size[2] / 2;
  }

  /** What a thing or a part of one is made of, in a frame that is given in the world. */
  private partsOf(path: string, frame: Pose, where: string): AssemblyPart[] {
    this.of(path, where);
    const { parts } = this.assembly(path.split("/")[0]);
    return parts
      .filter((part) => part.name === path || part.name.startsWith(`${path}/`))
      .map((part) => ({ ...part, pose: relative(frame, part.pose) }));
  }

  /** How high what stands on a part is: an asset's surface_height (a desk's, below its shelf), or its highest point. */
  private topOf(part: AssemblyPart): number {
    const { bbox, surfaceHeight } = this.assets.get(part.spec.asset ?? "") ?? {};
    if (bbox && surfaceHeight !== undefined && rotate(part.pose.q, [0, 0, 1])[2] > 0.999) {
      return part.pose.p[2] + (surfaceHeight / bbox[2]) * part.size[2];
    }
    return Math.max(...corners(part).map((c) => c[2]));
  }

  /** Of a model of unknown size nothing is said: what stands on it stands at its base. */
  private sizeOf(o: WorldObject): Vec3 {
    return sizeOf(o, (model) => this.assets.get(model.asset ?? "")?.bbox ?? [0, 0, 0]);
  }
}
