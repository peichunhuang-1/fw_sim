// Mutable interactive state, coordinate transforms, hit testing, and color helpers for the World Editor webview.

import { assemble, type Assembly, type AssemblyPart, corners, inside, objectAt, outline } from "../../shared/assembly";
import type { Vec3, WorldObject, WorldRobot } from "../../shared/types";
import type { EditorSnapshot, SelectionRef } from "../../shared/webview_protocol";

export interface Cam2d {
  cx: number;
  cy: number;
  ppm: number;
}

export interface Cam3d {
  yaw: number;
  pitch: number;
  dist: number;
  tx: number;
  ty: number;
  tz: number;
}

export type DragState =
  | { type: "orbit3d"; sx: number; sy: number; yaw0: number; pitch0: number }
  | { type: "pan2d"; sx: number; sy: number; cx0: number; cy0: number }
  | { type: "rotate"; kind: "object" | "robot"; name: string; changed: boolean }
  | {
      type: "move";
      kind: "object" | "robot";
      name: string;
      offX: number;
      offY: number;
      changed: boolean;
      /** what of the object was under the pointer: selected when it is let go where it was pressed */
      part?: string;
    }
  | { type: "joint"; name: string; joint: string };

export interface EditorState {
  snapshot: EditorSnapshot | null;
  mode: "2d" | "3d";
  selected: SelectionRef | null;
  /** Additional objects selected via Shift+click for align / distribute; `selected` is the first. */
  extra: string[];
  cam2d: Cam2d;
  cam3d: Cam3d;
  drag: DragState | null;
  lastPreviewTs: number;
}

export const DEFAULT_CAM2D = (): Cam2d => ({ cx: 0, cy: 0, ppm: 48 });
export const DEFAULT_CAM3D = (): Cam3d => ({
  yaw: -Math.PI * 0.72,
  pitch: 0.62,
  dist: 14,
  tx: 0,
  ty: 0,
  tz: 0.5,
});

export function createEditorState(): EditorState {
  return {
    snapshot: null,
    mode: "2d",
    selected: null,
    extra: [],
    cam2d: DEFAULT_CAM2D(),
    cam3d: DEFAULT_CAM3D(),
    drag: null,
    lastPreviewTs: 0,
  };
}

export const deg2rad = (d: number): number => (d * Math.PI) / 180;
export const rad2deg = (r: number): number => (r * 180) / Math.PI;
export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export function colorCss(c: readonly number[] | undefined, fallback: string): string {
  if (!Array.isArray(c) || c.length < 3) return fallback;
  const r = Math.round(clamp(c[0], 0, 1) * 255);
  const g = Math.round(clamp(c[1], 0, 1) * 255);
  const b = Math.round(clamp(c[2], 0, 1) * 255);
  return `rgb(${r},${g},${b})`;
}

export function rgbToHex(c: readonly number[] | undefined): string {
  if (!Array.isArray(c) || c.length < 3) return "#4d9ed1";
  return (
    "#" +
    c
      .slice(0, 3)
      .map((v) =>
        Math.round(clamp(v, 0, 1) * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [
    Math.round((parseInt(h.slice(0, 2), 16) / 255) * 1000) / 1000,
    Math.round((parseInt(h.slice(2, 4), 16) / 255) * 1000) / 1000,
    Math.round((parseInt(h.slice(4, 6), 16) / 255) * 1000) / 1000,
  ];
}

/** The object or robot a selection, a hit or a drag names. */
export function entryOf(snap: EditorSnapshot | null, ref: SelectionRef): WorldObject | WorldRobot | undefined {
  return ref.kind === "object" ? snap?.objects[ref.name] : snap?.robots[ref.name];
}

export function getObjBBox(st: EditorState, name: string): Vec3 {
  return st.snapshot?.objectBboxes[name] ?? [1, 1, 1];
}

/** An object drawn part by part: a group, or one that a joint moves. */
export function assemblyOf(st: EditorState, name: string): Assembly | undefined {
  const o = st.snapshot?.objects[name];
  if (!o || !(o.group || o.joint)) return undefined;
  return assemble(name, o, (part) => sizeOf(st, part));
}

function sizeOf(st: EditorState, o: WorldObject): Vec3 {
  const [x, y, z] = o.scale ?? [1, 1, 1];
  const round = Math.max(x, y);
  if (o.box) return [o.box[0] * x, o.box[1] * y, o.box[2] * z];
  if (o.cylinder) return [2 * o.cylinder.radius * round, 2 * o.cylinder.radius * round, o.cylinder.height * z];
  if (o.sphere) {
    const d = 2 * o.sphere.radius * Math.max(round, z);
    return [d, d, d];
  }
  if (o.plane) return [o.plane[0] * x, o.plane[1] * y, 0.01];
  const [bx, by, bz] = st.snapshot?.assets.find((a) => a.ref === o.asset)?.bbox ?? [0.8, 0.8, 0.8];
  return [bx * x, by * y, bz * z];
}

/** An assembly's rectangle from above, along its object's x and y and from the object's origin. */
export function footprint(o: WorldObject, assembly: Assembly): { x: [number, number]; y: [number, number] } {
  const [c, s] = [Math.cos(deg2rad(o.yaw ?? 0)), Math.sin(deg2rad(o.yaw ?? 0))];
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [px, py] of assembly.parts.flatMap(outline)) {
    const [dx, dy] = [px - o.position[0], py - o.position[1]];
    xs.push(c * dx + s * dy);
    ys.push(c * dy - s * dx);
  }
  if (!xs.length) return { x: [-0.1, 0.1], y: [-0.1, 0.1] };
  return { x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)] };
}

