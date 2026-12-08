// Shared domain types used across world.yaml, robot.yaml, and the control channel.

import { VIEW_MODES } from "./constants";

export type Vec3 = [number, number, number];

export interface GeoOrigin {
  lat: number;
  lon: number;
  alt: number;
}

export type CollisionMode = boolean | "coacd" | "convex_hull" | "box" | "none";

export interface WorldObject {
  box?: Vec3;
  cylinder?: { radius: number; height: number };
  sphere?: { radius: number };
  plane?: [number, number];
  asset?: string; // "<library>/<asset_id>"
  file?: string; // relative or absolute 3D model path
  group?: Record<string, WorldObject>;
  position: Vec3;
  yaw?: number; // degrees about +Z
  rotation?: Vec3; // [roll, pitch, yaw] degrees
  scale?: Vec3;
  color?: [number, number, number] | [number, number, number, number];
  static?: boolean;
  mass?: number;
  collision?: CollisionMode;
}

export type AssetScope = "project" | "global";

export interface WorldLibraryDecl {
  source: string;
  ref?: string;
  scope: AssetScope;
}

export interface WorldRobot {
  robot: string;
  position: Vec3;
  yaw: number;
}

export type ViewMode = (typeof VIEW_MODES)[number];

/** A spectator camera of the world's (the Views panel; world/fw_world/views.py). A fixed one with free: the viewer
 *  panel moves it with the mouse while the world runs (move_view), and world.yaml keeps its starting pose. */
export type WorldView =
  | { position: Vec3; look_at: Vec3; fov: number; free?: boolean }
  | { follow: string; link?: string; mode: ViewMode; offset: Vec3; look_at: Vec3; smooth: number; fov: number };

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
  hardware?: Record<string, HardwareEntry>; // D10; absent: no section
}

export type BackendKind = "isaac" | "genesis" | "mujoco" | "mock" | "remote";

export type TopologyEditMode = "in_place" | "rebuild_on_pause" | "restart_required";

export type StreamTransportKind = "rtsp_h264" | "mjpeg_http";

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
