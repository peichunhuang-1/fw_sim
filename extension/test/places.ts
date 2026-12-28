// Where the things of a world are, by what its world.yaml says: what the random use of the World Editor
// (test/ui/explore.ts) checks each edit against, that all it is not about stays where it was.

import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assetInfos } from "../src/assets/store";
import { sceneOf } from "../src/editor/editor_model";
import { SceneTree } from "../src/editor/scene_tree";
import { compose, HERE, type Pose } from "../src/shared/pose";
import type { WorldView } from "../src/shared/types";
import { holderOf, pointsOf, poseOfView } from "../src/shared/views";
import { asHolder, type ThingRef } from "../src/shared/webview_protocol";
import { parseWorld } from "../src/world/io";

export type Places = Map<string, { at: Pose[]; children: (ThingRef & { inPart: boolean })[] }>;

export const nameOf = ({ kind, name }: ThingRef): string => `${kind} ${name}`;

/** Where the things of a world are, how a view is turned and what it looks at, and what goes with each; one that
 * follows a robot that is not there is nowhere. A world.yaml is read with no global libraries. */
export function placesOf(text: string, file: string): Places {
  const w = parseWorld(text, file);
  const tree = new SceneTree(sceneOf(w), assetInfos(w.folder, path.join(w.folder, "no-global-libraries")));
  const frames = tree.frames();
  const placeOf = (ref: ThingRef): Pose[] => {
    const frame = tree.frameOf(ref, frames);
    if (!frame) return [];
    if (ref.kind !== "view") return [tree.pose(ref, frames)!];
    // how it is turned, which its frame's turn is part of, and the point it looks at, which has no turn of its own
    const view = tree.entry(ref) as WorldView;
    return [compose(frame, poseOfView(view)), { p: compose(frame, { p: pointsOf(view)[1], q: HERE.q }).p, q: HERE.q }];
  };
  const childrenOf = (ref: ThingRef) =>
    tree.children(ref).map((it) => ({ ...it, inPart: !isDeepStrictEqual(holderOf(tree.entry(it)), asHolder(ref)) }));
  return new Map(tree.all().map((ref) => [nameOf(ref), { at: placeOf(ref), children: childrenOf(ref) }]));
}

/** How far (m) the first pose of it that is not where it was, to 2 mm, or not turned as it was, is from there, and how
 * alike the turns are (1 is one turn); none, where all stayed. */
export function movedBy(was: Pose[], is: Pose[]): { off: number; dot: number } | undefined {
  for (let i = 0; i < was.length; i++) {
    const off = Math.hypot(...was[i].p.map((v, axis) => v - (is[i]?.p[axis] ?? NaN)));
    const dot = Math.abs(was[i].q.reduce((sum, v, axis) => sum + v * (is[i]?.q[axis] ?? NaN), 0));
    if (!(off <= 2e-3) || !(dot >= 1 - 1e-3)) return { off, dot };
  }
  return undefined;
}
