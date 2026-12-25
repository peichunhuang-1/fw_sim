// What the World Editor's page shows: the last snapshot of the world, what is selected of it, and from where it is seen.
// Everything placed is a thing here, whatever its section of world.yaml.

import { assemble, type Assembly, objectAt, sizeOf } from "../../shared/assembly";
import { DEFAULT_OBJECT_BBOX } from "../../shared/constants";
import { compose, HERE, type Pose, poseOf, relative, turnOf } from "../../shared/pose";
import type { Vec3, WorldObject, WorldRobot } from "../../shared/types";
import { type EditorSnapshot, isSolid, same, type ThingRef } from "../../shared/webview_protocol";

/** Where the plan is looked at: the point in its middle (m), and pixels per metre. */
export interface View {
  cx: number;
  cy: number;
  ppm: number;
}

export interface EditorState {
  snapshot: EditorSnapshot | null;
  mode: "2d" | "3d";
  /** The others are lined up with the first. */
  selected: ThingRef[];
  /** What is meant of the one object that is selected ("door/leaf"); without: all of it. */
  part?: string;
  /** A joint while its slider is held: ahead of world.yaml. */
  joint?: { path: string; position: number };
  view: View;
}

const START: View = { cx: 0, cy: 0, ppm: 48 };
export const startView = (): View => ({ ...START });
export const createEditorState = (): EditorState => ({ snapshot: null, mode: "2d", selected: [], view: startView() });

export const deg2rad = (d: number): number => (d * Math.PI) / 180;
export const rad2deg = (r: number): number => (r * 180) / Math.PI;
export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------------------------------------------- the things

const SECTIONS = { object: "objects", layout: "layout", robot: "robots" } as const;

/** All that is on the plan. */
export const thingsOf = (snap: EditorSnapshot): ThingRef[] =>
  (["layout", "object", "robot"] as const).flatMap((kind) =>
    Object.keys(snap[SECTIONS[kind]]).map((name) => ({ kind, name })),
  );

/** A thing as it is in the world; a layout entry as the group it stands for. */
export function entryOf(snap: EditorSnapshot | null, { kind, name }: ThingRef): WorldObject | WorldRobot | undefined {
  return snap && kind !== "view" ? snap[SECTIONS[kind]][name] : undefined;
}

export const isLocked = (snap: EditorSnapshot, ref: ThingRef): boolean => !!entryOf(snap, ref)?.locked;

/** What a thing is made of, and its joints, in the world; of a robot only its sign is drawn. */
export function assemblyOf(snap: EditorSnapshot, ref: ThingRef): Assembly {
  const o = entryOf(snap, ref);
  if (!o || !isSolid(ref)) return { parts: [], joints: [], frames: {} };
  return assemble(ref.name, o, (it) =>
    sizeOf(it, (model) => snap.models[model.asset ?? ""]?.size ?? DEFAULT_OBJECT_BBOX),
  );
}

/** The frame a parent's name stands for ("desk", "door/leaf"), in the world; without one the world's own. */
export function frameOf(snap: EditorSnapshot, path: string | undefined): Pose {
  if (!path) return HERE;
  const [name] = path.split("/");
  return assemblyOf(snap, { kind: name in snap.layout ? "layout" : "object", name }).frames[path] ?? HERE;
}

/** Whether a thing stands in the frame of one of these, however deep. */
function isBelow(snap: EditorSnapshot, ref: ThingRef, names: Set<string>): boolean {
  for (let o = entryOf(snap, ref); o?.parent;) {
    const [up] = o.parent.split("/");
    if (names.has(up)) return true;
    o = snap.objects[up] ?? snap.layout[up];
  }
  return false;
}
const namesOf = (refs: ThingRef[]): Set<string> => new Set(refs.filter(isSolid).map((r) => r.name));

/** All that stands in the frames of some things, and in the frames of that. */
export const below = (snap: EditorSnapshot, refs: ThingRef[]): ThingRef[] =>
  thingsOf(snap).filter((ref) => isBelow(snap, ref, namesOf(refs)));

/** Of some things those that are in the frame of no other of them. */
export const outermost = (snap: EditorSnapshot, refs: ThingRef[]): ThingRef[] =>
  refs.filter((ref) => !isBelow(snap, ref, namesOf(refs)));

