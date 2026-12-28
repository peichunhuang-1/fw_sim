// What is likely wrong in a world that still passes checkWorld: things in each other, a robot spawning inside
// something, a model floating or sunk, flat ground pieces at the same height (they flicker). The editor marks them,
// `fw-sim world check` lists them (src/cli/worldc.ts). Nothing here guesses what a thing is (a wall, a floor): only
// what is known of it counts, that it is fixed, that a box is all of its shape. Nothing here imports vscode.
//
// Positions: a primitive's is its centre; an asset's is its base: imported assets (fw-sim asset import) are centred
// in x/y with their base at z = 0, so their box is [-x/2, x/2] x [-y/2, y/2] x [0, z] about it (spec/conventions.md).

import { assemble, sizeOf } from "../shared/assembly";
import { faceOf } from "../shared/openings";
import { compose, headingOf, HERE, rotate, turnOf } from "../shared/pose";
import { type AssetInfo, type Vec2, type Vec3, type World, type WorldObject } from "../shared/types";
import { type ThingKind } from "../shared/webview_protocol";
import { stretchesOf } from "../shared/ways";
import { Frames } from "./tree";

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  severity: Severity;
  code:
    | "overlap"
    | "inside"
    | "spawn_blocked"
    | "floating"
    | "sunk"
    | "z_fighting"
    | "unknown_size"
    | "outside"
    // from the world check (src/world/check.ts)
    | "schema"
    | "asset"
    | "layout"
    | "missing_asset"
    | "backend_model"
    | "missing_file"
    | "missing_robot";
  message: string;
  objects: string[]; // object paths (group children as a/b), robot instances, or views
  kinds?: ThingKind[]; // of the first of `objects`, where they are no objects or layouts (robots, views)
}

export interface Box {
  name: string; // a/b for a group's child
  c: Vec3; // centre (m)
  h: Vec3; // half sizes in its own frame (m)
  yaw: number; // radians
  collides: boolean;
  shape: boolean; // a shape of world.yaml's own, not a model
  solid: boolean; // all of the box is filled
  fixed: boolean; // it never moves
  tree: string; // what it hangs together with (Frames.mechanism)
  thing: string; // what is put there as one: an asset with all that it is made of, else it by itself
  stands: boolean; // that is an asset that stands on something (placement floor, on_top or unset): no joint holds it
  approx: boolean; // a size guessed (file: or an asset without bbox) or a tilt ignored
  pieces: Pick<Box, "c" | "h">[]; // the boxes around what of a model collides, turned as this one; none: this one is it
}

export interface LintOptions {
  robotRadius?: number; // m, a robot's footprint (0.35)
  robotHeight?: number; // m (0.6)
  tolerance?: number; // m of overlap tolerated (0.02)
  rows?: Set<string>; // layout entries (rows, grids, roads): their items are separate objects, not one object's parts
  wholes?: Map<string, string>; // the assets in it that are made of parts, by their paths (wholesOf)
}

function collides(o: WorldObject, a: AssetInfo | undefined): boolean {
  const c = o.collision ?? a?.collision;
  return !(c === false || c === "none");
}

/** The path of what there is at one, and those of all that it is in, the outermost first. */
const pathsTo = (path: string): string[] => path.split("/").map((_, i, names) => names.slice(0, i + 1).join("/"));

