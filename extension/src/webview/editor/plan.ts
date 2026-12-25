// The plan: the world from above, and all that the mouse does to it. Konva draws it, finds what is under the pointer
// and lays out the handles. Without WebGL, which a VS Code without hardware acceleration does not have: the world is
// edited here, so this must work everywhere. Konva's y goes down and it turns clockwise: y is -y here, a heading -heading.

import Konva from "konva/lib/Core.js";
import type { Shape } from "konva/lib/Shape.js";
import { Circle } from "konva/lib/shapes/Circle.js";
import { Line } from "konva/lib/shapes/Line.js";
import { Rect } from "konva/lib/shapes/Rect.js";
import { Transformer } from "konva/lib/shapes/Transformer.js";
import { type AssemblyPart, corners, extentOf, hull, outline } from "../../shared/assembly";
import { snapValue } from "../../shared/format";
import {
  about,
  add,
  headingOf,
  type Pose,
  poseOf,
  relative,
  rotate,
  roundVec,
  samePose,
  times,
  turnOf,
} from "../../shared/pose";
import type { Vec3, WorldObject } from "../../shared/types";
import {
  type EditorSnapshot,
  type EditorToHostMessage,
  isSolid,
  type Placement,
  same,
  type ThingRef,
} from "../../shared/webview_protocol";
import type { Label, Point } from "./labels";
import { labelOf, type Names } from "./names";
import { Previews } from "./previews";
import {
  assemblyOf,
  below,
  type CanvasTheme,
  clamp,
  colorCss,
  colorOf,
  deg2rad,
  type EditorState,
  entryOf,
  isLocked,
  isPartSelected,
  isSelected,
  outermost,
  problemColor,
  rad2deg,
  readCanvasTheme,
  select,
  thingsOf,
} from "./state";

type Span = [from: number, to: number];

/** A thing as it is drawn. */
interface Item {
  ref: ThingRef;
  /** Where it is now: ahead of world.yaml while it is dragged. */
  pose: Pose;
  /** What its size is multiplied by while it is pulled. */
  scale: Point;
  // from where it is, along its heading (m):
  outline: Point[];
  xs: Span;
  ys: Span;
  /** what of it can be pulled: each side by itself, all of it at once, or nothing */
  sides: "each" | "together" | "none";
  /** the hinges of its joints */
  hinges: Point[];
  /** All that is drawn of it, given like the above. */
  nodes: Shape[];
  /** Of these its parts, by name; a robot's sign has its own. */
  parts: Map<Shape, string>;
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
  /** A gesture ended; `told`: the host answers it with a snapshot. */
  settled: (told: boolean) => void;
  /** The pointer is above this point of the world (m). */
  pointed: (x: number, y: number) => void;
}

const STILL = 3; // px: a press that goes no further is a click
const NEAR = 12; // px, of the band along an outline where the pointer is on it: thin and small things can be hit
const ROBOT = 0.3; // m, the radius of a robot's sign
const ROBOT_PX = 10; // and at least
const SMALLEST = 0.05; // m, of a side that is pulled
const CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"];

const heading = (pose: Pose): number => headingOf(turnOf(pose.q, 9));
/** Points of the world's as Konva has them. */
const flat = (points: Point[]): number[] => points.flatMap(([x, y]) => [x, -y]);
const placement = ({ ref, pose }: Item): Placement => ({
  ...ref,
  position: roundVec(pose.p, 6),
  ...turnOf(pose.q, 6),
});

