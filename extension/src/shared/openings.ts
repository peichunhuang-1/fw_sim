// A box with openings: doors and windows in a wall, a stairwell in a floor, a hole for cables in a table. What is left of
// it are boxes: no simulator needs to know of openings.

import { roundNum } from "./format";
import type { Opening, Vec2, Vec3 } from "./types";

/** From where to where it goes, across and up. */
export type Rect = [across: Vec2, up: Vec2];
type Axis = 0 | 1 | 2;
/** A box in the frame of another: its middle and its size. */
export interface Piece {
  at: Vec3;
  size: Vec3;
}

export const THROUGH = ["x", "y", "z"] as const;
const THIN = 1e-6; // m: less than that is nothing
const um = (v: number): number => roundNum(v, 6);

/** What is left of a rectangle with others cut out of it, as rectangles: from one edge of a cut to the next, and in each of
 * those from below up. */
export function cut([across, up]: Rect, holes: Rect[]): Rect[] {
  const cuts = holes.filter(
    ([[left, right], [low, high]]) =>
      Math.min(right, across[1]) - Math.max(left, across[0]) > THIN &&
      Math.min(high, up[1]) - Math.max(low, up[0]) > THIN,
  );
  const within = cuts.flatMap(([edges]) => edges).filter((x) => x > across[0] && x < across[1]);
  const edges = [across[0], ...within.sort((a, b) => a - b), across[1]];
  return edges.slice(1).flatMap((to, i): Rect[] => {
    const from = edges[i];
    if (to - from <= THIN) return [];
    const middle = (from + to) / 2;
    const over = cuts.filter(([[left, right]]) => left < middle && right > middle).map(([, heights]) => heights);
    const left: Rect[] = [];
    let low = up[0];
    for (const [bottom, top] of [...over.sort((a, b) => a[0] - b[0]), [up[1], up[1]]]) {
      if (bottom - low > THIN)
        left.push([
          [from, to],
          [low, bottom],
        ]);
      low = Math.max(low, top);
    }
    return left;
  });
}

/** The two axes of a box that an opening is given along, and the one it goes through: unless it says so itself, the box is
 * the thinnest along that, and of equal ones it is the first. */
export function faceOf(box: Vec3, { through }: Pick<Opening, "through"> = {}): [across: Axis, up: Axis, through: Axis] {
  const by = through ? THROUGH.indexOf(through) : box.indexOf(Math.min(...box));
  const [across, up] = ([0, 1, 2] as const).filter((axis) => axis !== by);
  return [across, up, by as Axis];
}

/** What an opening takes out of a box, in the frame of that. */
export function voidOf(box: Vec3, opening: Opening): Piece {
  const [across, up, through] = faceOf(box, opening);
  const { at: middle = [0, 0], size } = opening;
  const out: Piece = { at: [0, 0, 0], size: [0, 0, 0] };
  [out.at[across], out.at[up]] = middle;
  [out.size[across], out.size[up], out.size[through]] = [...size, box[through]];
  return out;
}

/** From where to where a piece goes along an axis. */
const span = ({ at, size }: Piece, axis: Axis): Vec2 => [at[axis] - size[axis] / 2, at[axis] + size[axis] / 2];

/** The boxes that are left of one with openings, in its frame. */
export function piecesOf(box: Vec3, openings: Record<string, Opening>): Piece[] {
  let left: Piece[] = [{ at: [0, 0, 0], size: box }];
  for (const way of [0, 1, 2] as const) {
    const some = Object.values(openings).filter((opening) => faceOf(box, opening)[2] === way);
    if (!some.length) continue;
    const [across, up] = faceOf(box, some[0]);
    const holes = some.map((opening) => voidOf(box, opening)).map((it): Rect => [span(it, across), span(it, up)]);
    left = left.flatMap((piece) =>
      cut([span(piece, across), span(piece, up)], holes).map((rect) => {
        const out: Piece = { at: [...piece.at], size: [...piece.size] };
        for (const [i, axis] of [across, up].entries()) {
          const [from, to] = rect[i];
          out.at[axis] = um((from + to) / 2);
          out.size[axis] = um(to - from);
        }
        return out;
      }),
    );
  }
  return left;
}
