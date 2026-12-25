// Shared discriminated-union message protocols between the VS Code extension host and its three webviews
// (World Editor, Live View Viewer, Asset Import Dialog). Zero Node or vscode imports so both host and browser compile it.

import type { ImportChoice } from "../authoring/import_args";
import type { Turn } from "./pose";
import type { BackendCapabilities, LayoutEntry, Vec3, World, WorldObject, WorldRobot } from "./types";

// ---------------------------------------------------------------------------------------------------- World Editor

export type PrimitivePaletteKind = "box" | "cylinder" | "sphere" | "plane";
export type ArrangeOp = "alignX" | "alignY" | "distributeX" | "distributeY";
/** What is placed in a world, by its section of world.yaml. */
export type ThingKind = "object" | "layout" | "robot" | "view";
export interface ThingRef {
  kind: ThingKind;
  name: string;
}
export const same = (a: ThingRef, b: ThingRef): boolean => a.kind === b.kind && a.name === b.name;
/** An object or a layout entry: it has a size, and others can stand in its frame. */
export const isSolid = ({ kind }: ThingRef): boolean => kind === "object" || kind === "layout";
/** Where a thing is, or is put, in the world. */
export type Placement = ThingRef & Turn & { position: Vec3 };
/** The commands the editor page has buttons for: the only ones it can run. */
export const EDITOR_COMMANDS = ["fwSim.installLibrary", "fwSim.importAssetFile"] as const;

/** How the editor is set, for this user and world; not in world.yaml. */
export interface EditorOptions {
  /** The mouse moves nothing but the view. */
  viewOnly: boolean;
  /** What stands in the frame of a thing goes with it. */
  childrenFollow: boolean;
}

export interface EditorAssetSummary {
  ref: string;
  library: string;
  id: string;
  name: string;
  category: string;
  scope: "project" | "global";
  bbox: Vec3;
  static: boolean;
  placement?: string;
}

/** A problem the world check found, on the object (top-level name) or robot it names. */
export interface EditorProblem {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
}

export interface EditorSnapshot {
  worldFile: string;
  worldName: string;
  version: number;
  ground: boolean;
  /** Everything as it is in the world: in its frame, heights worked out, a layout entry as the group it stands for. */
  objects: Record<string, WorldObject>;
  layout: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
  /** The same as world.yaml has it: in its parent's frame. */
  written: Pick<World, "objects" | "robots"> & { layout: Record<string, LayoutEntry> };
  /** What goes with its parent while the world runs: that moves, and this is fixed or jointed to it. */
  held: string[];
  /** by object, layout entry or robot name */
  problems: Record<string, EditorProblem[]>;
  assets: EditorAssetSummary[];
  /** What their assets say of the models the world uses, by the names it has for them: how large they are (m), and
   * whether they are ground to stand on. */
  models: Record<string, { size: Vec3; ground: boolean }>;
  canUndo: boolean;
  canRedo: boolean;
  options: EditorOptions;
  runtime: {
    running: boolean;
    paused: boolean;
    backend: string;
    hotEditPose: boolean;
    hotEditTopology: BackendCapabilities["hot_edit_topology"];
  };
}

export type EditorToHostMessage =
  | { type: "ready" }
  | { type: "addObject"; kind: PrimitivePaletteKind | "asset"; ref?: string; x: number; y: number }
  /** What the inspector says of a thing, as world.yaml has it; `alone`: what stands in its frame stays where it is. */
  | { type: "update"; ref: ThingRef; entry: WorldObject | WorldRobot | LayoutEntry; alone: boolean }
  /** `alone`: as in "update". */
  | { type: "move"; places: Placement[]; alone: boolean }
  /** Seen in a paused world while it is dragged: all that moves. */
  | { type: "previewMove"; places: Placement[] }
  /** The size it is pulled to, along its x and y, and where its origin is then. */
  | { type: "resize"; place: Placement; size: [number, number] }
  | { type: "setParent"; things: ThingRef[]; parent?: string }
  | { type: "setLocked"; things: ThingRef[]; locked: boolean }
  /** A joint of object `name`'s ("door/leaf"), in degrees or m: shown while it is dragged, then kept as its start. */
  | { type: "previewJoint"; joint: string; position: number }
  | { type: "commitJoint"; name: string; joint: string; position: number }
  | { type: "duplicate"; things: ThingRef[] }
  | { type: "delete"; things: ThingRef[] }
  | { type: "backAgainst"; ref: ThingRef; alone: boolean }
  | { type: "arrange"; op: ArrangeOp; things: ThingRef[]; alone: boolean }
  | { type: "arrayObject"; name: string; count: number; step: [number, number] }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "options"; options: EditorOptions }
  | { type: "togglePause" }
  | { type: "openCommand"; command: (typeof EDITOR_COMMANDS)[number] };

export type HostToEditorMessage =
  { type: "snapshot"; snapshot: EditorSnapshot; select?: ThingRef[] } | { type: "focus"; ref: ThingRef };

// ---------------------------------------------------------------------------------------------------- Viewer Panel

/** Where a view of world.yaml's is now (open_view's camera, move_view's reply). */
export interface ViewCamera {
  free: boolean;
  position: [number, number, number] | null;
  look_at: [number, number, number];
  fov: number;
}

export interface ViewerStats {
  decoded: number;
  fps: number;
  errors: number;
  queue: number;
}

export interface ViewerWorldStats {
  fps: number;
  sim_hz?: number | null;
  render_ms: number;
  render_scope?: "cpu";
  encode_ms?: number | null;
  kib?: number | null;
  dropped?: number;
  recv: number;
  kibps: number;
}

export type ViewerToHostMessage =
  | { type: "ready" }
  | { type: "size"; width: number; height: number }
  | ({ type: "stats" } & ViewerStats)
  | { type: "error"; text: string }
  | { type: "move"; position: number[]; look_at: number[] }
  | { type: "move"; reset: true };

export type HostToViewerMessage =
  | { type: "stream"; codec: string; width: number; height: number; pixelated: boolean }
  | { type: "frame"; mime?: string; data: Uint8Array | ArrayLike<number> }
  | { type: "au"; data: Uint8Array | ArrayLike<number>; key: boolean; ts: number }
  | { type: "status"; text: string; live: boolean }
  | { type: "camera"; camera: ViewCamera | null }
  | ({ type: "worldStats" } & ViewerWorldStats);

// ---------------------------------------------------------------------------------------------------- Import Panel

/** `fw-sim asset inspect --json`. */
export interface InspectResult {
  file: string;
  faces: number;
  raw_size: number[];
  up: "Y" | "Z";
  up_from: string;
  meters_per_unit: number;
  unit_from: string;
  size_m: number[];
  colors: number;
  /** What of it an import would leave out. */
  warnings?: string[];
  views?: string;
}

export type ImportToHostMessage =
  { type: "import"; choice: ImportChoice } | { type: "reinspect"; up: "Y" | "Z"; unit: number } | { type: "cancel" };

export type HostToImportMessage =
  { type: "inspected"; data: InspectResult; image: string } | { type: "error"; message: string };
