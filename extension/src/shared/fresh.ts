// What a list or a map of an entry gets one more of: put where there is room for it, and as large as fits there.

import { roundNum } from "./format";
import { faceOf, type Rect, THROUGH } from "./openings";
import type { AlongSpec, DoorSpec, Opening, RoomSpec, Vec2, WorldJoint, WorldObject } from "./types";
import { stretchesOf } from "./ways";

const cm = (v: number): number => roundNum(v, 2);
const SMALLEST = 0.1; // m: where there is no room at all it is there to be seen, and to be put elsewhere

/** The longest stretch between two ends that nothing is on. */
export function freeStretch([from, to]: Vec2, taken: Vec2[]): Vec2 {
  let [at, best]: [number, Vec2] = [from, [from, from]];
  for (const [low, high] of [...[...taken].sort((a, b) => a[0] - b[0]), [to, to]]) {
    if (Math.min(low, to) - at > best[1] - best[0]) best = [at, Math.min(low, to)];
    at = Math.max(at, high);
  }
  return best;
}

/** Of a stretch as much as a door needs, in its middle. */
const doorIn = ([from, to]: Vec2): { at: number; width: number } => {
  return { at: cm((from + to) / 2), width: Math.max(cm(Math.min(0.9, (to - from) * 0.8)), SMALLEST) };
};
const doorHeight = (room: number): number => Math.max(cm(Math.min(2.1, room * 0.85)), SMALLEST);

/** An opening in the longest free stretch of a face; `stands`: up is up there, and it goes down to the foot. */
function openingIn([across, up]: Rect, taken: Vec2[], stands: boolean): Opening {
  const { at, width } = doorIn(freeStretch(across, taken));
  const [low, high] = up;
  const height = stands ? doorHeight(high - low) : doorIn(up).width;
  return { at: [at, stands ? cm(low + height / 2) : 0], size: [width, height] };
}

const across = ({ at = [0, 0], size }: Opening): Vec2 => [at[0] - size[0] / 2, at[0] + size[0] / 2];

/** One more opening in a box, through where that is the thinnest. */
export function openingInBox({ box = [1, 1, 1], openings = {} }: WorldObject): Opening {
  const [a, up, through] = faceOf(box);
  const same = Object.values(openings).filter((it) => faceOf(box, it)[2] === through);
  const face = [a, up].map((axis): Vec2 => [-box[axis] / 2, box[axis] / 2]) as Rect;
  return openingIn(face, same.map(across), THROUGH[up] === "z");
}

/** One more opening along a path that is filled: over none of its corners. */
export function openingAlong({ path, closed, object, openings = {}, skip = [] }: AlongSpec): Opening {
  const [, y, z] = object?.box ?? [1, 1, 1];
  const up = faceOf([Infinity, y, z])[1];
  const ways = stretchesOf(path, closed);
  const corners = ways.map(({ from }): Vec2 => [from, from]);
  const half = [0, y, z][up] / 2;
  const face: Rect = [
    [0, ways.at(-1)?.to ?? 0],
    [-half, half],
  ];
  return openingIn(face, [...corners, ...skip, ...Object.values(openings).map(across)], THROUGH[up] === "z");
}

/** One more door in a room, in the wall that has the most room for it. */
export function doorInRoom({ size, height, doors = [] }: RoomSpec): DoorSpec {
  const free = (["s", "n", "e", "w"] as const).map((wall) => {
    const half = size[wall === "n" || wall === "s" ? 0 : 1] / 2;
    const taken = doors.filter((it) => it.wall === wall).map((it): Vec2 => across({ at: [it.at, 0], size: [it.width, 0] })); // prettier-ignore
    const [from, to] = freeStretch([-half, half], taken);
    return { wall, from, to };
  });
  const { wall, from, to } = free.reduce((best, it) => (it.to - it.from > best.to - best.from + 1e-9 ? it : best));
  return { wall, ...doorIn([from, to]), height: doorHeight(height) };
}

/** The next point of a path: a metre further on, or, of a closed one, in the middle of its way back. */
export function pointAfter({ path, closed }: AlongSpec): Vec2 {
  const [last, before, first] = [path[path.length - 1], path[path.length - 2] ?? [0, 0], path[0]];
  if (closed) return [cm((last[0] + first[0]) / 2), cm((last[1] + first[1]) / 2)];
  const [dx, dy] = [last[0] - before[0], last[1] - before[1]];
  const length = Math.hypot(dx, dy) || 1;
  return [cm(last[0] + dx / length), cm(last[1] + dy / length)];
}

/** One more gap along a path: a metre in the middle of the longest stretch without one. */
export function gapAlong(path: Vec2[], closed: boolean | undefined, skip: Vec2[] = []): Vec2 {
  const [from, to] = freeStretch([0, stretchesOf(path, closed).at(-1)?.to ?? 0], skip);
  const half = Math.min(1, (to - from) / 2) / 2;
  return [cm((from + to) / 2 - half), cm((from + to) / 2 + half)];
}

/** What a thing first moves by: its pivot is where its middle is, until that is put elsewhere. */
export const firstJoint = (): WorldJoint => ({ type: "hinge", range: [0, 90] });
