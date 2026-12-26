// The grips of what is selected, on the plan (shared/handles.ts says what they are and what they do): how they look, and
// for which of them there is room as it is seen now.

import Konva from "konva/lib/Core.js";
import type { Shape } from "konva/lib/Shape.js";
import { Circle } from "konva/lib/shapes/Circle.js";
import { Line } from "konva/lib/shapes/Line.js";
import { Rect } from "konva/lib/shapes/Rect.js";
import { type Grip, type Grips, reach, type Sight } from "../../shared/handles";
import { headingOf as turnedBy, type Pose, turnOf } from "../../shared/pose";
import type { Vec3 } from "../../shared/types";
import type { Point } from "./labels";
import type { CanvasTheme } from "./state";

const SIZE = 9; // px, of a grip that is a square; the others are as large as they look beside it
/** How large what it belongs to must be to be seen with it (px): else that itself could not be taken any more. */
const ROOM: Record<Grip["look"], number> = { side: 40, corner: 16, angle: 24, point: 0, more: 60 };
const APART = 12; // px, from one grip to the next: of two that are closer the first is there
export const GAP = 16; // px, between those that are put beside each other
/** The pointer over what goes along a way, by where that points: every 45 degrees from the world's x to its y. */
const CURSORS = ["ew-resize", "nesw-resize", "ns-resize", "nwse-resize"];

/** The line of sight of the plan at a point of the world. */
export const above = ([x, y]: Point): Sight => ({ from: [x, y, 0], way: [0, 0, -1] });

/** The ways of a grip that are seen from above. */
const seenWays = ({ at, ways }: Grip): Vec3[] => ways.filter((way) => reach({ at, ways: [way] }, above([0, 0])));

/** Where it goes, as degrees from the world's x to its y; undefined: anywhere on the plan. */
function headingOf(grip: Grip): number | undefined {
  const seen = grip.look === "angle" ? grip.ways.slice(-1) : seenWays(grip);
  if (seen.length > 1 && grip.look !== "corner") return undefined;
  const [x, y] = [0, 1].map((i) => seen.reduce((sum, way) => sum + way[i], 0));
  return (Math.atan2(y, x) * 180) / Math.PI;
}

export function cursorOf(grip: Grip): string {
  const heading = headingOf(grip);
  return heading === undefined ? "move" : CURSORS[(Math.round(heading / 45) + 8) % 4];
}

/** The id of a grip while it is pulled: a point that was not there yet is one then. */
const pulledId = (id: string): string => id.replace(/ more$/, "");

export class GripsOnPlan {
  readonly group = new Konva.Group();
  private readonly byNode = new Map<Shape, Grip>();
  /** The one that is pulled: it is always there. */
  pulled: Grip | undefined;

  /** Shows those of what is selected now, with so many pixels to the metre. */
  show({ grips, lines }: Grips, ppm: number, theme: CanvasTheme): void {
    this.group.setAttrs({ x: 0, y: 0, rotation: 0 });
    this.group.destroyChildren();
    this.byNode.clear();
    for (const points of lines) {
      const style = { stroke: theme.selectionSoft, strokeWidth: 1, dash: [4, 3], strokeScaleEnabled: false };
      this.group.add(new Line({ points: points.flatMap(([x, y]) => [x, -y]), ...style, listening: false }));
    }
    const { pulled } = this;
    const isPulled = (grip: Grip): boolean => !!pulled && grip.id === pulledId(pulled.id);
    for (const grip of [...grips.filter(isPulled), ...grips.filter((it) => !isPulled(it))]) {
      const [x, y] = grip.at;
      if (!isPulled(grip)) {
        if (grip.room * ppm < ROOM[grip.look] || !reach(grip, above([x, y]))) continue;
        if (!this.isFree([x, y], ppm)) continue;
      }
      const node = nodeOf(grip, theme);
      node.setAttrs({ x, y: -y, scaleX: 1 / ppm, scaleY: 1 / ppm });
      this.byNode.set(node, grip);
      this.group.add(node);
    }
  }

  /** What they are on is carried elsewhere, and they with it, until they are shown anew. `by`: where the world's origin
   * would get so. */
  carry({ p: [x, y], q }: Pose): void {
    this.group.setAttrs({ x, y: -y, rotation: -turnedBy(turnOf(q, 9)) });
  }

  /** Whether there is room for one more to take hold of there. */
  isFree([x, y]: Point, ppm: number): boolean {
    return ![...this.byNode.values()].some(({ at }) => Math.hypot(at[0] - x, at[1] - y) * ppm < APART);
  }

  /** The grip that is drawn so. */
  of(node: Shape | null): Grip | undefined {
    return node ? this.byNode.get(node) : undefined;
  }

  /** The one with this id, if it is there. */
  find(id: string | undefined): Grip | undefined {
    return [...this.byNode.values()].find((grip) => grip.id === id);
  }
}

/** Squares are sides and corners, dots are points, rings are what turns or slides, and small rings points to be. */
function nodeOf(grip: Grip, { selection, bg2d }: CanvasTheme): Shape {
  const style = { name: "grip", stroke: selection, strokeWidth: 1.5, fill: bg2d, hitStrokeWidth: 6 };
  switch (grip.look) {
    case "side":
    case "corner": {
      const rotation = -(headingOf(grip) ?? 0);
      const square = { width: SIZE, height: SIZE, offsetX: SIZE / 2, offsetY: SIZE / 2, cornerRadius: 2, rotation };
      return new Rect({ ...style, ...square });
    }
    case "point":
      return new Circle({ ...style, radius: SIZE / 2, fill: selection, stroke: bg2d });
    case "more":
      return new Circle({ ...style, radius: SIZE / 3 });
    case "angle":
      return new Circle({ ...style, radius: SIZE / 2 });
  }
}
