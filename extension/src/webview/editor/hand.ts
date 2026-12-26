// The mouse on the plan and in the 3D preview alike: what a press takes hold of goes with the pointer, until it is let go
// or given up. What is pulled or carried is shown as it will be, ahead of world.yaml, which has it once it is let go.

import { jointStart, objectAt } from "../../shared/assembly";
import { type Grip, reach } from "../../shared/handles";
import { add, compose, type Pose, relative, roundVec, samePose, turnOf } from "../../shared/pose";
import type { Vec3, WorldObject } from "../../shared/types";
import {
  type Edit,
  type EditorToHostMessage,
  isSolid,
  type Placement,
  same,
  type ThingRef,
} from "../../shared/webview_protocol";
import { cursorOf, type Eye, type GripsOver } from "./grips";
import type { Point } from "./labels";
import { Previews } from "./previews";
import type { Shown } from "./shown";
import { click, type EditorState, hold, movable } from "./state";

/** What a press began, until it is let go. */
export interface Gesture {
  /** The press was this and no more: the pointer stayed where it was. */
  click?: () => void;
  /** The pointer is elsewhere now. */
  follow?: (at: Point, ev: MouseEvent) => void;
  /** It is let go; whether the host was told of a change, and answers with a new snapshot. */
  drop?: () => boolean;
  /** It never was. */
  cancel?: () => void;
  cursor: string;
}

/** What the mouse is on. */
export interface Surface {
  readonly el: HTMLElement;
  readonly eye: Eye;
  /** What a click there is on: a thing that is not locked, and which part of it. */
  found: (world: Shown, at: Point) => { ref: ThingRef; part?: string } | undefined;
  /** What a press there begins that is on no grip. */
  begin: (world: Shown, at: Point, ev: MouseEvent) => Gesture;
  /** What the pointer looks like there while it holds nothing, and is on no grip. */
  hover: (at: Point, ev: MouseEvent) => string;
}

export interface HandDeps {
  post: (m: EditorToHostMessage) => void;
  gridStep: () => number;
  /** The mouse selected something else. */
  selected: () => void;
  /** What it holds makes another world: st.world is that. */
  held: () => void;
  /** It holds nothing any more; `told`: the host answers it with a snapshot. */
  settled: (told: boolean) => void;
}

const STILL = 3; // px: a press that goes no further is a click

/** A place as the host is told it: finer than world.yaml has it. */
const placement = (ref: ThingRef, { p, q }: Pose): Placement => ({
  ...ref,
  position: roundVec(p, 6),
  ...turnOf(q, 6),
});

export class Hand {
  private readonly previews: Previews;
  private gesture: (Gesture & { from: Point; button: number; begun: boolean }) | undefined;

  constructor(
    private readonly on: Surface,
    private readonly grips: GripsOver,
    private readonly st: EditorState,
    private readonly deps: HandDeps,
  ) {
    this.previews = new Previews(deps.post);
    on.el.addEventListener("mousedown", (ev) => this.press(ev));
    window.addEventListener("mousemove", (ev) => this.move(ev));
    window.addEventListener("mouseup", (ev) => this.release(ev));
  }

  /** It holds something: what is shown can be ahead of world.yaml. */
  get busy(): boolean {
    return !!this.gesture;
  }

  /** Where an event is on the canvas (px). */
  at(ev: MouseEvent): Point {
    const { left, top } = this.on.el.getBoundingClientRect();
    return [ev.clientX - left, ev.clientY - top];
  }

  private press(ev: MouseEvent): void {
    const { world } = this.st;
    if (this.gesture || !world) return;
    if (ev.button) ev.preventDefault(); // the middle one would scroll by itself
    const at = this.at(ev);
    const handle = ev.button ? undefined : this.grips.of(at);
    const gesture = handle
      ? { ...handle.take(at), click: () => this.click(world, at, ev, true) }
      : this.on.begin(world, at, ev);
    this.gesture = { ...gesture, from: at, button: ev.button, begun: false };
  }

  /** Selects what is there. `onGrip`: a grip is in the way of nothing that can be selected, but a click on it that is on
   * nothing else is no click beside everything. */
  click(world: Shown, at: Point, ev: MouseEvent, onGrip = false): void {
    const { st, on, deps } = this;
    const found = on.found(world, at);
    if (onGrip && !found) return;
    click(st, found, ev.shiftKey);
    deps.selected();
  }

  private move(ev: MouseEvent): void {
    const { gesture, on } = this;
    if (on.el.hidden) return;
    const at = this.at(ev);
    if (!gesture) {
      const here = on.el.contains(ev.target as Node);
      const handle = here ? this.grips.of(at) : undefined;
      this.grips.mark(handle);
      if (!here) return;
      on.el.title = handle?.grip.label ?? "";
      this.point(handle ? cursorOf(handle.grip, on.eye) : on.hover(at, ev), false);
      return;
    }
    if (!ev.buttons) return this.end(); // let go where this page did not hear of it
    const [dx, dy] = [at[0] - gesture.from[0], at[1] - gesture.from[1]];
    if (!gesture.begun && Math.hypot(dx, dy) < STILL) return;
    gesture.begun = true;
    this.point(gesture.cursor, true);
    gesture.follow?.(at, ev);
  }

