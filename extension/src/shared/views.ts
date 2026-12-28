// A view of world.yaml's as two points, where it is and what it looks at, in the frame that it is given in: its parent's,
// or that of the robot it follows. No vscode, no Node, no DOM.

import { VIEW_ASPECT } from "./constants";
import {
  about,
  add,
  HERE,
  minus,
  type Pose,
  type Quat,
  quatOf,
  relative,
  rotate,
  roundVec,
  times,
  turnOf,
} from "./pose";
import type { FixedView, FollowView, Vec3, WorldView } from "./types";

/** What a thing goes with: an object or a layout entry, or a part of one ("door/leaf"); a view also with a robot. */
export type Holder = { parent: string } | { follow: string };

/** What an entry of world.yaml's goes with; undefined: nothing. */
export function holderOf(entry: object | undefined): Holder | undefined {
  const { parent, follow } = (entry ?? {}) as { parent?: string; follow?: string };
  return parent ? { parent } : follow ? { follow } : undefined;
}

/** What that is called: "door/leaf", "robot r1"; "": nothing. */
export const holderName = (to: Holder | undefined): string =>
  !to ? "" : "follow" in to ? `robot ${to.follow}` : to.parent;

/** What says where a view is, and how it is turned. */
type Sighted = Pick<FixedView, "position" | "look_at" | "up"> | Pick<FollowView, "offset" | "look_at" | "up">;

/** Where it is, and what it looks at. */
export const pointsOf = (v: Sighted): [eye: Vec3, target: Vec3] => ["offset" in v ? v.offset : v.position, v.look_at];

export const withPoints = (v: WorldView, eye: Vec3, look_at: Vec3): WorldView =>
  "follow" in v ? { ...v, offset: eye, look_at } : { ...v, position: eye, look_at };

/** The view as one that goes with something else, or with nothing: its points stay as they are, in the frame of that. */
export function goingWith(v: WorldView, to?: Holder): WorldView {
  const [eye, look_at] = pointsOf(v);
  const same = { look_at, fov: v.fov, ...(v.up ? { up: v.up } : {}), ...(v.locked ? { locked: true } : {}) };
  if (to && "follow" in to) {
    const how = "follow" in v ? { mode: v.mode, smooth: v.smooth } : ({ mode: "yaw", smooth: 0 } as const);
    return { ...to, mode: how.mode, offset: eye, ...same, smooth: how.smooth } satisfies FollowView;
  }
  const free = "free" in v && v.free ? { free: true } : {};
  return { position: eye, ...same, ...free, ...to } satisfies FixedView;
}

const X: Vec3 = [1, 0, 0];
const DEGREES = 180 / Math.PI;
const ALONG = 1e-3; // the sine of the angle by which what is up in a picture has to differ from the line of sight, at least

/** Which way a view looks in its frame, in degrees: up from level, round from the x axis, and how far its picture is
 * turned about the line of sight; and how far (m) what it looks at is. */
export interface Aim {
  up: number;
  yaw: number;
  roll: number;
  distance: number;
}

const wayOf = ([eye, target]: [Vec3, Vec3]): Vec3 => minus(target, eye);
const isAlong = (way: Vec3, v: Vec3): boolean => {
  const { p: beside } = relative({ p: HERE.p, q: levelTo(way) }, { p: v, q: HERE.q });
  return Math.hypot(beside[1], beside[2]) < ALONG * Math.hypot(...v);
};
/** The turn that takes x to a way, y staying level. */
const levelTo = ([x, y, z]: Vec3): Quat =>
  quatOf({ rotation: [0, -Math.atan2(z, Math.hypot(x, y)) * DEGREES, Math.atan2(y, x) * DEGREES] });

/** The turn that takes x to a way and z to what is up in a picture then: `up`, or x of its frame where that is along the
 * way (Python's safe_look). */
function turnTo(way: Vec3, up: Vec3 = [0, 0, 1]): Quat {
  const level = levelTo(way);
  const over = [up, X].find((it) => !isAlong(way, it)) ?? [0, 1, 0];
  const [, left, above] = relative({ p: HERE.p, q: level }, { p: over, q: HERE.q }).p;
  return times(level, about(X, Math.atan2(-left, above) * DEGREES));
}

/** Where a view is in its frame, turned as its picture is: x goes to what it looks at, z is up in the picture. */
export function poseOfView(v: Sighted): Pose {
  const points = pointsOf(v);
  const way = wayOf(points);
  return { p: points[0], q: turnTo(way.some(Boolean) ? way : X, v.up) };
}

export function aimOf(v: WorldView): Aim {
  const turn = turnOf(poseOfView(v).q, 9);
  const [roll, down, yaw] = "rotation" in turn ? turn.rotation : [0, 0, turn.yaw];
  return { up: -down || 0, yaw, roll, distance: Math.hypot(...wayOf(pointsOf(v))) };
}

/** The view somewhere else in its frame, turned as that pose is. It looks at `target`, which is ahead there, or as far
 * ahead as it did. What is up in its picture is said only where it would not be so by itself. */
export function posed(v: WorldView, { p, q }: Pose, decimals: number, target?: Vec3): WorldView {
  const ahead: Vec3 = [Math.hypot(...wayOf(pointsOf(v))) || 1, 0, 0];
  const looks = target ?? add(p, rotate(q, ahead));
  const { up, ...rest } = withPoints(v, roundVec(p, decimals), roundVec(looks, decimals));
  const isSo = (said?: Vec3) => sameTurn(turnTo(rotate(q, X), said), q);
  if (isSo()) return rest;
  return { ...rest, up: up && isSo(up) ? up : roundVec(rotate(q, [0, 0, 1]), Math.max(decimals, 4)) };
}

/** Whether two turns are one, to a hundredth of a degree. */
const sameTurn = (a: Quat, b: Quat): boolean => Math.abs(a.reduce((sum, v, i) => sum + v * b[i], 0)) > 1 - 4e-9;

/** The corners of what it sees as far off as what it looks at, one after the other, for such a pose. */
export function pictureOf(v: WorldView): Vec3[] {
  const distance = Math.hypot(...wayOf(pointsOf(v))) || 1;
  const wide = distance * Math.tan(v.fov / 2 / DEGREES);
  const high = wide / VIEW_ASPECT;
  return [
    [distance, wide, high],
    [distance, -wide, high],
    [distance, -wide, -high],
    [distance, wide, -high],
  ];
}
