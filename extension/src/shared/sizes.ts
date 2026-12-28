// How large an object is made. No vscode, no Node.

import { roundNum } from "./format";
import type { Vec3, WorldObject } from "./types";

const fine = (v: number): number => Math.max(roundNum(v, 4), 0.0001);

/** An object made larger along its own x, y and z by factors: a shape by the numbers that world.yaml gives it, a model or
 * a group by its scale. What is round stays round: the first factor that is not 1 is for all of it. Its joint stays where
 * it is in it. */
export function sizedBy(o: WorldObject, by: Vec3): WorldObject {
  const { box, plane, cylinder, sphere, joint } = o;
  const round = (some: number[]): number => some.find((f) => f !== 1) ?? 1;
  const [x, y, z] = by;
  const [across, all] = [round([x, y]), round(by)];
  const hung = (f: Vec3): Partial<WorldObject> =>
    joint?.at ? { joint: { ...joint, at: joint.at.map((v, i) => roundNum(v * f[i], 4)) as Vec3 } } : {};
  if (box) return { ...o, box: box.map((v, i) => fine(v * by[i])) as Vec3, ...hung(by) };
  if (plane) return { ...o, plane: [fine(plane[0] * x), fine(plane[1] * y)], ...hung(by) };
  if (cylinder) {
    const { radius, height } = cylinder;
    return {
      ...o,
      cylinder: { radius: fine(radius * across), height: fine(height * z) },
      ...hung([across, across, z]),
    };
  }
  if (sphere) return { ...o, sphere: { radius: fine(sphere.radius * all) }, ...hung([all, all, all]) };
  return { ...o, scale: (o.scale ?? [1, 1, 1]).map((v, i) => fine(v * by[i])) as Vec3 }; // the joint with it
}
