// What the World Editor's page shows: the world, what is selected of it, and from where it is seen. Everything placed is a
// thing here, whatever its section of world.yaml.

import { objectAt } from "../../shared/assembly";
import { count } from "../../shared/format";
import type { Vec3, WorldObject } from "../../shared/types";
import {
  type Edit,
  type EditorProblem,
  type EditorSceneState,
  type EditorSnapshot,
  same,
  type ThingRef,
} from "../../shared/webview_protocol";
import { Shown } from "./shown";

/** Where the plan is looked at: the point in its middle (m), and pixels per metre. */
export interface View {
  cx: number;
  cy: number;
  ppm: number;
}

export interface EditorState {
  /** The world as it is shown; null: not known yet. */
  world: Shown | null;
  /** What is held makes this of it: ahead of world.yaml. */
  draft?: Edit;
  mode: "2d" | "3d";
  /** What there is on what is selected in 3D: arrows along the axes, rings about them, or the grips of its shape. */
  tool: "move" | "turn" | "shape";
  /** The others are lined up with the first. */
  selected: ThingRef[];
  /** What is meant of the one object that is selected ("door/leaf"); without: all of it. */
  part?: string;
  view: View;
}

const START: View = { cx: 0, cy: 0, ppm: 48 };
export const startView = (): View => ({ ...START });
export const createEditorState = (): EditorState => ({
  world: null,
  mode: "2d",
  tool: "move",
  selected: [],
  view: startView(),
});

export const deg2rad = (d: number): number => (d * Math.PI) / 180;
export const rad2deg = (r: number): number => (r * 180) / Math.PI;
export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

// ------------------------------------------------------------------------------------- what is held, what is selected

/** Shows what is held ahead of world.yaml, or nothing any more; whether that can be: if not, all stays as it is shown. */
export function hold(st: EditorState, draft?: Edit): boolean {
  if (!st.world) return false;
  try {
    st.world = new Shown(st.world.snapshot, draft);
    st.draft = draft;
    return true;
  } catch {
    return false;
  }
}

export const isSelected = (st: EditorState, ref: ThingRef): boolean => st.selected.some((s) => same(s, ref));

/** Whether what is at `path` is what is meant of the selected object, or in it. */
export const isPartSelected = ({ part }: EditorState, path: string): boolean =>
  part !== undefined && (path === part || path.startsWith(`${part}/`));

/** `part`: of the one object; its own name is all of it. */
export function select(st: EditorState, refs: ThingRef[], part?: string): void {
  st.selected = refs;
  st.part = refs.length === 1 && refs[0].kind === "object" && part !== refs[0].name ? part : undefined;
}

/** What a click selects: a thing; once more what of it is under the pointer; a third time all of it again. `more`: one
 * more thing, or one less. A click on nothing selects nothing. */
export function click(st: EditorState, on: { ref: ThingRef; part?: string } | undefined, more: boolean): void {
  const others = st.selected.filter((ref) => !on || !same(ref, on.ref));
  const chosen = others.length < st.selected.length;
  if (more) {
    if (on) select(st, chosen ? others : [...st.selected, on.ref]);
  } else if (!on) select(st, []);
  else select(st, [on.ref], chosen && !others.length && on.part !== st.part ? on.part : undefined);
}

/** The selected things that the mouse can move; those that are locked it cannot. */
export const movable = ({ world, selected }: EditorState): ThingRef[] =>
  world && !world.snapshot.options.viewOnly ? selected.filter((ref) => world.has(ref) && !world.isLocked(ref)) : [];

/** With a part selected none: the whole object would go, which is not what is marked. */
export const canDelete = (st: EditorState): boolean => st.selected.length > 0 && !st.part;

/** Takes a snapshot in place of the last; what is no longer there is not selected either. */
export function takeSnapshot(st: EditorState, snapshot: EditorSnapshot, selected = st.selected): void {
  const { draft, part } = st;
  const world = new Shown(snapshot);
  st.world = world;
  if (draft && !hold(st, draft)) st.draft = undefined;
  const still = part && objectAt(snapshot.scene.objects, part) && selected[0]?.name === part.split("/")[0];
  select(
    st,
    selected.filter((ref) => world.has(ref)),
    still ? part : undefined,
  );
}

