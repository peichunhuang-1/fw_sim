// The plan: the world from above, and all that the mouse does to it. Konva draws it and finds what is under the pointer.
// Without WebGL, which a VS Code without hardware acceleration does not have: the world is edited here, so this must work
// everywhere. Konva's y goes down and it turns clockwise: y is -y here, a heading -heading.

import Konva from "konva/lib/Core.js";
import type { Shape } from "konva/lib/Shape.js";
import { Line } from "konva/lib/shapes/Line.js";
import { Rect } from "konva/lib/shapes/Rect.js";
import { Transformer } from "konva/lib/shapes/Transformer.js";
import { type AssemblyPart, corners, gapsOf, hull, inside, outline } from "../../shared/assembly";
import { snapValue } from "../../shared/format";
import type { Grip } from "../../shared/handles";
import { about, add, headingOf, HERE, type Pose, relative, rotate, times, turnOf } from "../../shared/pose";
import type { AssetInfo, Vec3 } from "../../shared/types";
import { isSolid, same, type ThingRef } from "../../shared/webview_protocol";
import { type Eye, fit, GAP, type GripsOver } from "./grips";
import { type Gesture, Hand, type HandDeps } from "./hand";
import type { Label, Point } from "./labels";
import { labelOf, type Names } from "./names";
import type { Shown } from "./shown";
import { SIGNS } from "./signs";
import {
  type CanvasTheme,
  clamp,
  colorCss,
  colorOf,
  deg2rad,
  type EditorState,
  isPartSelected,
  isSelected,
  movable,
  problemColor,
  rad2deg,
  readCanvasTheme,
  select,
} from "./state";

type Span = [from: number, to: number];

/** A thing as it is drawn. */
interface Item {
  ref: ThingRef;
  pose: Pose;
  // from where it is, along its heading (m; of a sign: as that is drawn):
  outline: Point[];
  xs: Span;
  ys: Span;
  /** the hinges of its joints */
  hinges: Point[];
  /** All that is drawn of it, given like the above, and how high the top of each is (m). */
  nodes: { node: Shape; top: number }[];
  /** Of these its parts, by name; a sign has that of what it stands for. */
  parts: Map<Shape, string>;
  /** And its openings: to the mouse they are the thing itself. */
  gaps: Shape[];
  /** The marks of its selection. */
  marks: Shape[];
  /** What it was drawn from, as text: it is drawn anew when that is another. */
  from: string;
}

export interface PlanDeps extends HandDeps {
  /** The pointer is above this point of the world (m). */
  pointed: (x: number, y: number) => void;
}

const NEAR = 12; // px, of the band along an outline where the pointer is on it: thin and small things can be hit
const TURN = 24; // px, from the frame of what is selected to the handle that turns it
const SIDES = [90, 0, 270, 180]; // where that handle is, the first the best: along its x, where its heading goes

const heading = (pose: Pose): number => headingOf(turnOf(pose.q, 9));
/** Points of the world's as Konva has them. */
const flat = (points: Point[]): number[] => points.flatMap(([x, y]) => [x, -y]);
const spanOf = (all: number[]): Span => (all.length ? [Math.min(...all), Math.max(...all)] : [0, 0]);
const heightsOf = (part: AssemblyPart): Span => spanOf(corners(part).map((c) => c[2]));

export class Plan {
  readonly eye: Eye = {
    project: ([x, y]) => this.px(x, y),
    scaleAt: () => this.st.view.ppm,
    sight: (at) => ({ from: [...this.world(at), 0], way: [0, 0, -1] }),
  };
  readonly hand: Hand;
  private readonly stage: Konva.Stage;
  private readonly things = new Konva.Layer();
  private readonly over = new Konva.Layer();
  /** The frame around what is selected, with the handle that turns it; what a pull on that does is said here (turn). */
  private readonly frame = new Transformer({
    resizeEnabled: false, // its sides are grips
    rotateAnchorOffset: TURN,
    anchorSize: 9,
    anchorCornerRadius: 4.5,
    borderStrokeWidth: 1.5,
    ignoreStroke: true,
  });
  private readonly marks = new Konva.Group({ listening: false });
  private readonly band = new Rect({ listening: false, visible: false, strokeWidth: 1, strokeScaleEnabled: false });
  private items: Item[] = [];
  /** What all of them were drawn with. */
  private drawnWith: { theme: string; models?: Record<string, AssetInfo> } = { theme: "" };
  private theme: CanvasTheme = readCanvasTheme();
  private writing = 0;