/** The objects of an expanded world as yawed boxes in its frame (groups flattened), each joint at its start. */
export function worldBoxes(
  objects: Record<string, WorldObject>,
  assets: Map<string, AssetInfo>,
  wholes = new Map<string, string>(),
): Box[] {
  const known = (o: WorldObject) => assets.get(o.asset ?? "")?.bbox;
  const size = (o: WorldObject) => sizeOf(o, (model) => known(model) ?? [0.5, 0.5, 0.5]);
  const frames = new Frames(objects, assets, (name) => name);
  return Object.entries(objects).flatMap(([top, object]) => {
    const { parts, joints } = assemble(top, object, size, frames.parentOf(object, top));
    const onJoint = (path: string) => pathsTo(path).some((it) => joints.some((j) => j.name === it));
    return parts.map((part): Box => {
      const { name, spec, pose } = part;
      const a = spec.asset ? assets.get(spec.asset) : undefined;
      const [x, y, z] = part.size;
      const middle: Vec3 = part.base ? [0, 0, z / 2] : [0, 0, 0];
      const upright = rotate(pose.q, [0, 0, 1])[2] >= Math.cos(Math.PI / 180);
      const thing = pathsTo(name).find((path) => wholes.has(path)) ?? name;
      const { placement = "floor" } = assets.get(wholes.get(thing) ?? spec.asset ?? "") ?? {};
      const pieces = (a?.collisionBoxes ?? []).map(([lo, hi]) => {
        const half = lo.map((v, i) => ((hi[i] - v) / 2) * part.scale[i]) as Vec3;
        const at = lo.map((v, i) => ((hi[i] + v) / 2) * part.scale[i]) as Vec3;
        return { c: compose(pose, { p: at, q: HERE.q }).p, h: half };
      });
      return {
        name,
        c: compose(pose, { p: middle, q: HERE.q }).p,
        h: [x / 2, y / 2, z / 2],
        yaw: (headingOf(turnOf(pose.q, 6)) * Math.PI) / 180,
        collides: collides(spec, a),
        shape: !part.base,
        solid: !!spec.box && upright,
        fixed: !onJoint(name) && !object.parent && (spec.static ?? a?.static ?? true), // what keeps its parent here moves
        tree: frames.mechanism(name),
        thing,
        stands:
          (!!spec.asset || wholes.has(thing)) &&
          !onJoint(thing) &&
          !object.parent &&
          ["floor", "on_top"].includes(placement),
        approx: (part.base && !known(spec)) || !upright,
        pieces,
      };
    });
  });
}

/** What of a thing collides: the boxes around its pieces, each as one that has the rest from it. */
const collidersOf = (b: Box): Box[] => (b.pieces.length ? b.pieces.map((piece) => ({ ...b, ...piece })) : [b]);

/** How deep two boxes' footprints (yawed rectangles) overlap, m: 0 when they do not (separating axes). */
export function footprintOverlap(a: Pick<Box, "c" | "h" | "yaw">, b: Pick<Box, "c" | "h" | "yaw">): number {
  const axes = [a.yaw, a.yaw + Math.PI / 2, b.yaw, b.yaw + Math.PI / 2].map((t) => [Math.cos(t), Math.sin(t)]);
  const radius = (bx: Pick<Box, "h" | "yaw">, ax: number[]) =>
    bx.h[0] * Math.abs(Math.cos(bx.yaw) * ax[0] + Math.sin(bx.yaw) * ax[1]) +
    bx.h[1] * Math.abs(-Math.sin(bx.yaw) * ax[0] + Math.cos(bx.yaw) * ax[1]);
  let depth = Infinity;
  for (const ax of axes) {
    const d = Math.abs((b.c[0] - a.c[0]) * ax[0] + (b.c[1] - a.c[1]) * ax[1]);
    const o = radius(a, ax) + radius(b, ax) - d;
    if (o <= 0) return 0;
    depth = Math.min(depth, o);
  }
  return depth;
}

function zOverlap(a: Pick<Box, "c" | "h">, b: Pick<Box, "c" | "h">): number {
  return Math.min(a.c[2] + a.h[2], b.c[2] + b.h[2]) - Math.max(a.c[2] - a.h[2], b.c[2] - b.h[2]);
}

/** Along a box's own x (0) or y (1), from above. */
const axis = ({ yaw }: Box, i: number): [number, number] =>
  i ? [-Math.sin(yaw), Math.cos(yaw)] : [Math.cos(yaw), Math.sin(yaw)];

/** From where to where a line from `p` along `d` is in a box, from above; backwards: nowhere. */
function through(p: [number, number], d: [number, number], box: Box): [number, number] {
  let [from, to] = [-Infinity, Infinity];
  for (const i of [0, 1]) {
    const [nx, ny] = axis(box, i);
    const at = (p[0] - box.c[0]) * nx + (p[1] - box.c[1]) * ny;
    const by = d[0] * nx + d[1] * ny;
    if (Math.abs(by) < 1e-9 && Math.abs(at) < box.h[i] + 1e-9) continue; // between these two sides, however far it goes
    const ends = [-1, 1].map((side) => (side * box.h[i] - at) / by);
    [from, to] = [Math.max(from, Math.min(...ends)), Math.min(to, Math.max(...ends))];
  }
  return [from, to];
}

