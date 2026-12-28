// Where things are: positions with rotations, and one in the frame of another. No vscode, no Node.

import { roundNum } from "./format";
import type { Vec3 } from "./types";

export type Quat = [number, number, number, number]; // x, y, z, w
export interface Pose {
  p: Vec3;
  q: Quat;
}
/** A rotation as world.yaml says it: degrees about x, then y, then z, or about z alone. */
export interface Turn {
  yaw?: number;
  rotation?: Vec3;
}

export const HERE: Pose = { p: [0, 0, 0], q: [0, 0, 0, 1] };
const RAD = Math.PI / 180;

export function times(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function about(axis: Vec3, degrees: number): Quat {
  const s = Math.sin((degrees * RAD) / 2) / (Math.hypot(...axis) || 1);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos((degrees * RAD) / 2)];
}

const back = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

export function rotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z] = times(times(q, [...v, 0]), back(q));
  return [x, y, z];
}

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const longer = (a: Vec3, by: number): Vec3 => [a[0] * by, a[1] * by, a[2] * by];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const unit = (a: Vec3): Vec3 => longer(a, 1 / (Math.hypot(...a) || 1));

/** `pose`, given in `frame`, in what `frame` is given in. */
export const compose = (frame: Pose, pose: Pose): Pose => ({
  p: add(frame.p, rotate(frame.q, pose.p)),
  q: times(frame.q, pose.q),
});

/** The other way round: `pose` in `frame`, both given in the same. */
export function relative(frame: Pose, pose: Pose): Pose {
  const q = back(frame.q);
  const [x, y, z] = frame.p;
  return { p: rotate(q, add(pose.p, [-x, -y, -z])), q: times(q, pose.q) };
}

/** Whether two rotations are one (accounting for quaternion double-cover q === -q). */
export const sameTurn = (a: Quat, b: Quat): boolean =>
  Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]) > 1 - 1e-12;

/** Whether two poses are one, but for what computing them makes. */
export const samePose = (a: Pose, b: Pose): boolean =>
  a.p.every((v, i) => Math.abs(v - b.p[i]) < 1e-9) && sameTurn(a.q, b.q);

export function quatOf(turn: Turn): Quat {
  const [x, y, z] = turn.rotation ?? [0, 0, turn.yaw ?? 0];
  return times(about([0, 0, 1], z), times(about([0, 1, 0], y), about([1, 0, 0], x)));
}

export const poseOf = (o: Turn & { position: Vec3 }): Pose => ({ p: o.position, q: quatOf(o) });

/** Which way it faces, in degrees: its turn about the vertical. */
export const headingOf = (turn: Turn): number => (turn.rotation ? turn.rotation[2] : (turn.yaw ?? 0));

/** The same place and heading, upright: how a robot starts, whatever it stands on. */
export const upright = ({ p, q }: Pose): Pose => ({ p, q: about([0, 0, 1], headingOf(turnOf(q, 9))) });

/** The yaw in `frame`, however that leans, of what faces `heading` in the world. */
export function yawIn(frame: Pose, heading: number): number {
  const [x, y] = [Math.cos(heading * RAD), Math.sin(heading * RAD)];
  const up = rotate(frame.q, [0, 0, 1]);
  if (Math.abs(up[2]) < 1e-6) {
    // frame's local Z is horizontal: project heading directly into the frame's XY plane
    const [a, b] = rotate(back(frame.q), [x, y, 0]);
    return Math.hypot(a, b) > 1e-9 ? Math.atan2(b, a) / RAD : heading;
  }
  // of all that is over or under that way the one in the frame's own plane
  const [a, b] = rotate(back(frame.q), [x, y, -(x * up[0] + y * up[1]) / up[2]]);
  return Math.atan2(b, a) / RAD;
}

/** What world.yaml says for a rotation, to `decimals` of a degree: a yaw for as long as it stands upright. */
export function turnOf([x, y, z, w]: Quat, decimals: number): { yaw: number } | { rotation: Vec3 } {
  const angle = (a: number, b: number) => roundNum(Math.atan2(a, b) / RAD, decimals);
  const whole = (deg: number) => (deg === -180 ? 180 : deg);
  // of the rotation's matrix: the x axis' height, and what it is of the other two
  const down = 2 * (x * z - w * y);
  const yaw = whole(angle(2 * (x * y + w * z), 1 - 2 * (y * y + z * z)));
  if (Math.abs(down) > 1 - 1e-9) {
    // the x axis straight up or down: a roll and a yaw are the same turn there
    return { rotation: [0, down < 0 ? 90 : -90, whole(angle(-2 * (x * y - w * z), 1 - 2 * (x * x + z * z)))] };
  }
  const roll = angle(2 * (y * z + w * x), 1 - 2 * (x * x + y * y));
  const pitch = roundNum(Math.asin(-down) / RAD, decimals);
  return roll === 0 && pitch === 0 ? { yaw } : { rotation: [roll, pitch, yaw] };
}

export const roundVec = (v: Vec3, decimals: number): Vec3 => [
  roundNum(v[0], decimals),
  roundNum(v[1], decimals),
  roundNum(v[2], decimals),
];