export class Plan {
  private readonly stage: Konva.Stage;
  private readonly things = new Konva.Layer();
  private readonly over = new Konva.Layer();
  /** Drawn by Konva and found by it under the pointer; what a pull on them does is said here (turn, pull). */
  private readonly handles = new Transformer({
    rotateAnchorAngle: 90, // along its x, where its heading goes
    rotateAnchorOffset: 24,
    anchorSize: 9,
    anchorCornerRadius: 2,
    borderStrokeWidth: 1.5,
    ignoreStroke: true,
    anchorStyleFunc: (handle) => void (handle.hasName("rotater") && handle.cornerRadius(4.5)), // that one is round
  });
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
    this.over.add(this.marks, this.handles, this.band);
    this.stage.add(floor, this.things, this.over);
    for (const handle of this.handles.getChildren()) handle.off("mousedown touchstart").draggable(false);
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

  /** Shows the world as the snapshot has it. */
  show(): void {
    this.theme = readCanvasTheme();
    this.things.destroyChildren();
    const snap = this.st.snapshot;
    const drawn = snap ? thingsOf(snap).map((ref) => this.make(snap, ref)) : [];
    this.items = drawn.map(({ item }) => item);
    // the lowest first: a floor covers nothing that is on it, whatever is listed first
    const nodes = drawn.flatMap(({ nodes }) => nodes).sort((a, b) => a.top - b.top);
    if (nodes.length) this.things.add(...nodes.map(({ node }) => node));
    this.mark();
    this.look();
  }

