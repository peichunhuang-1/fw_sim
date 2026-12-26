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
import { type AssetInfo, type Placed, type Vec3, type World, type WorldObject } from "../shared/types";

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

/** What things are given by, `parent` and `on`, is there, and none is given by itself, however far around. */
export function checkTree(w: Required<Pick<World, "objects" | "layout" | "robots" | "views">>, file: string): void {
  type Given = Placed & { on?: string };
  const things: Record<string, Given> = { ...w.objects, ...w.layout };
  const next = (o: Given): string | undefined => (o.parent ?? o.on)?.split("/")[0];
  for (const section of ["objects", "layout", "robots", "views"] as const) {
    for (const [name, o] of Object.entries(w[section] as Record<string, Given>)) {
      const where = `${file}: ${section}.${name}.${o.parent ? "parent" : "on"}`;
      const way = [name];
      for (let at = next(o); at; at = next(things[at])) {
        if (!(at in things)) {
          const robot = at in w.robots ? " (a robot is no parent; a view follows one: follow)" : "";
          throw new WorldError(`${where}: there is no object or layout entry ${at}${robot}`);
        }
        if (section !== "robots" && section !== "views" && at === name) {
          throw new WorldError(`${where}: it would be given by itself: ${[...way, name].join(" → ")}`);
        }
        if (way.includes(at, 1)) break; // the ring is another's, which says so
        way.push(at);
      }
    }
  }
}

/** An object as it is by itself: at the origin, its own joint at 0, a box whole. */
export const alone = ({ joint: _joint, openings: _openings, ...o }: WorldObject): WorldObject => ({
  ...o,
  position: [0, 0, 0],
});

/** How far above what it stands on an object's origin is. */
export function rise(o: WorldObject, assets: Map<string, AssetInfo>): number {
  if (o.asset) return autoZ(assets.get(o.asset));
  if (standsOnOrigin(o)) return 0;
  const [part] = assemble("", alone(o), (it) => sizeOf(it, () => [0, 0, 0])).parts;
  return o.sphere ? part.size[2] / 2 : -Math.min(...corners(part).map((c) => c[2]));
}

const within = (frame: Pose, part: AssemblyPart): AssemblyPart => ({ ...part, pose: relative(frame, part.pose) });

/** Everything of a world as it stands at the start, worked out as it is asked for. */
export class Frames {
  private readonly done = new Map<string, Assembly>();
  /** what has a thing on a joint in its frame, or in that of an opening in it */
  private readonly jointedOn: Set<string>;

  /** `where`: how a message names a thing ("<file>: objects.desk"). */
  constructor(
    readonly things: Things,
    private readonly assets: Map<string, AssetInfo>,
    private readonly where: (name: string) => string,
  ) {
    this.jointedOn = new Set(Object.values(things).flatMap((o) => (o.joint && o.parent ? [this.solid(o.parent)] : [])));
  }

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

  /** What there is at a path, as the simulators know it: of an opening what that is in. */
  solid(path: string): string {
    return objectAt(this.things, path) ? path : path.split("/").slice(0, -1).join("/");
  }

  /** Where a thing is in its parent's frame, with the height that world.yaml leaves out. */
  position(name: string): Vec3 {
    const o = this.things[name];
    const [x, y] = o.position;
    if (o.on !== undefined) {
      const tops = this.partsOf(o.on, HERE, `${this.where(name)}.on`).map((part) => this.topOf(part));
      const top = tops.length ? Math.max(...tops) : this.levelOf(o.on, HERE);
      return [x, y, mm(top + rise(o, this.assets))];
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

  /** Whether a thing goes with its parent while the world runs: it is on that by its own joint, or fixed on what moves. */
  isHeld(name: string): boolean {
    const o = this.things[name];
    return o.parent !== undefined && !this.isFree(o) && (o.joint !== undefined || this.moves(o.parent));
  }

  /** What a thing or a part of one hangs together with, by joints or as one piece, called by what all of that hangs on.
   * None of it collides with the rest of it (world/fw_world/core/bodies.py). */
  mechanism(path: string): string {
    const names = this.solid(path).split("/");
    const { parent } = this.things[names[0]];
    const held = parent !== undefined && this.isHeld(names[0]);
    let on = held ? this.mechanism(parent) : undefined;
    let moves = held && this.moves(parent);
    names.forEach((_, i) => {
      const at = names.slice(0, i + 1).join("/");
      const o = objectAt(this.things, at);
      if (o?.joint) [on, moves] = [on ?? `${at}/`, true];
      else if (o && !moves && this.isFree(o)) [on, moves] = [at, true];
      else if (o?.group && (this.jointedOn.has(at) || Object.values(o.group).some((part) => part.joint)))
        on ??= `${at}/`;
    });
    return on ?? names.join("/");
  }

  /** What is free only starts where it is put, whatever its parent does then. */
  isFree(o: WorldObject): boolean {
    return !o.joint && (o.static ?? (o.asset ? this.assets.get(o.asset)?.static : true)) === false;
  }

  /** How high the ground is in the frame of `path` at (x, y): the top of what is there, or, beside all of it, the level
   * it stands on itself. */
  private ground(path: string, x: number, y: number, asks: string): number {
    const where = `${this.where(asks)}.parent`;
    const frame = this.of(path, where);
    const under = this.partsOf(path, frame, where).filter((part) => inside(outline(part), x, y));
    return under.length ? Math.max(...under.map((part) => this.topOf(part))) : this.levelOf(path, frame);
  }

  /** The level in a frame that what is there stands on: the origin of a model or a group, else its lowest point, the
   * lower edge of an opening. */
  private levelOf(path: string, frame: Pose): number {
    const o = objectAt(this.things, path);
    if (o && standsOnOrigin(o)) return relative(frame, this.of(path, path)).p[2];
    const { parts, openings } = this.assembly(path.split("/")[0]);
    const some = (o ? parts : openings).filter((part) => part.name === path);
    return Math.min(...some.flatMap((part) => corners(within(frame, part)).map((c) => c[2])));
  }

  /** What a thing or a part of one is made of, in a frame that is given in the world. */
  private partsOf(path: string, frame: Pose, where: string): AssemblyPart[] {
    this.of(path, where);
    const { parts } = this.assembly(path.split("/")[0]);
    return parts
      .filter((part) => part.name === path || part.name.startsWith(`${path}/`))
      .map((part) => within(frame, part));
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
