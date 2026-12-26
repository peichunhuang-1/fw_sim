// The plan: the world from above, and all that the mouse does to it. Konva draws it and finds what is under the pointer.
// Without WebGL, which a VS Code without hardware acceleration does not have: the world is edited here, so this must work
// everywhere. Konva's y goes down and it turns clockwise: y is -y here, a heading -heading.

import Konva from "konva/lib/Core.js";
import type { Shape } from "konva/lib/Shape.js";
import { Line } from "konva/lib/shapes/Line.js";
import { Rect } from "konva/lib/shapes/Rect.js";
import { Transformer } from "konva/lib/shapes/Transformer.js";
import { type AssemblyPart, corners, gapsOf, hull, inside, jointStart, objectAt, outline } from "../../shared/assembly";
import { snapValue } from "../../shared/format";
import { type Grip, reach } from "../../shared/handles";
import {
  about,
  add,
  headingOf,
  HERE,
  type Pose,
  relative,
  rotate,
  roundVec,
  samePose,
  times,
  turnOf,
} from "../../shared/pose";
import type { Vec3, WorldObject } from "../../shared/types";
import {
  type EditorToHostMessage,
  isSolid,
  type Placement,
  same,
  type ThingRef,
  type Written,
} from "../../shared/webview_protocol";
import { above, cursorOf, GAP, GripsOnPlan } from "./grips";
import type { Label, Point } from "./labels";
import { labelOf, type Names } from "./names";
import { Previews } from "./previews";
import type { Shown } from "./shown";
import { SIGNS } from "./signs";
import {
  type CanvasTheme,
  clamp,
  colorCss,
  colorOf,
  deg2rad,
  type EditorState,
  hold,
  isPartSelected,
  isSelected,
  problemColor,
  rad2deg,
  readCanvasTheme,
  select,
} from "./state";

type Span = [from: number, to: number];

/** A thing as it is drawn. */
interface Item {
  ref: ThingRef;
  /** Where it is now: ahead of world.yaml while it is dragged. */
  pose: Pose;
  // from where it is, along its heading (m; of a sign: as that is drawn):
  outline: Point[];
  xs: Span;
  ys: Span;
  /** the hinges of its joints */
  hinges: Point[];
  /** All that is drawn of it, given like the above. */
  nodes: Shape[];
  /** Of these its parts, by name; a sign has that of what it stands for. */
  parts: Map<Shape, string>;
  /** And its openings: to the mouse they are the thing itself. */
  gaps: Shape[];
  /** The marks of its selection. */
  marks: Shape[];
}

/** What a press began, until it is let go. */
interface Gesture {
  /** The press was this and no more: the pointer stayed where it was. */
  click?: () => void;
  /** The pointer is elsewhere now. */
  follow: (at: Point, ev: MouseEvent) => void;
  /** It is let go; whether the host was told of a change, and answers with a new snapshot. */
  drop?: () => boolean;
  /** It never was. */
  cancel?: () => void;
  cursor: string;
}

export interface PlanDeps {
  post: (m: EditorToHostMessage) => void;
  gridStep: () => number;
  /** The mouse selected something else. */
  selected: () => void;
  /** What it holds makes something else of a thing: st.world is that. */
  held: () => void;
  /** A gesture ended; `told`: the host answers it with a snapshot. */
  settled: (told: boolean) => void;
  /** The pointer is above this point of the world (m). */
  pointed: (x: number, y: number) => void;
}

const STILL = 3; // px: a press that goes no further is a click
const NEAR = 12; // px, of the band along an outline where the pointer is on it: thin and small things can be hit
const TURN = 24; // px, from the frame of what is selected to the handle that turns it
const SIDES = [90, 0, 270, 180]; // where that handle is, the first the best: along its x, where its heading goes

const heading = (pose: Pose): number => headingOf(turnOf(pose.q, 9));
/** Points of the world's as Konva has them. */
const flat = (points: Point[]): number[] => points.flatMap(([x, y]) => [x, -y]);
const placement = ({ ref, pose }: Item): Placement => ({
  ...ref,
  position: roundVec(pose.p, 6),
  ...turnOf(pose.q, 6),
});
const spanOf = (all: number[]): Span => (all.length ? [Math.min(...all), Math.max(...all)] : [0, 0]);
const heightsOf = (part: AssemblyPart): Span => spanOf(corners(part).map((c) => c[2]));

