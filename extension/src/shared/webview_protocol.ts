// Shared discriminated-union message protocols between the VS Code extension host and its three webviews
// (World Editor, Live View Viewer, Asset Import Dialog). Zero Node or vscode imports so both host and browser compile it.

import type { ImportChoice } from "../authoring/import_args";
import type { Turn } from "./pose";
import type {
  AssetInfo,
  BackendCapabilities,
  LayoutEntry,
  Vec3,
  World,
  WorldObject,
  WorldRobot,
  WorldView,
} from "./types";
import type { Holder } from "./views";

// ---------------------------------------------------------------------------------------------------- World Editor

/** What the palette places. */
export type PaletteKind = "box" | "cylinder" | "sphere" | "plane" | "room" | "walls" | "view" | "asset";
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
/** What a thing that goes with this one says it goes with; undefined: nothing goes with a view. */
export const asHolder = (ref: ThingRef): Holder | undefined =>
  isSolid(ref) ? { parent: ref.name } : ref.kind === "robot" ? { follow: ref.name } : undefined;
/** Where a thing is, or is put, in the world. */
export type Placement = ThingRef & Turn & { position: Vec3 };

/** What the World Editor edits of a world, as world.yaml has it. */
export type EditorSceneState = Required<Pick<World, "objects" | "robots" | "layout" | "views">>;
/** What world.yaml says of one thing. */
export type Written = WorldObject | WorldRobot | LayoutEntry | WorldView;
/** What stands in the frame of a thing, when that is changed: all of it stays where it is; or that in the thing's own
 * frame does, and that in the frame of a part goes with the part; or none does. */
export type Staying = "all" | "own" | "none";
/** What the mouse or a slider holds: the page shows the world as this makes it, and says it to the host once it is let
 * go. Another entry for a thing, as world.yaml has it; or things somewhere else, `alone`: what stands in their frames
 * stays where it is. */
export type Edit =
  | { type: "update"; ref: ThingRef; entry: Written; stays: Staying }
  | { type: "move"; places: Placement[]; alone: boolean };
/** The commands the editor page has buttons for: the only ones it can run. */
export const EDITOR_COMMANDS = ["fwSim.installLibrary", "fwSim.importAssetFile", "fwSim.saveAsAsset"] as const;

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
}

/** What the page shows things by: the models of what is in the world, and the pictures of the installed assets. */
export type FileKind = "model" | "picture";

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
  /** Everything as world.yaml has it: the page works out where that is (src/editor/scene_tree.ts). */
  scene: EditorSceneState;
  /** by object, layout entry or robot name */
  problems: Record<string, EditorProblem[]>;
  assets: EditorAssetSummary[];
  /** What the installed assets say of their models, by all the names a world can have for them. */
  models: Record<string, AssetInfo>;
  /** The files that the page can ask for, by the asset or the file that world.yaml names: their versions, another text
   * once a file is another. Of the models there are those that can be drawn. */
  files: Record<FileKind, Record<string, string>>;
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
  /** `ref`: which asset. */
  | { type: "add"; piece: PaletteKind; ref?: string; x: number; y: number }
  | Edit
  /** Seen in a paused world while it is dragged: all that moves. */
  | { type: "previewMove"; places: Placement[] }
  /** `to`: what they go with from now on; without: nothing. */
  | { type: "setParent"; things: ThingRef[]; to?: Holder }
  | { type: "setLocked"; things: ThingRef[]; locked: boolean }
  /** A joint ("door/leaf") in a paused world, in degrees or m, while where it starts is dragged. */
  | { type: "previewJoint"; joint: string; position: number }
  | { type: "duplicate"; things: ThingRef[] }
  | { type: "delete"; things: ThingRef[] }
  | { type: "backAgainst"; ref: ThingRef; alone: boolean }
  | { type: "arrange"; op: ArrangeOp; things: ThingRef[]; alone: boolean }
  | { type: "arrayObject"; name: string; count: number; step: [number, number] }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "options"; options: EditorOptions }
  | { type: "togglePause" }
  | { type: "openCommand"; command: (typeof EDITOR_COMMANDS)[number]; things?: ThingRef[] }
  /** One of the snapshot's files is to be shown; or it could not be, and why. */
  | { type: "wantFile"; kind: FileKind; ref: string }
  | { type: "unread"; kind: FileKind; ref: string; why: string };

export type HostToEditorMessage =
  | { type: "snapshot"; snapshot: EditorSnapshot; select?: ThingRef[] }
  /** `part`: what of an object is meant, by its path ("door/leaf"). */
  | { type: "focus"; ref: ThingRef; part?: string }
  /** A file that the page wanted, with how its name ends (".glb"). */
  | { type: "file"; kind: FileKind; ref: string; version: string; suffix: string; bytes: Uint8Array };

// ---------------------------------------------------------------------------------------------------- Viewer Panel

/** Where a view of world.yaml's is now (open_view's camera, move_view's reply) in the frame it is given in there, and
 * whether the mouse moved it there. */
export interface ViewCamera {
  free: boolean;
  position: Vec3 | null;
  look_at: Vec3;
  up: Vec3;
  fov: number;
  moved: boolean;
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
  | { type: "move"; position: Vec3; look_at: Vec3 }
  | { type: "move"; reset: true }
  /** World.yaml is to have it where the mouse moved it. */
  | { type: "save"; position: Vec3; look_at: Vec3 };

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
  /** How many of its shapes it says itself that they collide. */
  colliders?: number;
  /** What is on a joint in it, by the names that it has in a world after that of the asset. */
  moves?: { name: string; type: "hinge" | "slide"; range?: [number, number] }[];
  /** What it says that all of it weighs (kg). */
  mass?: number | null;
  /** What of it an import cannot keep. */
  warnings?: string[];
  views?: string;
}

export type ImportToHostMessage =
  | { type: "import"; choice: ImportChoice }
  | { type: "reinspect"; up: "Y" | "Z"; unit: number; seq?: number }
  | { type: "cancel" };

export type HostToImportMessage =
  | { type: "inspected"; data: InspectResult; image: string; seq?: number }
  | { type: "error"; message: string; seq?: number };