/** Everything that can be a parent, by the name it is given by: whole things, and the parts of objects. */
export const framesIn = (snap: EditorSnapshot): string[] => [
  ...Object.keys(snap.objects).flatMap((name) => Object.keys(assemblyOf(snap, { kind: "object", name }).frames)),
  ...Object.keys(snap.layout),
];

// ------------------------------------------------------------------------------------------------- the selection

export const isSelected = (st: EditorState, ref: ThingRef): boolean => st.selected.some((s) => same(s, ref));

/** Whether what is at `path` is what is meant of the selected object, or in it. */
export const isPartSelected = ({ part }: EditorState, path: string): boolean =>
  part !== undefined && (path === part || path.startsWith(`${part}/`));

/** `part`: of the one object; its own name is all of it. */
export function select(st: EditorState, refs: ThingRef[], part?: string): void {
  st.selected = refs;
  st.part = refs.length === 1 && refs[0].kind === "object" && part !== refs[0].name ? part : undefined;
}

/** With a part selected none: the whole object would go, which is not what is marked. */
export const canDelete = (st: EditorState): boolean => st.selected.length > 0 && !st.part;

/** Changes an object, and brings along what stands in its frames. */
function bringing(snap: EditorSnapshot, name: string, change: () => void): void {
  const children = thingsOf(snap).flatMap((ref) => {
    const o = entryOf(snap, ref);
    return o?.parent?.split("/")[0] === name ? [{ ref, o, on: relative(frameOf(snap, o.parent), poseOf(o)) }] : [];
  });
  change();
  for (const { ref, o, on } of children) {
    bringing(snap, isSolid(ref) ? ref.name : "", () => {
      const { p, q } = compose(frameOf(snap, o.parent), on);
      Object.assign(o, { yaw: undefined, rotation: undefined, position: p, ...turnOf(q, 6) });
    });
  }
}

/** A slider holds a joint there. */
export function holdJoint(st: EditorState, path: string, position: number): void {
  st.joint = { path, position };
  const snap = st.snapshot;
  const joint = objectAt(snap?.objects ?? {}, path)?.joint;
  if (snap && joint) bringing(snap, path.split("/")[0], () => (joint.start = position));
}

/** Takes a snapshot in place of the last; what is no longer there is not selected either. */
export function takeSnapshot(st: EditorState, snapshot: EditorSnapshot, selected = st.selected): void {
  st.snapshot = snapshot;
  const { joint, part } = st;
  if (joint) holdJoint(st, joint.path, joint.position);
  const still = part && objectAt(snapshot.objects, part) && selected[0]?.name === part.split("/")[0];
  select(
    st,
    selected.filter((ref) => entryOf(snapshot, ref)),
    still ? part : undefined,
  );
}

// ---------------------------------------------------------------------------------------------------- the colours

type Rgb = [number, number, number]; // 0 to 1
const MODEL: Rgb = [0.36, 0.47, 0.72];
const GROUND: Rgb = [0.29, 0.31, 0.35];
const FILE: Rgb = [0.29, 0.55, 0.56];
const OTHER: Rgb = [0.25, 0.56, 0.77];

/** What an object that is no group is drawn in: its own colour, else one by where its shape comes from. */
export function colorOf(snap: EditorSnapshot, o: WorldObject): Rgb {
  if (o.color) return [o.color[0], o.color[1], o.color[2]];
  if (o.asset) return snap.models[o.asset]?.ground ? GROUND : MODEL;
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
    stroke: v("--canvas-stroke", "#d8e4f5"),
    selection: v("--canvas-selection", "#ffd166"),
    selectionSoft: v("--canvas-selection-soft", "#ffe9a8"),
    frontBar: v("--canvas-front-bar", "rgba(255,255,255,0.82)"),
  };
}

/** The colour of the worst a check found about a thing: an error's, a warning's, or none. */
export function problemColor(snap: EditorSnapshot, { name }: ThingRef): string | undefined {
  const all = (snap.problems[name] ?? []).map((p) => p.severity);
  return all.includes("error") ? "#f14c4c" : all.includes("warning") ? "#e5a33a" : undefined;
}