  private make(snap: EditorSnapshot, ref: ThingRef): { item: Item; nodes: { node: Shape; top: number }[] } {
    const entry = entryOf(snap, ref)!;
    const pose = poseOf(entry);
    const { parts, joints, frames } = assemblyOf(snap, ref);
    const here: Pose = { p: pose.p, q: about([0, 0, 1], heading(pose)) };
    const local = (part: AssemblyPart): AssemblyPart => ({ ...part, pose: relative(here, part.pose) });
    const item: Item = {
      ref,
      pose,
      scale: [1, 1],
      ...extentOf(parts, here),
      outline: hull(parts.flatMap((part) => outline(local(part)))),
      sides: "none",
      hinges: joints
        .filter((j) => j.spec.type === "hinge")
        .map((j) => relative(here, { p: j.at, q: here.q }).p)
        .map(([x, y]) => [x, y]),
      nodes: [],
      parts: new Map(),
      marks: [],
    };
    const nodes: { node: Shape; top: number }[] = [];
    const draw = (node: Shape, top: number, part?: string): void => {
      item.nodes.push(node);
      nodes.push({ node, top });
      if (part) item.parts.set(node, part);
    };
    const listening = !entry.locked;
    if (ref.kind === "robot") {
      const around = Array.from({ length: 24 }, (_, i) => deg2rad(i * 15));
      item.outline = around.map((a): Point => [ROBOT * Math.cos(a), ROBOT * Math.sin(a)]);
      item.xs = item.ys = [-ROBOT, ROBOT];
      // a sign, not a shape: above all shapes
      draw(new Circle({ radius: ROBOT, fill: "#f09436", hitStrokeWidth: 0, listening }), Infinity, ref.name);
      const arrow = [0.8, 0, -0.45, 0.48, -0.2, 0, -0.45, -0.48].map((v) => v * ROBOT);
      draw(new Line({ points: arrow, closed: true, fill: "#1a120a", listening: false }), Infinity);
    }
    for (const part of parts) {
      const alpha = part.spec.plane ? 0.35 : ref.kind === "layout" ? 0.5 : 0.72;
      const node = new Line({
        points: flat(outline(local(part))),
        closed: true,
        fill: colorCss(colorOf(snap, part.spec), alpha),
        hitStrokeWidth: NEAR,
        listening,
      });
      draw(node, Math.max(...corners(part).map((c) => c[2])), part.name);
    }
    if (!parts.length && isSolid(ref)) [item.xs, item.ys] = [[-0.1, 0.1] as Span, [-0.1, 0.1] as Span];
    if (ref.kind === "object") {
      const o = entry as WorldObject;
      const upright = rotate(pose.q, [0, 0, 1])[2] > 1 - 1e-9 && samePose(frames[ref.name], pose);
      if (upright) item.sides = o.box || o.plane ? "each" : "together";
    }
    // a model faces -y: a bar along that side
    for (const front of parts.length === 1 && parts[0].base ? parts : []) {
      const [[x, y], [x2, y2]] = corners(local(front));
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
  private place(item: Item, pose: Pose, scale: Point = [1, 1]): void {
    Object.assign(item, { pose, scale });
    const [x, y] = pose.p;
    const [scaleX, scaleY] = scale.map((s) => s * this.signScale(item));
    const at = { x, y: -y, rotation: -heading(pose), scaleX, scaleY };
    for (const node of [...item.nodes, ...item.marks]) node.setAttrs(at);
    this.writeSoon();
  }

  /** From far off a robot's sign is larger than the robot. */
  private signScale({ ref }: Item): number {
    return ref.kind === "robot" ? Math.max(1, ROBOT_PX / (ROBOT * this.st.view.ppm)) : 1;
  }

  /** Marks what is selected. */
  mark(): void {
    const { st, theme } = this;
    const snap = st.snapshot;
    this.handles.nodes([]);
    this.marks.destroyChildren();
    for (const item of this.items) item.marks = [];
    if (!snap) return;
    for (const item of this.items) {
      const chosen = isSelected(st, item.ref);
      const bad = problemColor(snap, item.ref);
      for (const node of item.nodes) {
        const part = item.parts.get(node);
        const marked = chosen && (st.part ? part !== undefined && isPartSelected(st, part) : item.parts.size === 1);
        if (part === undefined && item.ref.kind === "robot") continue; // the arrow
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
      const frame = new Rect({
        ...{ width: right - left, height: high - low, offsetX: -left, offsetY: high },
        ...{ stroke, strokeWidth: 1.5, strokeScaleEnabled: false },
        ...(item.parts.size > 1 ? { dash: [4, 3] } : {}),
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
    this.handles.nodes(snap.options.viewOnly ? [] : this.movable().map((item) => item.marks[0]));
    this.handles.setAttrs({ borderStroke: theme.selection, anchorStroke: theme.selection, anchorFill: theme.bg2d });
    this.fit();
  }

  /** The selected things that the mouse can move. */
  private movable(): Item[] {
    const { selected, snapshot } = this.st;
    if (!snapshot) return [];
    return selected
      .filter((ref) => !isLocked(snapshot, ref))
      .flatMap((ref) => this.items.filter((item) => same(item.ref, ref)));
  }

  /** Shows the handles there is room for between which the thing itself can be taken. */
  private fit(): void {
    const [item, ...more] = this.movable();
    const one = item && !more.length && this.st.selected.length === 1 && item.sides !== "none" ? item : undefined;
    const [w, h] = one ? [one.xs, one.ys].map(([from, to], i) => (to - from) * one.scale[i] * this.st.view.ppm) : [];
    const each = one?.sides === "each";
    this.handles.setAttrs({
      resizeEnabled: !!one,
      enabledAnchors: [
        ...(Math.min(w, h) >= 16 ? CORNERS : []),
        ...(each && w >= 40 ? ["middle-left", "middle-right"] : []),
        ...(each && h >= 40 ? ["top-center", "bottom-center"] : []),
      ],
    });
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
    for (const item of this.items) if (item.ref.kind === "robot") this.place(item, item.pose);
    this.fit();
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
    const snap = st.snapshot;
    if (!snap) return;
    const labels = this.items.map((item): Label => {
      const own = labelOf(st, snap, item.ref, theme);
      return { ...own, over: this.outlineOf(item).map(([x, y]) => px(x, y)) };
    });
    this.names.write(labels, theme.bg2d, 3);
  }

  /** Its outline where it is now, in the world. */
  private outlineOf(item: Item): Point[] {
    const turn = deg2rad(heading(item.pose));
    const [c, s] = [Math.cos(turn), Math.sin(turn)];
    const [sx, sy] = item.scale.map((v) => v * this.signScale(item));
    const [px, py] = item.pose.p;
    const points: Point[] = item.outline.length ? item.outline : [[0, 0]];
    return points.map(([x, y]) => [px + c * sx * x - s * sy * y, py + s * sx * x + c * sy * y]);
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

  /** What is there, and whose and which part of it that is; a handle is nobody's. */
  private under([x, y]: Point): { node: Shape | null; item?: Item; part?: string } {
    const node = this.stage.getIntersection({ x, y });
    const item = node ? this.items.find((it) => it.parts.has(node)) : undefined;
    return { node, item, part: node ? item?.parts.get(node) : undefined };
  }

  private press(ev: MouseEvent): void {
    const snap = this.st.snapshot;
    if (this.gesture || !snap) return;
    if (ev.button) ev.preventDefault(); // the middle one would scroll by itself
    this.stage.draw(); // what changed since the last frame is there to be hit too
    const at = this.at(ev);
    const begun = ev.button === 0 ? this.begin(snap, at, ev) : this.pan(at);
    this.gesture = { ...begun, from: at, button: ev.button, begun: false };
  }

  /** What a press of the left button there begins. */
  private begin(snap: EditorSnapshot, at: Point, ev: MouseEvent): Gesture {
    const { st } = this;
    const { node, item, part } = this.under(at);
    const choose = (refs: ThingRef[], part?: string) => () => {
      select(st, refs, part);
      this.mark();
      this.deps.selected();
    };
    if (!item && node) return node.hasName("rotater") ? this.turn(snap, at) : this.pull(node.name().split(" ")[0], at);
    const others = st.selected.filter((ref) => !item || !same(ref, item.ref));
    const chosen = others.length < st.selected.length;
    if (ev.shiftKey) {
      const click = item ? choose(chosen ? others : [...st.selected, item.ref]) : undefined;
      return { ...(snap.options.viewOnly ? this.pan(at) : this.box(at)), click };
    }
    if (!item) return { ...this.pan(at), click: choose([]) };
    // a second click is on what of it is under the pointer, a third on all of it; one on one of several on that alone
    const click = chosen ? choose([item.ref], others.length || part === st.part ? undefined : part) : undefined;
    if (snap.options.viewOnly) return { ...this.pan(at), click: click ?? choose([item.ref]) };
    if (!chosen) choose([item.ref])();
    return { ...this.drag(snap, item, at), click };
  }

  private move(ev: MouseEvent): void {
    const { gesture } = this;
    if (this.st.mode !== "2d") return;
    const at = this.at(ev);
    this.deps.pointed(...this.world(at));
    if (!gesture) {
      if (!this.container.contains(ev.target as Node)) return;
      const { viewOnly } = this.st.snapshot?.options ?? { viewOnly: true };
      this.point(viewOnly ? "grab" : ev.shiftKey ? "crosshair" : this.under(at).item ? "move" : "grab", false);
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
    const told = gesture.begun && !!gesture.drop?.();
    this.fit();
    this.deps.settled(told);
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
  private box(from: Point): Gesture {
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
            !isLocked(st.snapshot!, item.ref) &&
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
  private carry(
    snap: EditorSnapshot,
    cursor: string,
    way: (at: Point, ev: MouseEvent) => (pose: Pose) => Pose,
  ): Gesture {
    const taken = this.movable();
    const refs = taken.map((item) => item.ref);
    const first = outermost(snap, refs);
    const following = below(snap, refs);
    const start = new Map(
      this.items
        .filter((item) => taken.includes(item) || following.some((ref) => same(ref, item.ref)))
        .map((item) => [item, item.pose]),
    );
    const solid = [...start.keys()].filter((item) => isSolid(item.ref));
    const inWorld = snap.runtime.paused && solid.length > 0; // a world that runs has its own say on where things are
    const now = (): EditorToHostMessage => ({ type: "previewMove", places: solid.map(placement) });
    let alone = false;
    const put = (to: (pose: Pose) => Pose): void =>
      start.forEach((pose, item) => this.place(item, alone && !taken.includes(item) ? pose : to(pose)));
    const back = (): void => {
      put((pose) => pose);
      if (inWorld) this.previews.showNow(now());
    };
    return {
      cursor,
      follow: (at, ev) => {
        alone = ev.ctrlKey || ev.metaKey || !snap.options.childrenFollow;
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
  private drag(snap: EditorSnapshot, item: Item, from: Point): Gesture {
    const [x, y] = this.world(from);
    const [ox, oy] = item.pose.p;
    return this.carry(snap, "move", (at) => {
      const [x2, y2] = this.world(at);
      const step = this.deps.gridStep();
      const by: Vec3 = [snapValue(ox + x2 - x, step) - ox, snapValue(oy + y2 - y, step) - oy, 0];
      return (pose) => ({ ...pose, p: add(pose.p, by) });
    });
  }

  /** One thing turns about its origin, to a whole degree or, with Shift, to one in 15; several about their middle. */
  private turn(snap: EditorSnapshot, from: Point): Gesture {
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
    return this.carry(snap, "grabbing", (at, ev) => {
      const step = ev.shiftKey ? 15 : 1;
      const q = about([0, 0, 1], Math.round((was + angle(at) - first) / step) * step - was);
      return (pose) => ({ p: add([x, y, 0], rotate(q, add(pose.p, back))), q: times(q, pose.q) });
    });
  }

  /** A side or a corner of the selected object goes with the pointer, on the grid, while the other side stays. */
  private pull(handle: string, from: Point): Gesture {
    const [item] = this.movable();
    const { pose, xs, ys } = item;
    const [height, width] = handle.split("-");
    const signs = [{ left: -1, right: 1 }[width] ?? 0, { bottom: -1, top: 1 }[height] ?? 0];
    const local = (at: Point): Vec3 => {
      const [x, y] = this.world(at);
      return rotate(about([0, 0, 1], -heading(pose)), add([x, y, 0], [-pose.p[0], -pose.p[1], 0]));
    };
    const sizes = [xs[1] - xs[0], ys[1] - ys[0]];
    const stays = [xs, ys].map(([low, high], i) => (signs[i] < 0 ? high : low));
    const pulled = local(from);
    const factor = (i: number, by: number): number => {
      const size = snapValue(sizes[i] + signs[i] * by, this.deps.gridStep());
      return Math.max(size, SMALLEST) / sizes[i];
    };
    let scale: Point = [1, 1];
    return {
      cursor: getComputedStyle(this.stage.container().firstElementChild!).cursor,
      follow: (at, ev) => {
        const now = local(at);
        const by = [now[0] - pulled[0], now[1] - pulled[1]];
        if (item.sides === "together" || (ev.shiftKey && signs[0] && signs[1])) {
          // along the diagonal: how much of the way to the corner it is
          const along = (by[0] * signs[0] * sizes[0] + by[1] * signs[1] * sizes[1]) / Math.hypot(...sizes) ** 2;
          const all = factor(0, signs[0] * along * sizes[0]);
          scale = [all, all];
        } else scale = [0, 1].map((i) => (signs[i] ? factor(i, by[i]) : 1)) as Point;
        const [dx, dy] = scale.map((s, i) => stays[i] * (1 - s));
        this.place(item, { ...pose, p: add(pose.p, rotate(about([0, 0, 1], heading(pose)), [dx, dy, 0])) }, scale);
      },
      drop: () => {
        if (scale.every((s) => Math.abs(s - 1) < 1e-9)) return false;
        const size: Point = [sizes[0] * scale[0], sizes[1] * scale[1]];
        this.deps.post({ type: "resize", place: placement(item), size });
        return true;
      },
      cancel: () => this.place(item, pose),
    };
  }
}
