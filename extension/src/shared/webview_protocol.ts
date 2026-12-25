// Shared discriminated-union message protocols between the VS Code extension host and its three webviews
// (World Editor, Live View Viewer, Asset Import Dialog). Zero Node or vscode imports so both host and browser compile it.

import type { ImportChoice } from "../authoring/import_args";
import type { BackendCapabilities, Vec3, WorldObject, WorldRobot } from "./types";

// ---------------------------------------------------------------------------------------------------- World Editor

export type PrimitivePaletteKind = "box" | "cylinder" | "sphere" | "plane";
export type ArrangeOp = "alignX" | "alignY" | "distributeX" | "distributeY";
/** `part`: what of a group is selected ("door/leaf"); `name` is then the whole object's. */
export type SelectionRef = { kind: "object" | "robot"; name: string; part?: string };
/** The commands the editor page has buttons for: the only ones it can run. */
export const EDITOR_COMMANDS = ["fwSim.installLibrary", "fwSim.importAssetFile"] as const;

/** One object a layout: entry stands for (a road tile, a tree of a row, a room's wall): drawn, not edited. */
export interface LayoutPiece {
  layout: string;
  name: string;
  position: Vec3;
  yaw: number;
  bbox: Vec3;
  round: boolean;
  color?: WorldObject["color"];
  /** a flat ground piece (road, rug): drawn under the rest */
  ground: boolean;
  /** its position is its base (an asset), not its centre (a primitive) */
  base: boolean;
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
  objects: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
  objectBboxes: Record<string, Vec3>;
  /** what layout: entries stand for, flattened to world poses */
  layoutPieces: LayoutPiece[];
  /** by object or robot name */
  problems: Record<string, EditorProblem[]>;
  assets: EditorAssetSummary[];
  canUndo: boolean;
  canRedo: boolean;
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
  | { type: "updateObject"; name: string; object: WorldObject }
  | { type: "commitPose"; name: string; position: Vec3; yaw: number }
  | { type: "previewPose"; name: string; position: Vec3; yaw: number }
  /** A joint of object `name`'s ("door/leaf"), in degrees or m: shown while it is dragged, then kept as its start. */
  | { type: "previewJoint"; joint: string; position: number }
  | { type: "commitJoint"; name: string; joint: string; position: number }
  | { type: "updateRobot"; name: string; robot: WorldRobot }
  | { type: "duplicateObject"; name: string }
  | { type: "snapToWall"; name: string }
  | { type: "arrange"; op: ArrangeOp; names: string[] }
  | { type: "arrayObject"; name: string; count: number; step: [number, number] }
  | { type: "deleteSelection"; kind: "object" | "robot"; name: string }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "togglePause" }
  | { type: "openCommand"; command: (typeof EDITOR_COMMANDS)[number] };

export type HostToEditorMessage =
  { type: "snapshot"; snapshot: EditorSnapshot; select?: SelectionRef } | { type: "focusObject"; name: string };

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