  constructor(
    private readonly container: HTMLDivElement,
    private readonly names: Names,
    private readonly grips: GripsOver,
    private readonly st: EditorState,
    private readonly deps: PlanDeps,
  ) {
    this.stage = new Konva.Stage({ container });
    const floor = new Konva.Layer({ listening: false });
    floor.add(new Konva.Shape({ sceneFunc: (pen) => this.drawGrid(pen) }));
    this.over.add(this.marks, this.frame, this.band);
    this.stage.add(floor, this.things, this.over);
    for (const handle of this.frame.getChildren()) handle.off("mousedown touchstart").draggable(false);
    this.hand = new Hand(
      {
        el: container,
        eye: this.eye,
        found: (_, at) => {
          const { item, part } = this.under(at);
          return item && { ref: item.ref, part };
        },
        begin: (world, at, ev) => this.begin(world, at, ev),
        hover: (at, ev) => this.hover(at, ev),
      },
      grips,
      st,
      deps,
    );
    window.addEventListener("mousemove", (ev) => container.hidden || deps.pointed(...this.pointOf(ev)));
    container.addEventListener("wheel", (ev) => this.zoom(ev), { passive: false });
  }

  // ---------------------------------------------------------------------------------------------------- drawing

  /** Shows the world as it is now. */
  show(): void {
    const { world } = this.st;
    this.theme = readCanvasTheme();
    const [theme, models] = [JSON.stringify(this.theme), world?.snapshot.models];
    const asBefore = this.drawnWith.theme === theme && this.drawnWith.models === models;
    this.drawnWith = { theme, models };
    const were = new Map(this.items.map((item) => [`${item.ref.kind} ${item.ref.name}`, item]));
    this.items = !world
      ? []
      : world.things().map((ref) => {
          const { parts, openings, joints } = world.assembly(ref);
          const from = JSON.stringify([world.pose(ref), world.isLocked(ref), parts, openings, joints]);
          const was = were.get(`${ref.kind} ${ref.name}`);
          if (!asBefore || was?.from !== from) return this.make(world, ref, from);
          were.delete(`${ref.kind} ${ref.name}`);
          return was;
        });
    this.things.removeChildren();
    for (const { nodes } of were.values()) for (const { node } of nodes) node.destroy();
    // the lowest first: a floor covers nothing that is on it, whatever is listed first
    const nodes = this.items.flatMap((item) => item.nodes).sort((a, b) => a.top - b.top);
    if (nodes.length) this.things.add(...nodes.map(({ node }) => node));
    this.markSelected();
    this.look();
  }

  /** Marks what is selected now. */
  mark(): void {
    this.markSelected();
    this.lookAtGrips();
    this.writeSoon();
  }

