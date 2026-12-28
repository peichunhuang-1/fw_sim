// What the mouse takes hold of on what is selected (shared/handles.ts says what there is and what it does), above the
// plan and the 3D preview alike: how it looks, and for which of it there is room as it is seen now.

import Konva from "konva/lib/Core.js";
import type { Shape } from "konva/lib/Shape.js";
import { Arrow } from "konva/lib/shapes/Arrow.js";
import { Circle } from "konva/lib/shapes/Circle.js";
import { Line } from "konva/lib/shapes/Line.js";
import { Rect } from "konva/lib/shapes/Rect.js";
import { type Grip, reach, type Sight } from "../../shared/handles";
import { add } from "../../shared/pose";
import type { Vec3 } from "../../shared/types";
import type { Gesture } from "./hand";
import type { Point } from "./labels";
import { AXIS_COLORS, type CanvasTheme, rad2deg } from "./state";

/** From where the world is seen. */
export interface Eye {
  /** Where a point of the world is on the canvas (px, y down); undefined: not in front of the eye. */
  project(p: Vec3): Point | undefined;
  /** How many pixels a metre is at a point of the world. */
  scaleAt(p: Vec3): number;
  /** The line of sight through a point of the canvas. */
  sight(at: Point): Sight;
}

/** A grip as it is there to be taken. */
export interface Handle {
  grip: Grip<unknown>;
  /** What a press on it, there on the canvas, begins. */
  take: (at: Point) => Gesture;
}

const SIZE = 9; // px, of a grip that is a square; the others are as large as they look beside it
/** How large what it belongs to must be to be seen with it (px): else that itself could not be taken any more. */
const ROOM = { side: 40, corner: 16, angle: 24, more: 60, point: 0, arrow: 0, plane: 0, ring: 0 };
/** All of a mark, about where it is (px). */
const MARK: Point[] = [
  [-SIZE / 2, -SIZE / 2],
  [SIZE / 2, SIZE / 2],
];
const APART = 12; // px, from one grip to the next: of two that are closer the first is there
export const GAP = 16; // px, between those that are put beside each other
/** The pointer over what goes along a way, by where that points: every 45 degrees from the right, counterclockwise. */
const CURSORS = ["ew-resize", "nesw-resize", "ns-resize", "nwse-resize"];

/** Where it goes on the canvas, in degrees from the right, counterclockwise; undefined: anywhere. */
function headingOf({ at, ways, look }: Grip<unknown>, eye: Eye): number | undefined {
  const from = eye.project(at);
  if (!from) return undefined;
  const seen = ways.filter((way) => reach({ at, ways: [way] }, eye.sight(from)));
  const along = look === "angle" || look === "ring" ? ways.slice(-1) : seen;
  if (along.length > 1 && look !== "corner") return undefined;
  const pixel = 1 / eye.scaleAt(at);
  const to = eye.project(along.reduce((p, [x, y, z]) => add(p, [x * pixel, y * pixel, z * pixel]), at));
  return to && rad2deg(Math.atan2(from[1] - to[1], to[0] - from[0]));
}

export function cursorOf(grip: Grip<unknown>, eye: Eye): string {
  const heading = headingOf(grip, eye);
  return heading === undefined ? "move" : CURSORS[(Math.round(heading / 45) + 8) % 4];
}

/** A stage as large as what it is in, and as sharp as the screen is: that is another one, or VS Code zooms. */
export function fit(stage: Konva.Stage, { clientWidth: width, clientHeight: height }: HTMLElement): void {
  const dpr = window.devicePixelRatio || 1;
  Konva.pixelRatio = dpr;
  for (const layer of stage.getLayers()) {
    if (layer.getCanvas().getPixelRatio() !== dpr) layer.getCanvas().setPixelRatio(dpr);
  }
  stage.size({ width, height });
}

/** The id of a grip while it is pulled: a point that was not there yet is one then. */
const pulledId = (id: string): string => id.replace(/ more$/, "");

export class GripsOver {
  /** All that is there to be taken, as lines on the canvas (px). */
  lines: Point[][] = [];
  /** The one that is pulled: it is always there. */
  pulled: Grip<unknown> | undefined;
  private readonly stage: Konva.Stage;
  private readonly layer = new Konva.Layer();
  private readonly shown = new Map<Shape, Handle & { at: Point }>();
  private theme: CanvasTheme | undefined;
  /** The id of the one that the pointer is on. */
  private marked: string | undefined;

  /** The mouse goes through `container`; of() says what is under it. */
  constructor(private readonly container: HTMLDivElement) {
    this.stage = new Konva.Stage({ container });
    this.stage.add(this.layer);
  }

