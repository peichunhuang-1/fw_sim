// Paths of straight stretches, seen from above: what stands along one, and how what fills one closes its corners.

import type { Vec2 } from "./types";

/** A straight stretch of a path. */
export interface Stretch {
  /** m along the path */
  from: number;
  to: number;
  /** where it starts */
  at: Vec2;
  heading: number; // rad
  /** how far the path turns left where the stretch starts and where it ends (rad); undefined: the path has an end there */
  turns: [number | undefined, number | undefined];
}

/** The stretches of a path; a point that is the same as the one before it makes none. */
export function stretchesOf(path: Vec2[], closed = false): Stretch[] {
  const points = closed ? [...path, path[0]] : path;
  let from = 0;
  const all: Stretch[] = [];
  for (let i = 1; i < points.length; i++) {
    const [at, [x, y]] = [points[i - 1], points[i]];
    const [dx, dy] = [x - at[0], y - at[1]];
    const to = from + Math.hypot(dx, dy);
    if (to - from < 1e-9) continue;
    all.push({ from, to, at, heading: Math.atan2(dy, dx), turns: [undefined, undefined] });
    from = to;
  }
  all.forEach((next, i) => {
    const before = all.at(i - 1) as Stretch;
    if (i === 0 && !closed) return;
    const by = next.heading - before.heading;
    before.turns[1] = next.turns[0] = Math.atan2(Math.sin(by), Math.cos(by));
  });
  return all;
}

/** The point `d` m along the path, on a stretch of it, `left` m to the left of that. */
export function pointOn({ from, at, heading }: Stretch, d: number, left = 0): Vec2 {
  const [c, s] = [Math.cos(heading), Math.sin(heading)];
  return [at[0] + (d - from) * c - left * s, at[1] + (d - from) * s + left * c];
}

/** The stretch `d` m along a path; before its start the first one, and beyond its end the last. */
export const wayAt = (ways: Stretch[], d: number): Stretch | undefined => ways.find(({ to }) => d <= to) ?? ways.at(-1);

/** How far along a path the point next to `p` is, of all that are `left` m to its left. */
export function nearestOn(ways: Stretch[], [x, y]: Vec2, left = 0): number {
  let best = { d: 0, off: Infinity };
  for (const way of ways) {
    const along = (x - way.at[0]) * Math.cos(way.heading) + (y - way.at[1]) * Math.sin(way.heading);
    const d = Math.min(Math.max(way.from + along, way.from), way.to);
    const [px, py] = pointOn(way, d, left);
    const off = Math.hypot(x - px, y - py);
    if (off < best.off - 1e-9) best = { d, off };
  }
  return best.d;
}

const SHARP = (175 * Math.PI) / 180; // a path that turns by more goes back the way it came: that is no corner

/** How much longer (m) what reaches from `low` to `high` to the left of a path is made where that turns left by `turn`
 * (rad), so that it and the next one close the corner: to where their outer sides meet, but never out of the other. */
export function mitre(turn: number, low: number, high: number): number {
  if (turn < 0) return mitre(-turn, -high, -low);
  if (turn > SHARP) return 0;
  return -low * Math.tan(turn / 2) + (turn > Math.PI / 2 ? (high - low) / Math.tan(turn) : 0);
}
