// Shared domain types used across world.yaml, robot.yaml, layout, runtimes, and the control channel.
// Pure leaf module: must never import from higher-level directories (world/, runtime/, assets/, etc.).

import { type COLLISION_MODES, type VIEW_MODES } from "./constants";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

export interface GeoOrigin {
  lat: number;
  lon: number;
  alt: number;
}

export type CollisionMode = boolean | (typeof COLLISION_MODES)[number];

/** How an object moves on a joint (world/fw_world/core/bodies.py), in the object's own frame. */
export interface WorldJoint {
  type: "hinge" | "slide";
  axis?: Vec3; // [0, 0, 1]
  at?: Vec3; // a point of the hinge's line, m: [0, 0, 0]
  range?: Vec2; // degrees or m; without it, it goes on and on
  start?: number; // 0, or the end of its range next to it
  damping?: number; // N m s/rad or N s/m: 1
  friction?: number; // N m or N: 0
  stiffness?: number; // N m/rad or N/m, of a spring: 0
  rest?: number; // degrees or m, where the spring pulls it: 0, or the end of its range next to it
}

/** What everything placed in a world can say, whatever it is. */
export interface Placed {
  /** An object or layout entry, or a part of one ("door/leaf"), in whose frame it is given (world/tree.ts); else the
   * world's. */
  parent?: string;
  /** The World Editor does not move it; the simulators are not told. */
  locked?: boolean;
}

/** A rectangle cut out of a box, right through it: a door in a wall, a stairwell in a floor. Its middle is a frame of its
 * own, as a part of a group is ("wall/door"), turned as the box (shared/openings.ts). */
export interface Opening {
  at?: Vec2; // m, from the middle of the box ([0, 0]), along the other two of its axes, in their order
  size: Vec2; // m
  through?: "x" | "y" | "z"; // the way it goes: that along which the box is the thinnest
}

/** An opening in a group of things: its middle, a frame whose x goes along what it is in, and its size there. */
export interface Gap {
  position: Vec3;
  yaw?: number;
  rotation?: Vec3;
  size: Vec3;
}

/** What is different of a part of an asset from what the asset says: laid over that (shared/laid.ts), as world.yaml writes
 * an object; null: it is not there. */
export type Patch = Record<string, unknown> | null;

/** An object, as world.yaml has it. Beside `asset` it says what is different from what the asset says, null and a joint
 * without its type among it: what all of it comes to is worked out where the assets are known (world/made_of.ts). */
export interface WorldObject extends Placed {
  box?: Vec3;
  openings?: Record<string, Opening>; // of a box, before its scale
  cylinder?: { radius: number; height: number };
  sphere?: { radius: number };
  plane?: [number, number];
  asset?: string; // "<library>/<asset_id>"
  parts?: Record<string, Patch>; // of an asset that is made of parts, by their paths in it: "door/handle"
  file?: string; // relative or absolute 3D model path
  group?: Record<string, WorldObject>;
  /** Of what a layout entry stands for (world/layout_expand.ts): the openings in all of it. They are frames too. */
  gaps?: Record<string, Gap>;
  position: Vec3;
  yaw?: number; // degrees about +Z
  rotation?: Vec3; // [roll, pitch, yaw] degrees
  scale?: Vec3;
  color?: [number, number, number] | [number, number, number, number];
  static?: boolean;
  mass?: number;
  collision?: CollisionMode;
  joint?: WorldJoint;
  on?: string; // world.yaml: stands on this object's top (its surface_height): z is worked out (world/tree.ts)
  autoZ?: boolean; // world.yaml gave position as [x, y]: z is worked out (world/tree.ts)
}

/** An object as it is written in world.yaml and asset.yaml: with [x, y] where its height is worked out. */
export type WrittenObject = Omit<WorldObject, "position" | "autoZ" | "group"> & {
  position?: Vec3 | Vec2;
  group?: Record<string, WrittenObject>;
};

export type AssetScope = "project" | "global";

/** What its asset.yaml says of an asset, as far as where things stand depends on it. */
export interface AssetInfo {
  bbox?: Vec3;
  placement?: string;
  surfaceHeight?: number;
  collision?: unknown;
  /** The boxes around the pieces that it collides as, by the lowest and the highest corner of each; without them, all of it
   * is one. */
  collisionBoxes?: [Vec3, Vec3][];
  layer?: number;
  static?: boolean;
  /** What it is made of, where it is not one model; its references are as those of a world. */
  object?: WrittenObject;
  /** Why it cannot be used: what is wrong with what its asset.yaml says it is made of. */
  flaw?: string;
}

export interface WorldLibraryDecl {
  source: string;
  ref?: string;
  scope: AssetScope;
}

export interface WorldRobot extends Placed {
  robot: string;
  position: Vec3;
  yaw: number;
}

export type ViewMode = (typeof VIEW_MODES)[number];

/** What a view of either kind sees: a point, how wide it looks (horizontally, degrees), and which way is up in its
 * picture: z of the frame it is given in, or x of that where it looks along z. */
interface Sees {
  look_at: Vec3;
  fov: number;
  up?: Vec3;
}
/** One that is where it is put, or goes with its parent. With free the viewer panel moves it with the mouse while the
 * world runs (move_view), and world.yaml keeps where it starts until it is saved there. */
export interface FixedView extends Sees, Placed {
  position: Vec3;
  free?: boolean;
  /** For the simulators (expandWorld): the frame that all of this is given in, where that is in the parent, or in the
   * world; undefined: it is just that. */
  frame?: Pick<WorldObject, "position" | "yaw" | "rotation">;
}
/** One that follows a robot: `offset` and `look_at` are in the frame of that, or of a link of it. */
export interface FollowView extends Sees, Pick<Placed, "locked"> {
  follow: string;
  link?: string;
  mode: ViewMode;
  offset: Vec3;
  smooth: number; // s it comes after the robot by
}
/** A spectator camera of the world's (the Views panel; world/fw_world/core/views.py). */
export type WorldView = FixedView | FollowView;