  private make(world: Shown, ref: ThingRef, from: string): Item {
    const pose = world.pose(ref);
    const assembly = world.assembly(ref);
    const { parts, joints } = assembly;
    const here: Pose = { p: pose.p, q: about([0, 0, 1], heading(pose)) };
    const seen = (part: AssemblyPart) => {
      const own = { ...part, pose: relative(here, part.pose) };
      return { part, own, shape: outline(own), heights: heightsOf(part) };
    };
    const solids = parts.map(seen);
    const whole = hull(solids.flatMap(({ shape }) => shape));
    const item: Item = {
      ref,
      pose,
      outline: whole,
      xs: spanOf(whole.map(([x]) => x)),
      ys: spanOf(whole.map(([, y]) => y)),
      hinges: joints
        .filter((j) => j.spec.type === "hinge")
        .map((j) => relative(here, { p: j.at, q: here.q }).p)
        .map(([x, y]) => [x, y]),
      nodes: [],
      parts: new Map(),
      gaps: [],
      marks: [],
      from,
    };
    const { nodes } = item;
    const draw = (node: Shape, top: number, part?: string): void => {
      nodes.push({ node, top });
      if (part) item.parts.set(node, part);
    };
    const listening = !world.isLocked(ref);
    const sign = SIGNS[ref.kind];
    if (sign) {
      item.outline = sign.outline;
      item.xs = spanOf(sign.outline.map(([x]) => x));
      item.ys = spanOf(sign.outline.map(([, y]) => y));
      const of = (points: Point[], fill: string) => ({ points: flat(points), closed: true, fill });
      // above all shapes
      draw(new Line({ ...of(sign.outline, sign.fill), hitStrokeWidth: 0, listening }), Infinity, ref.name);
      draw(new Line({ ...of(sign.mark, sign.ink), listening: false }), Infinity);
    }
    const gaps = gapsOf(assembly).map(seen);
    for (const { part, own, shape, heights } of solids) {
      const alpha = part.spec.plane ? 0.35 : ref.kind === "layout" ? 0.5 : 0.72;
      const node = new Line({
        points: flat(shape),
        closed: true,
        fill: colorCss(colorOf(world, part.spec), alpha),
        hitStrokeWidth: NEAR,
        listening,
      });
      // what is over an opening is drawn beneath it: a door and what stands in it are to be seen, not the lintel
      const [low, high] = heights;
      const [x, y] = own.pose.p;
      const under = gaps.filter((gap) => low > gap.heights[1] - 1e-3 && inside(gap.shape, x, y));
      draw(node, Math.min(high, ...under.map((gap) => gap.heights[0])), part.name);
    }
    for (const { part, shape, heights } of gaps) {
      const points = flat(shape);
      const node = new Line({ points, closed: true, fill: this.theme.bg2d, hitStrokeWidth: 0, listening });
      item.gaps.push(node);
      draw(node, heights[0], part.name.split("/").slice(0, -1).join("/"));
    }
    if (!parts.length && isSolid(ref)) [item.xs, item.ys] = [[-0.1, 0.1] as Span, [-0.1, 0.1] as Span];
    // a model faces -y: a bar along that side
    for (const { own } of solids.length === 1 && parts[0].base ? solids : []) {
      const [[x, y], [x2, y2]] = corners(own);
      const bar = flat([
        [x, y],
        [x2, y2],
      ]);
      draw(new Line({ points: bar, listening: false }), Math.max(...nodes.map((n) => n.top)));
    }
    for (const { node } of nodes) node.strokeScaleEnabled(false);
    this.place(item);
    return item;
  }

  /** Puts what is drawn of a thing where that is. */
  private place(item: Item): void {
    const { p, q } = item.pose;
    const scale = this.scaleOf(item);
    const at = { x: p[0], y: -p[1], rotation: -heading({ p, q }), scaleX: scale, scaleY: scale };
    for (const node of [...item.nodes.map(({ node }) => node), ...item.marks]) node.setAttrs(at);
  }

  /** What is 1 in its drawing, in metres: from far off a sign is larger than what it stands for. */
  private scaleOf({ ref }: Item): number {
    const sign = SIGNS[ref.kind];
    return sign ? Math.max(sign.size, sign.least / this.st.view.ppm) : 1;
  }

  private markSelected(): void {
    const { st, theme } = this;
    const { world } = st;
    this.frame.nodes([]);
    this.marks.destroyChildren();
    for (const item of this.items) item.marks = [];
    if (!world) return;
    for (const item of this.items) {
      const { name } = item.ref;
      const chosen = isSelected(st, item.ref);
      const bad = problemColor(world, item.ref);
      for (const { node } of item.nodes) {
        const part = item.parts.get(node);
        if (item.gaps.includes(node)) {
          node.setAttrs({
            stroke: chosen ? theme.selection : theme.stroke,
            strokeWidth: 1,
            dash: [3, 3],
            opacity: 0.6,
          });
          continue;
        }
        const marked = chosen && part !== undefined && (st.part ? isPartSelected(st, part) : part === name);
        if (part === undefined && SIGNS[item.ref.kind]) continue; // what is drawn on a sign
        node.setAttrs({
          stroke: marked ? theme.selection : part ? (bad ?? theme.stroke) : chosen ? theme.selection : theme.frontBar,
          strokeWidth: marked ? 2.5 : part ? (bad ? 2 : 1.2) : 2,
        });
      }
    }
    st.selected.forEach((ref, i) => {
      const item = this.items.find((it) => same(it.ref, ref));
      if (!item) return;
      const [[left, right], [low, high]] = [item.xs, item.ys];
      const stroke = i ? theme.selectionSoft : theme.selection;
      const whole = [...item.parts.values()].every((part) => part === ref.name);
      const frame = new Rect({
        ...{ width: right - left, height: high - low, offsetX: -left, offsetY: high },
        ...{ stroke, strokeWidth: 1.5, strokeScaleEnabled: false },
        ...(whole ? {} : { dash: [4, 3] }),
      });
      const hinges = item.hinges.map(
        ([x, y]) =>
          new Line({
            points: flat([
              [x, y],
              [x + 1e-3, y],
            ]),
            ...{ stroke, strokeWidth: 7, lineCap: "round", strokeScaleEnabled: false },
          }),
      );
      item.marks = [frame, ...hinges];
      this.marks.add(...item.marks);
      this.place(item);
    });
    this.frame.nodes(this.movable().map((item) => item.marks[0]));
    this.frame.setAttrs({ borderStroke: theme.selection, anchorStroke: theme.selection, anchorFill: theme.bg2d });
  }