export class Plan {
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
  private readonly grips = new GripsOnPlan();
  /** How large (px/m) the plan was when the grips were put on it. */
  private grippedAt = 0;
  private readonly marks = new Konva.Group({ listening: false });
  private readonly band = new Rect({ listening: false, visible: false, strokeWidth: 1, strokeScaleEnabled: false });
  private readonly previews: Previews;
  private items: Item[] = [];
  private theme: CanvasTheme = readCanvasTheme();
  private gesture: (Gesture & { from: Point; button: number; begun: boolean }) | undefined;
  private writing = 0;

  constructor(
    private readonly container: HTMLDivElement,
    private readonly names: Names,
    private readonly st: EditorState,
    private readonly deps: PlanDeps,
  ) {
    this.previews = new Previews(deps.post);
    this.stage = new Konva.Stage({ container });
    const floor = new Konva.Layer({ listening: false });
    floor.add(new Konva.Shape({ sceneFunc: (pen) => this.drawGrid(pen) }));
    this.over.add(this.marks, this.frame, this.grips.group, this.band);
    this.stage.add(floor, this.things, this.over);
    for (const handle of this.frame.getChildren()) handle.off("mousedown touchstart").draggable(false);
    container.addEventListener("mousedown", (ev) => this.press(ev));
    window.addEventListener("mousemove", (ev) => this.move(ev));
    window.addEventListener("mouseup", (ev) => this.release(ev));
    container.addEventListener("wheel", (ev) => this.zoom(ev), { passive: false });
  }

  /** Something is being dragged: what is shown is ahead of world.yaml. */
  get busy(): boolean {
    return !!this.gesture;
  }

  // ---------------------------------------------------------------------------------------------------- drawing

  /** Shows the world as it is now. */
  show(): void {
    this.theme = readCanvasTheme();
    this.things.destroyChildren();
    const { world } = this.st;
    const drawn = world ? world.things().map((ref) => this.make(world, ref)) : [];
    this.items = drawn.map(({ item }) => item);
    // the lowest first: a floor covers nothing that is on it, whatever is listed first
    const nodes = drawn.flatMap(({ nodes }) => nodes).sort((a, b) => a.top - b.top);
    if (nodes.length) this.things.add(...nodes.map(({ node }) => node));
    this.mark();
    this.look();
  }

  private make(world: Shown, ref: ThingRef): { item: Item; nodes: { node: Shape; top: number }[] } {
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
    };
    const nodes: { node: Shape; top: number }[] = [];
    const draw = (node: Shape, top: number, part?: string): void => {
      item.nodes.push(node);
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
    this.place(item, pose);
    return { item, nodes };
  }

  /** Puts a thing elsewhere on the plan. */
  private place(item: Item, pose: Pose): void {
    item.pose = pose;
    const [x, y] = pose.p;
    const scale = this.scaleOf(item);
    const at = { x, y: -y, rotation: -heading(pose), scaleX: scale, scaleY: scale };
    for (const node of [...item.nodes, ...item.marks]) node.setAttrs(at);
    this.writeSoon();
  }

  /** What is 1 in its drawing, in metres: from far off a sign is larger than what it stands for. */
  private scaleOf({ ref }: Item): number {
    const sign = SIGNS[ref.kind];
    return sign ? Math.max(sign.size, sign.least / this.st.view.ppm) : 1;
  }