/** What stands at each spot in a layout entry: an asset (with its own yaw), or any object as a template. */
export interface LayoutItem {
  asset?: string;
  object?: WorldObject;
}

export interface AlongSpec extends LayoutItem {
  path: Vec2[];
  closed?: boolean; // the path goes on from its last point to its first
  stretch?: boolean; // each item is made as long as the way it fills: from one point to the next, or about `every`
  every?: number; // m between items, along the path; needed unless they are stretched
  start?: number; // m along the path of the first (every / 2)
  count?: number; // at most this many
  offset?: number; // m to the left of the path (negative: right)
  yaw?: number; // degrees, added to the path's heading (0: the item's +X along the path)
  both?: boolean; // also on the other side (-offset), turned 180°
  spin?: number; // degrees added per item (trees that do not all look the same)
  skip?: Vec2[]; // [from, to] m along the path left empty
  openings?: Record<string, Opening>; // of stretched boxes: `at` is m along the path, and up from their middle
}

export interface RoadSpec {
  from: Vec2;
  to: Vec2;
  tile: string; // an asset whose length runs along its x
  length?: number; // m a tile covers (its bbox x)
  skip?: Vec2[];
  yaw?: number;
}

export interface DoorSpec {
  wall: "n" | "s" | "e" | "w";
  at: number; // m along the wall from the room's centre (x for n/s, y for e/w)
  width: number;
  height: number;
}

export interface RoomSpec {
  size: Vec2; // inside, m
  height: number;
  wall: number; // thickness, m (outside the inside size)
  at: Vec2; // the room's centre
  yaw: number;
  color?: [number, number, number];
  floor?: [number, number, number] | false; // a thin visual floor (default a wood colour)
  doors: DoorSpec[];
}

export interface GridSpec extends LayoutItem {
  origin: Vec2; // the first item's spot
  count: [number, number];
  step: Vec2;
  yaw?: number;
}

/** Where all of a layout entry is: its own numbers are in this frame. */
export type LayoutPlace = Placed & Pick<WorldObject, "yaw" | "rotation" | "autoZ"> & { position?: Vec3 };
export type LayoutEntry = ({ road: RoadSpec } | { along: AlongSpec } | { room: RoomSpec } | { grid: GridSpec }) &
  LayoutPlace;

export type ContainerState = "none" | "running" | "exited" | "created" | "paused" | "restarting" | "dead" | "removing";

export interface PullProgress {
  layers: number;
  done: number;
  line: string;
}

/** World startup payload: its host folder (mounted at /scene) and compiled WorldIR JSON. */
export interface WorldRun {
  folder: string;
  json: string;
}

export interface World {
  file: string; // absolute
  folder: string; // the world's folder: the file's
  version: number; // 1 or 2
  name: string;
  physicsDt: number;
  geoOrigin: GeoOrigin;
  ground: boolean;
  light: number; // the dome light's intensity
  libraries: Record<string, WorldLibraryDecl>; // declared asset libraries for reproducibility
  objects: Record<string, WorldObject>; // static/dynamic primitives, assets, files, or groups
  robots: Record<string, WorldRobot>; // instance name (its ROS namespace) -> which robot, where
  views: Record<string, WorldView>; // spectator cameras: no simulation, so they change at once, running or not
  layout?: Record<string, LayoutEntry>; // roads, rows, rooms, grids standing for many objects (world/layout_expand.ts)
}

export interface HardwareEntry {
  value: number | boolean | string | number[];
  unit?: string;
  doc?: string;
}

export interface RobotEntry {
  kind: string;
  [key: string]: unknown;
}

export interface Robot {
  name: string;
  file: string; // absolute path of robot.yaml
  model: string; // absolute path of the model
  sensors: Record<string, RobotEntry>;
  actuators: Record<string, RobotEntry>;
  truth: string[];
  hardware?: Record<string, HardwareEntry>; // absent: no section
  warnings: string[]; // the entries skipped for a kind this fw_sim does not know, a line each
}

export type BackendKind = "isaac" | "genesis" | "mujoco" | "mock" | "remote";

export type TopologyEditMode = "in_place" | "rebuild_on_pause" | "restart_required";

export type StreamTransportKind = "rtsp_h264" | "h264_http" | "mjpeg_http";

export interface BackendCapabilities {
  lockstep: boolean;
  hot_edit_pose: boolean;
  hot_edit_topology: TopologyEditMode;
  views_stream: StreamTransportKind[];
  model_formats: string[];
  sensors: string[];
  particles: boolean;
}

export const DEFAULT_CAPABILITIES: BackendCapabilities = {
  lockstep: true,
  hot_edit_pose: true,
  hot_edit_topology: "in_place",
  views_stream: ["rtsp_h264"],
  model_formats: [".urdf", ".usd", ".usda", ".usdc"],
  sensors: ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps"],
  particles: false,
};

/** Simulator-agnostic intermediate representation compiled from world.yaml (spec/world-ir.schema.json). */
export interface WorldIR {
  fw_world: number;
  name: string;
  physics_dt: number;
  geo_origin: GeoOrigin;
  ground: boolean;
  light: number;
  objects: Record<string, WorldObject>;
  robots: Record<string, { robot_yaml: string; position: Vec3; yaw: number }>;
  views: Record<string, WorldView>;
}