  /** The selected things that the mouse can move. */
  private movable(): Item[] {
    return movable(this.st).flatMap((ref) => this.items.filter((item) => same(item.ref, ref)));
  }

  /** The grips as they are from here, and the handle that turns what they are on, on a side where it is in the way of
   * none of them; while one is pulled there is no such handle. */
  private lookAtGrips(): void {
    const { world, view, selected, part } = this.st;
    const { ppm } = view;
    const [item, ...more] = this.movable();
    const only = item && selected.length === 1 ? world?.grips(item.ref, part, GAP / ppm) : undefined;
    const take = (grip: Grip) => (at: Point) => this.hand.pull(world as Shown, grip, at);
    const handles = (only?.grips ?? []).map((grip) => ({ grip, take: take(grip) }));
    this.grips.show(handles, only?.lines ?? [], this.eye, this.theme);
    const free = (angle: number): boolean => {
      const { pose } = item;
      const [xs, ys] = [item.xs, item.ys].map((ends) => ends.map((v) => v * this.scaleOf(item)));
      const [along, up] = [Math.sin(deg2rad(angle)), Math.cos(deg2rad(angle))]; // Konva's: 0 is up, 90 to the right
      const middle = (xs[0] + xs[1]) / 2 + along * ((xs[1] - xs[0]) / 2 + TURN / ppm);
      const out: Vec3 = [middle, (ys[0] + ys[1]) / 2 + up * ((ys[1] - ys[0]) / 2 + TURN / ppm), 0];
      const [x, y] = add(pose.p, rotate(about([0, 0, 1], heading(pose)), out));
      return this.grips.isFree(this.px(x, y));
    };
    const angle = item && !more.length ? SIDES.find(free) : undefined;
    this.frame.setAttrs({ rotateAnchorAngle: angle ?? SIDES[0], rotateEnabled: !this.grips.pulled });
  }

  /** Shows the world from where the view is, as large as there is room. */
  look(): void {
    const { container, stage, st } = this;
    const { cx, cy, ppm } = st.view;
    fit(stage, container);
    const [width, height] = [stage.width(), stage.height()];
    stage.setAttrs({ scaleX: ppm, scaleY: ppm, x: width / 2 - cx * ppm, y: height / 2 + cy * ppm });
    for (const item of this.items) if (SIGNS[item.ref.kind]) this.place(item);
    this.lookAtGrips();
    stage.batchDraw();
    this.writeSoon();
  }