  /** Marks what is selected. */
  mark(): void {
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
      for (const node of item.nodes) {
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
      this.place(item, item.pose);
    });
    this.frame.nodes(world.snapshot.options.viewOnly ? [] : this.movable().map((item) => item.marks[0]));
    this.frame.setAttrs({ borderStroke: theme.selection, anchorStroke: theme.selection, anchorFill: theme.bg2d });
    this.lookAtGrips();
  }

  /** The selected things that the mouse can move. */
  private movable(): Item[] {
    const { selected, world } = this.st;
    return selected
      .filter((ref) => world && !world.isLocked(ref))
      .flatMap((ref) => this.items.filter((item) => same(item.ref, ref)));
  }

  /** The grips as they are from here, and the handle that turns what they are on, on a side where it is in the way of
   * none of them; while one is pulled there is no such handle. */
  private lookAtGrips(): void {
    const { world, view, selected, part } = this.st;
    const { ppm } = view;
    this.grippedAt = ppm;
    const [item, ...more] = this.frame.nodes().length ? this.movable() : [];
    const only = item && selected.length === 1 ? world?.grips(item.ref, part, GAP / ppm) : undefined;
    this.grips.show(only ?? { grips: [], lines: [] }, ppm, this.theme);
    const free = (angle: number): boolean => {
      const { pose } = item;
      const [xs, ys] = [item.xs, item.ys].map((ends) => ends.map((v) => v * this.scaleOf(item)));
      const [along, up] = [Math.sin(deg2rad(angle)), Math.cos(deg2rad(angle))]; // Konva's: 0 is up, 90 to the right
      const middle = (xs[0] + xs[1]) / 2 + along * ((xs[1] - xs[0]) / 2 + TURN / ppm);
      const out: Vec3 = [middle, (ys[0] + ys[1]) / 2 + up * ((ys[1] - ys[0]) / 2 + TURN / ppm), 0];
      const [x, y] = add(pose.p, rotate(about([0, 0, 1], heading(pose)), out));
      return this.grips.isFree([x, y], ppm);
    };
    const angle = item && !more.length ? SIDES.find(free) : undefined;
    this.frame.setAttrs({ rotateAnchorAngle: angle ?? SIDES[0], rotateEnabled: !this.grips.pulled });
  }

  /** Shows the world from where the view is, as large as there is room. */
  look(): void {
    const { container, stage, st } = this;
    const { cx, cy, ppm } = st.view;
    const dpr = window.devicePixelRatio || 1; // another one on another screen, or as VS Code zooms
    if (Konva.pixelRatio !== dpr) {
      Konva.pixelRatio = dpr;
      for (const layer of stage.getLayers()) layer.getCanvas().setPixelRatio(dpr);
    }
    const [width, height] = [container.clientWidth, container.clientHeight];
    stage.setAttrs({ width, height, scaleX: ppm, scaleY: ppm, x: width / 2 - cx * ppm, y: height / 2 + cy * ppm });
    for (const item of this.items) if (SIGNS[item.ref.kind]) this.place(item, item.pose);
    if (ppm !== this.grippedAt) this.lookAtGrips();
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
    const px = (x: number, y: number): Point => [
      this.stage.width() / 2 + (x - st.view.cx) * st.view.ppm,
      this.stage.height() / 2 - (y - st.view.cy) * st.view.ppm,
    ];
    pen.fillStyle = theme.axisText;
    pen.font = "10px monospace";
    const [[xx, xy], [yx, yy]] = [px(1.5, 0), px(0, 1.5)];
    pen.fillText("+X", xx + 4, xy + 3);
    pen.fillText("+Y", yx + 4, yy - 4);
    const { world } = st;
    if (!world) return;
    const labels = this.items.map((item): Label => {
      const own = labelOf(st, world, item.ref, theme);
      return { ...own, over: this.outlineOf(item).map(([x, y]) => px(x, y)) };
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

  private at(ev: MouseEvent): Point {
    const { left, top } = this.container.getBoundingClientRect();
    return [ev.clientX - left, ev.clientY - top];
  }

  /** The point of the world at a point of the plan. */
  private world([x, y]: Point): Point {
    const { cx, cy, ppm } = this.st.view;
    return [cx + (x - this.stage.width() / 2) / ppm, cy - (y - this.stage.height() / 2) / ppm];
  }

  /** The point of the world an event is above. */
  pointOf(ev: MouseEvent): Point {
    return this.world(this.at(ev));
  }

  /** What is there: a grip, or a thing, and which part of it; a node that is neither turns what is selected. */
  private under([x, y]: Point): { node: Shape | null; grip?: Grip; item?: Item; part?: string } {
    const node = this.stage.getIntersection({ x, y });
    const item = node ? this.items.find((it) => it.parts.has(node)) : undefined;
    return { node, grip: this.grips.of(node), item, part: node ? item?.parts.get(node) : undefined };
  }

  private press(ev: MouseEvent): void {
    const { world } = this.st;
    if (this.gesture || !world) return;
    if (ev.button) ev.preventDefault(); // the middle one would scroll by itself
    this.stage.draw(); // what changed since the last frame is there to be hit too
    const at = this.at(ev);
    const begun = ev.button === 0 ? this.begin(world, at, ev) : this.pan(at);
    this.gesture = { ...begun, from: at, button: ev.button, begun: false };
  }

  /** What a press of the left button there begins. */
  private begin(world: Shown, at: Point, ev: MouseEvent): Gesture {
    const { st } = this;
    const { node, grip, item, part } = this.under(at);
    const { viewOnly } = world.snapshot.options;
    const choose = (refs: ThingRef[], part?: string) => () => {
      select(st, refs, part);
      this.mark();
      this.deps.selected();
    };
    if (grip) return this.pull(world, grip, at);
    if (!item && node) return this.turn(world, at);
    const others = st.selected.filter((ref) => !item || !same(ref, item.ref));
    const chosen = others.length < st.selected.length;
    if (ev.shiftKey) {
      const click = item ? choose(chosen ? others : [...st.selected, item.ref]) : undefined;
      return { ...(viewOnly ? this.pan(at) : this.box(world, at)), click };
    }
    if (!item) return { ...this.pan(at), click: choose([]) };
    // a second click is on what of it is under the pointer, a third on all of it; one on one of several on that alone
    const click = chosen ? choose([item.ref], others.length || part === st.part ? undefined : part) : undefined;
    if (viewOnly) return { ...this.pan(at), click: click ?? choose([item.ref]) };
    if (!chosen) choose([item.ref])();
    const own = st.selected.length === 1 && this.grips.find(SIGNS[item.ref.kind]?.grip);
    return { ...(own ? this.pull(world, own, at) : this.drag(world, item, at)), click };
  }

  private move(ev: MouseEvent): void {
    const { gesture } = this;
    if (this.st.mode !== "2d") return;
    const at = this.at(ev);
    this.deps.pointed(...this.world(at));
    if (!gesture) {
      if (!this.container.contains(ev.target as Node)) return;
      const { viewOnly } = this.st.world?.snapshot.options ?? { viewOnly: true };
      const { grip, item } = this.under(at);
      this.container.title = grip?.label ?? "";
      if (grip) this.point(cursorOf(grip), false);
      else this.point(viewOnly ? "grab" : ev.shiftKey ? "crosshair" : item ? "move" : "grab", false);
      return;
    }
    if (!ev.buttons) return this.end(); // let go where this page did not hear of it
    const [dx, dy] = [at[0] - gesture.from[0], at[1] - gesture.from[1]];
    if (!gesture.begun && Math.hypot(dx, dy) < STILL) return;
    gesture.begun = true;
    this.point(gesture.cursor, true);
    gesture.follow(at, ev);
  }

  private release(ev: MouseEvent): void {
    const { gesture } = this;
    if (ev.button !== gesture?.button) return;
    if (gesture.begun) gesture.follow(this.at(ev), ev); // Ctrl may have been let go of since
    this.end();
  }

  private end(): void {
    const { gesture } = this;
    if (!gesture) return;
    this.gesture = undefined;
    this.point("", false);
    if (!gesture.begun) gesture.click?.();
    this.deps.settled(gesture.begun && !!gesture.drop?.());
  }

  /** Gives up what the mouse is doing; whether it was doing something. */
  cancel(): boolean {
    const { gesture } = this;
    if (!gesture) return false;
    this.gesture = undefined;
    this.point("", false);
    if (gesture.begun) gesture.cancel?.();
    this.deps.settled(false);
    return true;
  }

  /** The pointer's look; `held`: over whatever it is, handles too. */
  private point(cursor: string, held: boolean): void {
    this.container.style.cursor = cursor;
    this.container.classList.toggle("held", held);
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
          this.mark();
          this.deps.selected();
        }
        return false;
      },
      cancel: () => band.visible(false),
    };
  }

  /** The selected things go where `way` takes them, with what stands in their frames, or, with Ctrl or by the toolbar's
   * switch, without. */
  private carry(world: Shown, cursor: string, way: (at: Point, ev: MouseEvent) => (pose: Pose) => Pose): Gesture {
    const taken = this.movable();
    const refs = taken.map((item) => item.ref);
    const first = world.outermost(refs);
    const following = world.below(refs);
    const { options, runtime } = world.snapshot;
    const start = new Map(
      this.items
        .filter((item) => taken.includes(item) || following.some((ref) => same(ref, item.ref)))
        .map((item) => [item, item.pose]),
    );
    const solid = [...start.keys()].filter(({ ref }) => isSolid(ref) && !world.isHeld(ref)); // what is held goes along
    const inWorld = runtime.paused && solid.length > 0; // a world that runs has its own say on where things are
    const now = (): EditorToHostMessage => ({ type: "previewMove", places: solid.map(placement) });
    let alone = false;
    const put = (to: (pose: Pose) => Pose): void => {
      start.forEach((pose, item) => this.place(item, alone && !taken.includes(item) ? pose : to(pose)));
      this.grips.carry(to(HERE));
    };
    const back = (): void => {
      put((pose) => pose);
      if (inWorld) this.previews.showNow(now());
    };
    return {
      cursor,
      follow: (at, ev) => {
        alone = ev.ctrlKey || ev.metaKey || !options.childrenFollow;
        put(way(at, ev));
        if (inWorld) this.previews.show(now());
      },
      drop: () => {
        if ([...start].every(([item, pose]) => samePose(item.pose, pose))) {
          back();
          return false;
        }
        const places = taken.filter((item) => alone || first.some((ref) => same(ref, item.ref))).map(placement);
        this.previews.stop();
        this.deps.post({ type: "move", places, alone });
        return true;
      },
      cancel: back,
    };
  }

  /** What is under the pointer goes on the grid; the others keep their distance from it. */
  private drag(world: Shown, item: Item, from: Point): Gesture {
    const [x, y] = this.world(from);
    const [ox, oy] = item.pose.p;
    return this.carry(world, "move", (at) => {
      const [x2, y2] = this.world(at);
      const step = this.deps.gridStep();
      const by: Vec3 = [snapValue(ox + x2 - x, step) - ox, snapValue(oy + y2 - y, step) - oy, 0];
      return (pose) => ({ ...pose, p: add(pose.p, by) });
    });
  }

  /** One thing turns about its origin, to a whole degree or, with Shift, to one in 15; several about their middle. */
  private turn(world: Shown, from: Point): Gesture {
    const taken = this.movable();
    const all = taken.flatMap((item) => this.outlineOf(item));
    const middle = (i: 0 | 1) => (Math.min(...all.map((p) => p[i])) + Math.max(...all.map((p) => p[i]))) / 2;
    const [x, y] = taken.length === 1 ? taken[0].pose.p : [middle(0), middle(1)];
    const was = taken.length === 1 ? heading(taken[0].pose) : 0;
    const angle = (at: Point): number => {
      const [px, py] = this.world(at);
      return rad2deg(Math.atan2(py - y, px - x));
    };
    const first = angle(from);
    const back: Vec3 = [-x, -y, 0];
    return this.carry(world, "grabbing", (at, ev) => {
      const step = ev.shiftKey ? 15 : 1;
      const q = about([0, 0, 1], Math.round((was + angle(at) - first) / step) * step - was);
      return (pose) => ({ p: add([x, y, 0], rotate(q, add(pose.p, back))), q: times(q, pose.q) });
    });
  }

  /** A grip of the selected thing goes with the pointer, on the grid, and the world is shown as that makes it: as it will
   * be in world.yaml. With Ctrl what stands in the thing's frames stays where it is. */
  private pull(world: Shown, grip: Grip, from: Point): Gesture {
    const { st, deps, grips, previews } = this;
    const [ref] = st.selected;
    const { options } = world.snapshot;
    const sight = (at: Point): Vec3 | undefined => reach(grip, above(this.world(at)));
    const start = sight(from) ?? grip.at;
    const back: Vec3 = [-start[0], -start[1], -start[2]];
    const jointIn = (entry: Written | undefined): EditorToHostMessage | undefined => {
      const { joint } = grip;
      if (!joint) return undefined;
      const spec = objectAt({ [ref.name]: entry as WorldObject }, joint)?.joint;
      return spec && { type: "previewJoint", joint, position: jointStart(spec) };
    };
    const written = world.entry(ref);
    let made: Extract<EditorToHostMessage, { type: "update" }> | undefined;
    const giveUp = (): void => {
      const joint = made && jointIn(written);
      if (joint) previews.showNow(joint);
      grips.pulled = undefined;
      hold(st);
      this.show();
      deps.held();
    };
    return {
      cursor: cursorOf(grip),
      follow: (at, ev) => {
        const to = add(grip.at, add(sight(at) ?? start, back));
        const entry = grip.pull(to, deps.gridStep(), ev.shiftKey);
        const alone = ev.ctrlKey || ev.metaKey || !options.childrenFollow;
        const stays = alone ? "all" : grip.stays;
        if (!hold(st, { ref, change: () => entry, stays })) return; // that cannot be: it stays as it is
        made = { type: "update", ref, entry, stays };
        grips.pulled = grip;
        this.show();
        deps.held();
        const joint = jointIn(entry);
        if (joint) previews.show(joint);
      },
      drop: () => {
        if (!made || JSON.stringify(made.entry) === JSON.stringify(written)) {
          giveUp();
          return false;
        }
        grips.pulled = undefined;
        st.draft = undefined; // it is shown so until world.yaml has it
        previews.stop();
        deps.post(made);
        return true;
      },
      cancel: giveUp,
    };
  }
}