/** Whether a thing that overlaps a solid box is certainly in it, not only its bounding box: it touches every side of
 * that, so some of it is in each whole slice of it that the box holds. */
function surelyIn(it: Box, box: Box, tol: number): boolean {
  if (!box.solid || it.approx) return false;
  /** How far along its x and y the box holds it over its whole width. */
  const held = [0, 1].map((i) => {
    const [ox, oy] = axis(it, 1 - i).map((v) => v * it.h[1 - i]);
    const sides = [-1, 1].map((s) => through([it.c[0] + s * ox, it.c[1] + s * oy], axis(it, i), box));
    return Math.min(it.h[i], ...sides.map(([, to]) => to)) - Math.max(-it.h[i], ...sides.map(([from]) => from));
  });
  if (held.every((length, i) => length >= 2 * it.h[i] - tol)) return true; // all of it, from above
  const above = it.c[2] + it.h[2] - (box.c[2] + box.h[2]);
  const below = box.c[2] - box.h[2] - (it.c[2] - it.h[2]);
  return Math.max(above, below) <= tol && Math.max(...held) > tol;
}

const fmt = (x: number) => (Math.round(x * 1000) / 1000).toString();

/** A finding, and how bad it is (m): of a box with openings each piece that is left may have the same one. */
interface Found extends Diagnostic {
  by?: number;
}

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** The findings, most serious first; of several of the same about the same things the worst. */
function worst(found: Found[]): Diagnostic[] {
  const seen = new Set<string>();
  return [...found]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity] || (b.by ?? 0) - (a.by ?? 0))
    .filter(({ code, objects }) => {
      const about = [code === "inside" ? "overlap" : code, ...[...objects].sort()].join();
      return !seen.has(about) && seen.add(about);
    })
    .map(({ by: _by, ...finding }) => finding);
}

function checkUnknownSizes(
  boxes: Box[],
  objects: Record<string, WorldObject>,
  assets: Map<string, AssetInfo>,
  out: Found[],
): void {
  for (const b of boxes) {
    if (!b.approx || b.name.split("/").length !== 1 || b.c[2] < 0) continue;
    const o = objects[b.name];
    if (o?.file || (o?.asset && !assets.get(o.asset)?.bbox)) {
      out.push({
        severity: "info",
        code: "unknown_size",
        message: `${b.name}: its size is unknown (${o.file ? "a file:" : "an asset without bbox"}), so it is checked as 0.5 m: import it with fw-sim asset import to know it`,
        objects: [b.name],
      });
    }
  }
}

/** Whether `inner` is completely enclosed inside `outer` across footprint and height. */
function enclosedIn(inner: Box, outer: Box, tol: number): boolean {
  if (!outer.solid) return false;
  if (inner.c[2] - inner.h[2] < outer.c[2] - outer.h[2] - tol) return false;
  if (inner.c[2] + inner.h[2] > outer.c[2] + outer.h[2] + tol) return false;
  const held = [0, 1].map((i) => {
    const [ox, oy] = axis(inner, 1 - i).map((v) => v * inner.h[1 - i]);
    const sides = [-1, 1].map((s) => through([inner.c[0] + s * ox, inner.c[1] + s * oy], axis(inner, i), outer));
    return Math.min(inner.h[i], ...sides.map(([, to]) => to)) - Math.max(-inner.h[i], ...sides.map(([from]) => from));
  });
  return held.every((length, i) => length >= 2 * inner.h[i] - tol);
}

