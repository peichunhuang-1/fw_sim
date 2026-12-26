// Where the mouse takes a free view: round what it looks at, aside, and nearer or farther; in the frame that the view is
// given in, and what is up in its picture stays that. No DOM.

import { about, add, dot, longer, minus, type Pose, rotate, times, unit } from "../../shared/pose";
import type { FixedView, Vec3 } from "../../shared/types";
import { poseOfView } from "../../shared/views";

export interface FreeView extends Pick<FixedView, "position" | "look_at" | "fov"> {
  up: Vec3;
}

const DEGREES = 180 / Math.PI;
const PER_PX = 0.005 * DEGREES;
const STEEPEST = 1.5 * DEGREES; // over or under level: from straight above or below nothing would say what is up
const [NEAREST, FARTHEST] = [0.1, 500]; // m

const clamp = (v: number, low: number, high: number): number => Math.max(low, Math.min(v, high));
const [ahead, left, above] = [
  ({ q }: Pose): Vec3 => rotate(q, [1, 0, 0]),
  ({ q }: Pose): Vec3 => rotate(q, [0, 1, 0]),
  ({ q }: Pose): Vec3 => rotate(q, [0, 0, 1]),
];
const distance = (view: FreeView): number => Math.hypot(...minus(view.position, view.look_at)) || 1;

/** Round what it looks at, about what is up; and over it, or under. */
export function orbited(view: FreeView, dx: number, dy: number): FreeView {
  const pose = poseOfView(view);
  const over = Math.asin(clamp(-dot(ahead(pose), unit(view.up)), -1, 1)) * DEGREES;
  const by = clamp(over + dy * PER_PX, -STEEPEST, STEEPEST) - over;
  const turn = times(about(view.up, -dx * PER_PX), about(left(pose), by));
  return { ...view, position: add(view.look_at, rotate(turn, minus(view.position, view.look_at))) };
}

/** Aside, so that what it looks at stays under the pointer; `width`: of the picture, in pixels. */
export function panned(view: FreeView, dx: number, dy: number, width: number): FreeView {
  const pose = poseOfView(view);
  const perPx = (2 * distance(view) * Math.tan(view.fov / 2 / DEGREES)) / Math.max(1, width);
  const by = add(longer(left(pose), dx * perPx), longer(above(pose), dy * perPx));
  return { ...view, position: add(view.position, by), look_at: add(view.look_at, by) };
}

export function zoomed(view: FreeView, wheel: number): FreeView {
  const now = distance(view);
  const by = clamp(now * Math.exp(wheel * 0.001), NEAREST, FARTHEST) / now;
  return { ...view, position: add(view.look_at, longer(minus(view.position, view.look_at), by)) };
}