  private drawGrid(pen: Konva.Context): void {
    const { cx, cy, ppm } = this.st.view;
    const [w, h] = [this.stage.width() / ppm / 2, this.stage.height() / ppm / 2];
    const lines = (color: string, width: number, ends: [Point, Point][]): void => {
      pen.beginPath();
      for (const [[x, y], [x2, y2]] of ends) {
        pen.moveTo(x, -y);
        pen.lineTo(x2, -y2);
      }
      pen.setAttr("strokeStyle", color);
      pen.setAttr("lineWidth", width / ppm);
      pen.stroke();
    };
    const every = (step: number, middle: number, reach: number): number[] => {
      const first = Math.ceil((middle - reach) / step);
      const count = Math.floor((middle + reach) / step) - first + 1;
      return Array.from({ length: Math.max(count, 0) }, (_, i) => (first + i) * step);
    };
    const grid = (step: number, color: string): void =>
      lines(color, 1, [
        ...every(step, cx, w).map((x): [Point, Point] => [
          [x, cy - h],
          [x, cy + h],
        ]),
        ...every(step, cy, h).map((y): [Point, Point] => [
          [cx - w, y],
          [cx + w, y],
        ]),
      ]);
    grid(ppm >= 60 ? 0.25 : ppm >= 24 ? 0.5 : 1, this.theme.gridMinor);
    grid(1, this.theme.gridMajor);
    lines("#d9534f", 2, [
      [
        [0, 0],
        [1.5, 0],
      ],
    ]);
    lines("#5cb85c", 2, [
      [
        [0, 0],
        [0, 1.5],
      ],
    ]);
  }

  private writeSoon(): void {
    if (!this.writing) this.writing = requestAnimationFrame(() => this.write());
  }

  /** The names, above everything; and the axes'. */
  private write(): void {
    this.writing = 0;
    const { st, theme } = this;
    if (st.mode !== "2d") return;
    const pen = this.names.clear();
    pen.fillStyle = theme.axisText;
    pen.font = "10px monospace";
    const [[xx, xy], [yx, yy]] = [this.px(1.5, 0), this.px(0, 1.5)];
    pen.fillText("+X", xx + 4, xy + 3);
    pen.fillText("+Y", yx + 4, yy - 4);
    const { world } = st;
    if (!world) return;
    const labels = this.items.map((item): Label => {
      const own = labelOf(st, world, item.ref, theme);
      const over = this.outlineOf(item).map(([x, y]) => this.px(x, y));
      return { ...own, over, ...(own.first ? { clear: this.grips.lines } : {}) };
    });
    this.names.write(labels, theme.bg2d, 3);
  }

  /** Its outline where it is now, in the world. */
  private outlineOf(item: Item): Point[] {
    const turn = deg2rad(heading(item.pose));
    const [c, s] = [Math.cos(turn), Math.sin(turn)].map((v) => v * this.scaleOf(item));
    const [px, py] = item.pose.p;
    const points: Point[] = item.outline.length ? item.outline : [[0, 0]];
    return points.map(([x, y]) => [px + c * x - s * y, py + s * x + c * y]);
  }

  // -------------------------------------------------------------------------------------------------- the mouse

  /** Where a point of the world is on the plan (px). */
  private px(x: number, y: number): Point {
    const { cx, cy, ppm } = this.st.view;
    return [this.stage.width() / 2 + (x - cx) * ppm, this.stage.height() / 2 - (y - cy) * ppm];
  }

  /** The point of the world at a point of the plan. */
  private world([x, y]: Point): Point {
    const { cx, cy, ppm } = this.st.view;
    return [cx + (x - this.stage.width() / 2) / ppm, cy - (y - this.stage.height() / 2) / ppm];
  }

  /** The point of the world an event is above. */
  pointOf(ev: MouseEvent): Point {
    return this.world(this.hand.at(ev));
  }

  /** What is there: a thing, and which part of it; a node that is none turns what is selected. */
  private under(at: Point): { node: Shape | null; item?: Item; part?: string } {
    const node = this.stage.getIntersection({ x: at[0], y: at[1] });
    const item = node ? this.items.find((it) => it.parts.has(node)) : undefined;
    return { node, item, part: node ? item?.parts.get(node) : undefined };
  }

  private hover(at: Point, ev: MouseEvent): string {
    const { viewOnly } = this.st.world?.snapshot.options ?? { viewOnly: true };
    return viewOnly ? "grab" : ev.shiftKey ? "crosshair" : this.under(at).item ? "move" : "grab";
  }