function checkPairwiseBoxes(
  boxes: Box[],
  objects: Record<string, WorldObject>,
  tol: number,
  rows: Set<string>,
  out: Found[],
): void {
  const parent = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));
  // the parts of one object (a group's children: a rack's posts and shelves) are meant to touch, those of an asset too
  const parts = (a: Box, b: Box) =>
    a.thing === b.thing || (parent(a.name) !== "" && parent(a.name) === parent(b.name) && !rows.has(parent(a.name)));
  /** What helps where the first is on a joint and does not say on what: with that it does not collide. */
  const hung = (it: Box, on: Box): string[] => {
    const [top] = it.name.split("/");
    return objects[top].joint && !objects[top].parent && on.fixed
      ? [`, or give ${top} parent: ${on.name} if its joint is on that`]
      : [];
  };

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const maxReach = a.h[0] + a.h[1] + b.h[0] + b.h[1];
      if (Math.abs(a.c[0] - b.c[0]) > maxReach || Math.abs(a.c[1] - b.c[1]) > maxReach) continue;
      const across = footprintOverlap(a, b);
      if (across <= 0) continue;
      if (!a.collides && !b.collides) {
        const flat = a.h[2] < 0.03 && b.h[2] < 0.03;
        const ta = a.c[2] + a.h[2];
        const tb = b.c[2] + b.h[2];
        if (flat && Math.abs(ta - tb) < 0.001 && across > tol) {
          out.push({
            severity: "warning",
            code: "z_fighting",
            message: `${a.name} and ${b.name}: flat, overlapping and their tops at the same height (${fmt(ta)} m): they flicker; raise one by a few mm (or give ground assets a layer)`,
            objects: [a.name, b.name],
          });
        }
        continue;
      }
      if (!a.collides || !b.collides || zOverlap(a, b) <= tol || across <= tol) continue;
      if (parts(a, b) || a.tree === b.tree) continue;
      // Static primitives meeting at a corner/seam (like walls) are tolerated, unless one is completely buried inside the other.
      if (a.shape && b.shape && a.fixed && b.fixed && !enclosedIn(a, b, tol) && !enclosedIn(b, a, tol)) continue;
      // which of them is to go elsewhere: what can move sooner than what is fixed, a model sooner than a shape
      const stays = (box: Box) => (box.fixed ? 2 : 0) + (box.shape ? 1 : 0);
      const [goes, other] = stays(a) <= stays(b) ? [a, b] : [b, a];
      for (const one of collidersOf(goes)) {
        for (const two of collidersOf(other)) {
          const [xy, z] = [footprintOverlap(one, two), zOverlap(one, two)];
          if (xy <= tol || z <= tol) continue;
          const by = Math.min(xy, z);
          const sure = [
            [one, two],
            [two, one],
          ].find(([inner, outer]) => surelyIn(inner, outer, tol));
          if (!sure) {
            const boxes = a.pieces.length + b.pieces.length ? "the boxes around what collides" : "their bounding boxes";
            const guessed = a.approx || b.approx ? "; a size is estimated" : "";
            out.push({
              severity: "warning",
              code: "overlap",
              message: `${a.name} and ${b.name} overlap by ${fmt(xy)} m across and ${fmt(z)} m in height (${boxes}${guessed})`,
              objects: [a.name, b.name],
              by,
            });
            continue;
          }
          const [inner, outer] = sure;
          const upright = inner.c[2] < outer.c[2] ? "lower" : "raise";
          const away =
            z < xy ? `${upright} it by ${fmt(by + 0.01)} m` : `move it ${fmt(by + 0.01)} m away (or turn it)`;
          const [parentToo = ""] = [...hung(inner, outer), ...hung(outer, inner)];
          out.push({
            severity: "error",
            code: "inside",
            message: `${inner.name} goes ${fmt(by)} m into ${outer.name}: ${away}${parentToo}`,
            objects: [inner.name, outer.name],
            by,
          });
        }
      }
    }
  }
}

function checkHeights(boxes: Box[], tol: number, out: Found[]): void {
  const near = Math.max(tol, 0.03);
  const bottom = (b: Box) => b.c[2] - b.h[2];
  const top = (b: Box) => b.c[2] + b.h[2];
  /** Whether `b` may stand on `s`: primitive boxes must collide to support anything;
   * asset models (like hollow racks/shelves) may support within their vertical span. */
  const holds = (s: Box, b: Box): boolean =>
    footprintOverlap(s, b) > tol &&
    (!s.shape || s.collides) &&
    bottom(b) >= bottom(s) - near &&
    bottom(b) <= top(s) + near;
  const lowest = (some: Box[]) => Math.min(...some.map(bottom));
  const things = new Map<string, Box[]>();
  for (const b of boxes) if (b.stands) things.set(b.thing, [...(things.get(b.thing) ?? []), b]);
  for (const [name, own] of things) {
    if (own.some((b) => b.approx)) continue;
    const base = lowest(own);
    const sunk = own.filter((b) => bottom(b) < -tol);
    const feet = own.filter((b) => bottom(b) <= base + near);
    if (sunk.length) {
      out.push({
        severity: "warning",
        code: "sunk",
        message: `${name}: its base is at z ${fmt(lowest(sunk))}, below the floor: set z to 0 (or placement: ground in its asset.yaml if it is flat ground)`,
        objects: [name],
      });
    } else if (base > tol && !boxes.some((s) => s.thing !== name && feet.some((b) => holds(s, b)))) {
      out.push({
        severity: "warning",
        code: "floating",
        message: `${name}: its base is at z ${fmt(base)} with nothing under it: set z to 0, or to the top of what it stands on`,
        objects: [name],
      });
    }
  }
}