/** How far from an entry's origin its rotation handle stands clear of it. */
export function handleRadius(st: EditorState, ref: SelectionRef): number {
  if (ref.kind === "robot") return 0.35;
  const o = st.snapshot?.objects[ref.name];
  const assembly = assemblyOf(st, ref.name);
  if (o && assembly) {
    const { x, y } = footprint(o, assembly);
    return Math.max(...x.map(Math.abs), ...y.map(Math.abs));
  }
  const bb = getObjBBox(st, ref.name);
  return Math.max(bb[0], bb[1]) * 0.5;
}

const topOf = (part: AssemblyPart): number => Math.max(...corners(part).map((p) => p[2]));
/** The lowest first, as they are drawn. */
export const fromBelow = (parts: AssemblyPart[]): AssemblyPart[] => [...parts].sort((a, b) => topOf(a) - topOf(b));

/** Whether `name` is what is selected of a group, or in it. */
export function isPartSelected(st: EditorState, name: string): boolean {
  const part = st.selected?.part;
  return part !== undefined && (name === part || name.startsWith(`${part}/`));
}

/** With a part selected neither goes: the whole group would, which is not what is marked. */
export const canDelete = (st: EditorState): boolean => !!st.selected && !st.selected.part;
export const canDuplicate = (st: EditorState): boolean => canDelete(st) && st.selected?.kind === "object";

/** A joint's start in the snapshot, ahead of world.yaml while it is dragged. */
export function setJointStart(snap: EditorSnapshot, joint: string, position: number): void {
  const spec = objectAt(snap.objects, joint)?.joint;
  if (spec) spec.start = position;
}

export function worldToScreen(canvas: HTMLCanvasElement, cam: Cam2d, wx: number, wy: number): [number, number] {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  return [w / 2 + (wx - cam.cx) * cam.ppm, h / 2 - (wy - cam.cy) * cam.ppm];
}

export function screenToWorld(canvas: HTMLCanvasElement, cam: Cam2d, sx: number, sy: number): [number, number] {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  return [cam.cx + (sx - w / 2) / cam.ppm, cam.cy - (sy - h / 2) / cam.ppm];
}

export function handlePos2d(
  canvas: HTMLCanvasElement,
  cam: Cam2d,
  pos: Vec3,
  yawDeg: number,
  radiusM: number,
): [number, number] {
  const r = deg2rad(yawDeg || 0);
  const d = Math.max(0.55, radiusM + 0.45);
  return worldToScreen(canvas, cam, pos[0] + Math.cos(r) * d, pos[1] + Math.sin(r) * d);
}

export interface HitResult {
  kind: "object" | "robot";
  name: string;
  part: "body" | "rotate";
  /** of a group: which of its parts */
  child?: string;
}

export function hitTest2d(canvas: HTMLCanvasElement, st: EditorState, sx: number, sy: number): HitResult | null {
  const snap = st.snapshot;
  if (!snap) return null;
  // Rotation handle of currently selected item takes precedence
  if (st.selected) {
    const entry = entryOf(snap, st.selected);
    if (entry) {
      const radius = handleRadius(st, st.selected);
      const [hx, hy] = handlePos2d(canvas, st.cam2d, entry.position, entry.yaw ?? 0, radius);
      if (Math.hypot(sx - hx, sy - hy) <= 10) {
        return { kind: st.selected.kind, name: st.selected.name, part: "rotate" };
      }
    }
  }
  const [wx, wy] = screenToWorld(canvas, st.cam2d, sx, sy);
  for (const [ns, r] of Object.entries(snap.robots)) {
    const dist = Math.hypot(wx - r.position[0], wy - r.position[1]);
    if (dist <= Math.max(0.35, 16 / st.cam2d.ppm)) {
      return { kind: "robot", name: ns, part: "body" };
    }
  }
  const entries = Object.entries(snap.objects).reverse();
  for (const [name, o] of entries) {
    const bb = getObjBBox(st, name);
    const dx = wx - o.position[0];
    const dy = wy - o.position[1];
    const rad = -deg2rad(o.yaw ?? 0);
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
    const assembly = assemblyOf(st, name);
    if (assembly) {
      const child = fromBelow(assembly.parts)
        .reverse()
        .find((part) => inside(outline(part), wx, wy))?.name;
      const { x, y } = footprint(o, assembly);
      const near = 6 / st.cam2d.ppm;
      const over = lx >= x[0] - near && lx <= x[1] + near && ly >= y[0] - near && ly <= y[1] + near;
      if (child ?? over) return { kind: "object", name, part: "body", ...(child ? { child } : {}) };
      continue;
    }
    const hx = Math.max(bb[0] / 2, 10 / st.cam2d.ppm);
    const hy = Math.max(bb[1] / 2, 10 / st.cam2d.ppm);
    if (o.cylinder || o.sphere) {
      if (Math.hypot(dx, dy) <= Math.max(hx, hy)) return { kind: "object", name, part: "body" };
    } else if (Math.abs(lx) <= hx && Math.abs(ly) <= hy) {
      return { kind: "object", name, part: "body" };
    }
  }
  return null;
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
