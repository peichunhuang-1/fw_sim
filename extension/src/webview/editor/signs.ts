// The signs of what has no shape in world.yaml: a robot, whose model is not drawn here, and a view, which nobody sees in
// the world. As from above, their front to the right; in 3D they are as thick as they say.

import type { ThingKind } from "../../shared/webview_protocol";
import type { Point } from "./labels";

export interface Sign {
  /** How far it goes from its middle (m), from wherever it is seen, as all else: what is drawn goes 1. */
  size: number;
  /** From where to where up from its middle, drawn like the above. */
  thick: [from: number, to: number];
  /** It stands for what is no part of the world: a view does not see it. */
  unseen?: boolean;
  outline: Point[];
  /** What is drawn on that. */
  mark: Point[];
  fill: string;
  ink: string;
  /** The id of the grip that a press on it takes when nothing else is selected; where that is not there all of it goes. */
  grip?: string;
}

const CIRCLE = Array.from({ length: 48 }, (_, i): Point => {
  const angle = (i * Math.PI) / 24;
  return [Math.cos(angle), Math.sin(angle)];
});
/** One half of an outline that is the same on both sides of its way. */
const both = (half: Point[]): Point[] => [...half, ...half.map(([x, y]): Point => [x, -y]).reverse()];

export const SIGNS: { readonly [K in ThingKind]?: Sign } = {
  robot: {
    size: 0.3,
    thick: [0, 0.8], // it stands on its origin
    outline: CIRCLE,
    mark: both([[0.8, 0], [-0.45, 0.48], [-0.2, 0]]), // prettier-ignore
    fill: "#f09436",
    ink: "#1a120a",
  },
  // a camera: its lens is to the front
  view: {
    size: 0.25,
    thick: [-0.4, 0.4],
    unseen: true,
    outline: both([[1, 0.62], [0.3, 0.22], [0.3, 0.55], [-1, 0.55]]), // prettier-ignore
    mark: both([[0.86, 0.36], [0.44, 0.12]]), // prettier-ignore
    fill: "#b69cf5",
    ink: "#1d1333",
    grip: "eye",
  },
};