  private release(ev: MouseEvent): void {
    const { gesture } = this;
    if (ev.button !== gesture?.button) return;
    if (gesture.begun) gesture.follow?.(this.at(ev), ev); // Ctrl may have been let go of since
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
    const { el } = this.on;
    el.style.cursor = cursor;
    el.classList.toggle("held", held);
  }

  // -------------------------------------------------------------------------------------- what makes another world

  /** By what the pointer makes of the world, which is nothing where all is as it was. `preview`: what a paused world is
   * told of that. */
  private holding(
    cursor: string,
    make: (at: Point, ev: MouseEvent) => Edit | undefined,
    preview: () => EditorToHostMessage | undefined,
    pulled?: Grip<unknown>,
  ): Gesture {
    const { st, deps, previews, grips } = this;
    const { paused } = st.world?.snapshot.runtime ?? {}; // a world that runs has its own say on where things are
    let made: Edit | undefined;
    let told = false;
    const giveUp = (): void => {
      grips.pulled = undefined;
      hold(st);
      const as = told && preview();
      if (as) previews.showNow(as);
      deps.held();
    };
    return {
      cursor,
      follow: (at, ev) => {
        const edit = make(at, ev);
        if (!hold(st, edit)) return; // that cannot be: it stays as it is
        made = edit;
        grips.pulled = pulled;
        const as = paused && preview();
        if (as) previews.show(as);
        told ||= !!as;
        deps.held();
      },
      drop: () => {
        if (!made) {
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

  /** What stands in the frame of what is moved stays where it is: with Ctrl, or by the toolbar's switch. */
  private isAlone(world: Shown, ev: MouseEvent): boolean {
    return ev.ctrlKey || ev.metaKey || !world.snapshot.options.childrenFollow;
  }

  /** Where a grip gets as the pointer goes on from where it was pressed. */
  private towards(grip: Grip<unknown>, from: Point): (at: Point) => Vec3 {
    const { eye } = this.on;
    const start = reach(grip, eye.sight(from)) ?? grip.at;
    const back: Vec3 = [-start[0], -start[1], -start[2]];
    return (at) => add(grip.at, add(reach(grip, eye.sight(at)) ?? start, back));
  }

  /** The selected things go where `way` takes them, with what stands in their frames, or without. */
  carry(
    world: Shown,
    cursor: string,
    way: (at: Point, ev: MouseEvent) => (pose: Pose) => Pose,
    pulled?: Grip<unknown>,
  ): Gesture {
    const { st } = this;
    const taken = movable(st);
    const first = world.outermost(taken);
    const were = taken.map((ref) => ({ ref, pose: world.pose(ref) }));
    // what is held by another thing goes with that
    const solid = [...taken, ...world.below(taken)].filter((ref) => isSolid(ref) && !world.isHeld(ref));
    return this.holding(
      cursor,
      (at, ev) => {
        const alone = this.isAlone(world, ev);
        const to = way(at, ev);
        const places = were.map(({ ref, pose }) => ({ ref, was: pose, is: to(pose) }));
        if (places.every(({ was, is }) => samePose(was, is))) return undefined;
        const own = places.filter(({ ref }) => alone || first.some((it) => same(it, ref)));
        return { type: "move", places: own.map(({ ref, is }) => placement(ref, is)), alone };
      },
      () => {
        const { world } = st;
        if (!world || !solid.length) return undefined;
        return { type: "previewMove", places: solid.map((ref) => placement(ref, world.pose(ref))) };
      },
      pulled,
    );
  }

  /** The same, by something that moves or turns what stands at `start`, on the grid. */
  lead(world: Shown, whole: Grip<Pose>, start: Pose, from: Point): Gesture {
    const { on, deps } = this;
    const grip = whole.taken?.(on.eye.sight(from)) ?? whole;
    const to = this.towards(grip, from);
    const way = (at: Point, ev: MouseEvent) => {
      const is = grip.pull(to(at), deps.gridStep(), ev.shiftKey);
      return (pose: Pose) => compose(is, relative(start, pose));
    };
    return this.carry(world, cursorOf(grip, on.eye), way, whole);
  }

  /** A grip of the selected thing goes with the pointer, on the grid. */
  pull(world: Shown, whole: Grip, from: Point): Gesture {
    const { st, deps, on } = this;
    const [ref] = st.selected;
    const grip = whole.taken?.(on.eye.sight(from)) ?? whole;
    const to = this.towards(grip, from);
    const written = JSON.stringify(world.entry(ref));
    return this.holding(
      cursorOf(grip, on.eye),
      (at, ev) => {
        const entry = grip.pull(to(at), deps.gridStep(), ev.shiftKey);
        if (JSON.stringify(entry) === written) return undefined;
        return { type: "update", ref, entry, stays: this.isAlone(world, ev) ? "all" : grip.stays };
      },
      () => {
        const { joint } = grip;
        const spec = joint && objectAt({ [ref.name]: st.world?.entry(ref) as WorldObject }, joint)?.joint;
        return spec ? { type: "previewJoint", joint, position: jointStart(spec) } : undefined;
      },
      whole,
    );
  }
}