// ---------------------------------------------------------------------------------------------------- the colours

/** "3 objects · 1 robot · 2 views" */
export const countsOf = ({ objects, robots, views }: EditorSceneState): string =>
  [
    count(Object.keys(objects).length, "object"),
    count(Object.keys(robots).length, "robot"),
    ...(Object.keys(views).length ? [count(Object.keys(views).length, "view")] : []),
  ].join(" · ");

/** Of the axes, and of what goes along one or about it. */
export const AXIS_COLORS = { X: "#d9534f", Y: "#5cb85c", Z: "#4ea1ff" } as const;

type Rgb = [number, number, number]; // 0 to 1
const MODEL: Rgb = [0.36, 0.47, 0.72];
const GROUND: Rgb = [0.29, 0.31, 0.35];
const FILE: Rgb = [0.29, 0.55, 0.56];
const OTHER: Rgb = [0.25, 0.56, 0.77];

/** What an object that is no group is drawn in: its own colour, else one by where its shape comes from. */
export function colorOf(world: Shown, o: WorldObject): Rgb {
  if (o.color) return [o.color[0], o.color[1], o.color[2]];
  if (o.asset) return world.model(o)?.placement === "ground" ? GROUND : MODEL;
  return o.file ? FILE : OTHER;
}

const bytes = (c: readonly number[]): number[] => c.slice(0, 3).map((v) => Math.round(clamp(v, 0, 1) * 255));
export const colorCss = (c: readonly number[], alpha: number): string => `rgba(${bytes(c).join(",")},${alpha})`;
export const rgbToHex = (c: readonly number[]): string =>
  `#${bytes(c)
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;

export function hexToRgb(hex: string): Vec3 {
  const at = (i: number) => Math.round((parseInt(hex.slice(i, i + 2), 16) / 255) * 1000) / 1000;
  return [at(1), at(3), at(5)];
}

export interface CanvasTheme {
  bg2d: string;
  bg3d: string;
  gridMajor: string;
  gridMinor: string;
  axisText: string;
  label: string;
  labelSelected: string;
  robotLabel: string;
  viewLabel: string;
  stroke: string;
  selection: string;
  selectionSoft: string;
  frontBar: string;
}

export function readCanvasTheme(): CanvasTheme {
  const s = getComputedStyle(document.body);
  const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    bg2d: v("--canvas-bg", "#13161c"),
    bg3d: v("--canvas-bg-3d", "#11141a"),
    gridMajor: v("--grid-major", "#262d3b"),
    gridMinor: v("--grid-minor", "#1b202a"),
    axisText: v("--canvas-muted", "#8a96a8"),
    label: v("--canvas-label", "#dce6f5"),
    labelSelected: v("--canvas-label-sel", "#ffe599"),
    robotLabel: v("--canvas-robot-label", "#ffd099"),
    viewLabel: v("--canvas-view-label", "#d3c2ff"),
    stroke: v("--canvas-stroke", "#d8e4f5"),
    selection: v("--canvas-selection", "#ffd166"),
    selectionSoft: v("--canvas-selection-soft", "#ffe9a8"),
    frontBar: v("--canvas-front-bar", "rgba(255,255,255,0.82)"),
  };
}

/** What the check found about a thing. It says nothing of views, and one can be called as something else is. */
export const problemsOf = ({ snapshot }: Shown, { kind, name }: ThingRef): EditorProblem[] =>
  kind === "view" ? [] : (snapshot.problems[name] ?? []);

/** The colour of the worst a check found about a thing: an error's, a warning's, or none. */
export function problemColor(world: Shown, ref: ThingRef): string | undefined {
  const all = problemsOf(world, ref).map((p) => p.severity);
  return all.includes("error") ? "#f14c4c" : all.includes("warning") ? "#e5a33a" : undefined;
}