  /** Shows those of what is selected now, as they are seen from there. Those that matter the most come first; `lines`:
   * what they go along, or what belongs to it. */
  show(handles: Handle[], lines: Vec3[][], eye: Eye, theme: CanvasTheme): void {
    const { layer, pulled } = this;
    fit(this.stage, this.container);
    layer.destroyChildren();
    this.shown.clear();
    this.lines = [];
    this.theme = theme;
    for (const line of lines) {
      const points = line.map((p) => eye.project(p));
      points.slice(1).forEach((to, i) => {
        const from = points[i];
        if (!from || !to) return;
        const style = { stroke: theme.selectionSoft, strokeWidth: 1, dash: [4, 3], listening: false };
        layer.add(new Line({ points: [...from, ...to], ...style }));
      });
    }
    const isPulled = ({ grip }: Handle): boolean => !!pulled && grip.id === pulledId(pulled.id);
    for (const handle of [...handles.filter(isPulled), ...handles.filter((it) => !isPulled(it))]) {
      const { grip } = handle;
      const at = eye.project(grip.at);
      if (!at) continue;
      if (!isPulled(handle)) {
        if (grip.room * eye.scaleAt(grip.at) < ROOM[grip.look] || !reach(grip, eye.sight(at))) continue;
        if (!this.isFree(at)) continue;
      }
      const line = (grip.line ?? []).flatMap((p) => {
        const there = eye.project(p);
        return there ? [there] : [];
      });
      const node = nodeOf(grip, at, line, eye);
      node.setAttrs({ name: "grip", id: grip.id, x: at[0], y: at[1] });
      this.shown.set(node, { ...handle, at });
      this.lines.push(line.length ? line : MARK.map(([x, y]): Point => [at[0] + x, at[1] + y]));
      layer.add(node);
    }
    this.dress();
    layer.draw(); // at once, for the pointer to find them
  }

  /** Whether there is room for one more to take hold of there. */
  isFree([x, y]: Point): boolean {
    return ![...this.shown.values()].some(({ at }) => Math.hypot(at[0] - x, at[1] - y) < APART);
  }

  /** The one that is there. */
  of([x, y]: Point): Handle | undefined {
    const node = this.stage.getIntersection({ x, y });
    return node ? this.shown.get(node) : undefined;
  }

  /** The one with this id, if it is there. */
  find(id: string | undefined): Handle | undefined {
    return [...this.shown.values()].find(({ grip }) => grip.id === id);
  }

  /** The pointer is on this one now, or on none: it is seen which one a press takes. */
  mark(handle?: Handle): void {
    const id = handle?.grip.id;
    if (id === this.marked) return;
    this.marked = id;
    this.dress();
    this.layer.batchDraw();
  }

  /** What moves or turns all of a thing has the colour of its axis, the others that of what is selected. */
  private dress(): void {
    const { theme, marked, pulled } = this;
    if (!theme) return;
    const { bg2d, selection, label } = theme;
    const taken = pulled ? pulledId(pulled.id) : marked;
    for (const [node, { grip }] of this.shown) {
      const { look, axis, id } = grip;
      const color = id === taken ? label : axis ? AXIS_COLORS[axis] : selection;
      const isMark = look === "side" || look === "corner" || look === "angle" || look === "more";
      const fill = isMark ? bg2d : look === "plane" ? `${color}66` : color;
      node.setAttrs({ stroke: look === "point" ? bg2d : color, ...(look === "ring" ? {} : { fill }) });
    }
  }
}

/** Squares are sides and corners, dots are points, rings are what turns or slides, and small rings points to be. `line`:
 * where on the canvas that goes which is more than a mark. */
function nodeOf(grip: Grip<unknown>, at: Point, line: Point[], eye: Eye): Shape {
  const style = { strokeWidth: 1.5, hitStrokeWidth: 6 };
  const long = { points: line.flatMap(([x, y]) => [x - at[0], y - at[1]]), strokeWidth: 3, hitStrokeWidth: 14 };
  switch (grip.look) {
    case "side":
    case "corner": {
      const square = { width: SIZE, height: SIZE, offsetX: SIZE / 2, offsetY: SIZE / 2, cornerRadius: 2 };
      return new Rect({ ...style, ...square, rotation: -(headingOf(grip, eye) ?? 0) });
    }
    case "point":
    case "angle":
      return new Circle({ ...style, radius: SIZE / 2 });
    case "more":
      return new Circle({ ...style, radius: SIZE / 3 });
    case "arrow":
      return new Arrow({ ...long, pointerLength: 10, pointerWidth: 9 });
    case "plane":
      return new Line({ ...long, closed: true, strokeWidth: 1, hitStrokeWidth: 4 });
    case "ring":
      return new Line({ ...long, lineCap: "round" });
  }
}