function checkRobotSpawns(
  robots: World["robots"],
  boxes: Box[],
  tol: number,
  robotRadius: number,
  robotHeight: number,
  out: Found[],
): void {
  for (const [ns, r] of Object.entries(robots)) {
    const disc: Pick<Box, "c" | "h" | "yaw"> = {
      c: [r.position[0], r.position[1], r.position[2] + 0.05 + robotHeight / 2],
      h: [robotRadius, robotRadius, robotHeight / 2],
      yaw: 0,
    };
    for (const b of boxes.filter((it) => it.collides).flatMap(collidersOf)) {
      const xy = footprintOverlap(disc, b);
      if (xy > tol && zOverlap(disc, b) > tol) {
        out.push({
          severity: "error",
          code: "spawn_blocked",
          message: `robot ${ns} starts inside ${b.name} (at ${r.position.map(fmt).join(", ")}): move it ${fmt(xy + 0.05)} m clear`,
          objects: [ns, b.name],
          kinds: ["robot"], // the other is an object or a layout's: by its name
          by: xy,
        });
      }
    }
  }
}

/** Everything likely wrong with a world's layout, most serious first. */
export function lintWorld(w: Pick<World, "objects" | "robots">, assets: Map<string, AssetInfo>, opt: LintOptions = {}) {
  const tol = opt.tolerance ?? 0.02;
  const rr = opt.robotRadius ?? 0.35;
  const rh = opt.robotHeight ?? 0.6;
  const boxes = worldBoxes(w.objects, assets, opt.wholes);
  const out: Found[] = [];
  const rows = opt.rows ?? new Set<string>();

  checkUnknownSizes(boxes, w.objects, assets, out);
  checkPairwiseBoxes(boxes, w.objects, tol, rows, out);
  checkHeights(boxes, tol, out);
  checkRobotSpawns(w.robots, boxes, tol, rr, rh, out);

  return worst(out);
}

/** Which openings of a world, as world.yaml has them, go beyond what they are in: they are not given from its middle, or
 * it has become smaller. */
export function lintOpenings(w: Pick<World, "objects" | "layout">, tolerance = 0.02): Diagnostic[] {
  const out: Diagnostic[] = [];
  /** `from`, `to`: how far what they are in goes across, as their `at` is given. */
  const check = (path: string, openings: WorldObject["openings"], box: Vec3, [from, to]: Vec2, at: string): void => {
    for (const [name, opening] of Object.entries(openings ?? {})) {
      const { at: [x, y] = [0, 0], size } = opening;
      const up = box[faceOf(box, opening)[1]] / 2;
      const over = Math.max(from - (x - size[0] / 2), x + size[0] / 2 - to, Math.abs(y) + size[1] / 2 - up);
      if (over <= tolerance) continue;
      const message = `${path}/${name}: it goes ${fmt(over)} m beyond ${path}: its at is its middle, ${at}`;
      out.push({ severity: "warning", code: "outside", message, objects: [`${path}/${name}`] });
    }
  };
  const walk = (path: string, { box, group = {}, openings = {} }: WorldObject): void => {
    for (const [name, part] of Object.entries(group)) walk(`${path}/${name}`, part);
    for (const [name, opening] of box ? Object.entries(openings) : []) {
      const across = (box as Vec3)[faceOf(box as Vec3, opening)[0]] / 2;
      check(path, { [name]: opening }, box as Vec3, [-across, across], "from the middle of the box");
    }
  };
  for (const [name, o] of Object.entries(w.objects)) walk(name, o);
  for (const [name, e] of Object.entries(w.layout ?? {})) {
    const { path = [], closed, openings, object: { box } = {} } = "along" in e ? e.along : {};
    if (!box) continue;
    const length = stretchesOf(path, closed).at(-1)?.to ?? 0;
    check(
      name,
      openings,
      [Infinity, box[1], box[2]],
      [0, length],
      "m along the path and up from the middle of the box",
    );
  }
  return out;
}