  /** What a press there begins. */
  private begin(world: Shown, at: Point, ev: MouseEvent): Gesture {
    if (ev.button) return this.pan(at);
    this.stage.draw(); // what changed since the last frame is there to be hit too
    const { st } = this;
    const { node, item } = this.under(at);
    const { viewOnly } = world.snapshot.options;
    if (!item && node) return this.turn(world, at);
    const click = () => this.hand.click(world, at, ev);
    if (viewOnly) return { ...this.pan(at), click };
    if (ev.shiftKey) return { ...this.box(world, at), click };
    if (!item) return { ...this.pan(at), click };
    const chosen = isSelected(st, item.ref);
    if (!chosen) click(); // at once: it is what the drag takes
    const own = st.selected.length === 1 && this.grips.find(SIGNS[item.ref.kind]?.grip);
    return { ...(own ? own.take(at) : this.drag(world, item, at)), ...(chosen ? { click } : {}) };
  }

  private zoom(ev: WheelEvent): void {
    ev.preventDefault();
    const { view } = this.st;
    const [x, y] = this.pointOf(ev);
    view.ppm = clamp(view.ppm * (ev.deltaY > 0 ? 0.88 : 1.14), 8, 240);
    const [x2, y2] = this.pointOf(ev); // what is under the pointer stays there
    view.cx += x - x2;
    view.cy += y - y2;
    this.look();
  }

  private pan(from: Point): Gesture {
    const { view } = this.st;
    let last = from;
    return {
      cursor: "grabbing",
      follow: (at) => {
        view.cx -= (at[0] - last[0]) / view.ppm; // the wheel may turn meanwhile
        view.cy += (at[1] - last[1]) / view.ppm;
        last = at;
        this.look();
      },
    };
  }

  /** Selects, with what is selected, all that is wholly in the box. */
  private box(world: Shown, from: Point): Gesture {
    const { band, st, theme } = this;
    const [x, y] = this.world(from);
    const spans = (to: Point): [Span, Span] => {
      const [x2, y2] = this.world(to);
      return [
        [Math.min(x, x2), Math.max(x, x2)],
        [Math.min(y, y2), Math.max(y, y2)],
      ];
    };
    let [xs, ys] = spans(from);
    return {
      cursor: "crosshair",
      follow: (at) => {
        [xs, ys] = spans(at);
        band.setAttrs({ x: xs[0], y: -ys[1], width: xs[1] - xs[0], height: ys[1] - ys[0], visible: true });
        band.setAttrs({ stroke: theme.selection, fill: "rgba(128,128,128,0.15)", dash: [4, 3] });
      },
      drop: () => {
        band.visible(false);
        const within = this.items.filter(
          (item) =>
            !world.isLocked(item.ref) &&
            !isSelected(st, item.ref) &&
            this.outlineOf(item).every(([px, py]) => px >= xs[0] && px <= xs[1] && py >= ys[0] && py <= ys[1]),
        );
        if (within.length) {
          select(st, [...st.selected, ...within.map((item) => item.ref)]);
          this.deps.selected();
        }
        return false;
      },
      cancel: () => band.visible(false),
    };
  }

  /** What is under the pointer goes on the grid; the others keep their distance from it. */
  private drag(world: Shown, item: Item, from: Point): Gesture {
    const [x, y] = this.world(from);
    const [ox, oy] = item.pose.p;
    return this.hand.carry(world, "move", (at) => {
      const [x2, y2] = this.world(at);
      const step = this.deps.gridStep();
      const by: Vec3 = [snapValue(ox + x2 - x, step) - ox, snapValue(oy + y2 - y, step) - oy, 0];
      return (pose) => ({ ...pose, p: add(pose.p, by) });
    });
  }

  /** One thing turns about its origin, to a whole degree or, with Shift, to one in 15; several about their middle. */
  private turn(world: Shown, from: Point): Gesture {
    const { p, q: own } = world.stand(movable(this.st))?.pose ?? HERE;
    const was = heading({ p, q: own });
    const angle = (at: Point): number => {
      const [x, y] = this.world(at);
      return rad2deg(Math.atan2(y - p[1], x - p[0]));
    };
    const first = angle(from);
    const back: Vec3 = [-p[0], -p[1], -p[2]];
    return this.hand.carry(world, "grabbing", (at, ev) => {
      const step = ev.shiftKey ? 15 : 1;
      const q = about([0, 0, 1], Math.round((was + angle(at) - first) / step) * step - was);
      return (pose) => ({ p: add(p, rotate(q, add(pose.p, back))), q: times(q, pose.q) });
    });
  }
}
