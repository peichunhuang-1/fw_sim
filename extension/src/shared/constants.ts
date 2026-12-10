// Shared protocol, world, and robot constants (Single Source of Truth for the extension).
// Contract values are verified against tests/fixtures/contract.yaml in test/robot_yaml.test.ts.

export const FW_ROBOT = 1;
export const FW_WORLD = 1;
export const FW_WORLD_SUPPORTED = [1, 2] as const;
export const WORLD_FILE = "world.yaml";
export const ASSET_MODEL_SUFFIXES = [
  ".glb",
  ".gltf",
  ".obj",
  ".stl",
  ".ply",
  ".dae",
  ".usd",
  ".usda",
  ".usdc",
  ".usdz",
  ".urdf",
  ".xml",
  ".mjcf",
] as const;
export const ASSET_REF = /^[a-z0-9_-]+\/[a-z0-9_-]+$/;

/** robot.yaml's name, its entries' names, instance names, and world map keys (sim-protocol.md). */
export const NAME = /^[a-z0-9_]+$/;
export const ROBOT_NAME_RULE = "a robot's name uses only a-z, 0-9 and _";
export const NAME_RULE = "a name uses only a-z, 0-9 and _";

export const SENSOR_KINDS = ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps", "custom"];
export const ACTUATOR_KINDS = ["joint_position", "joint_velocity", "joint_effort", "base_twist", "custom"];
export const MODEL_SUFFIXES = [".urdf", ".usd", ".usda", ".usdc"];

/** D10 hard rule 4: the units a hardware number may carry; "1" is no unit. */
export const UNITS = [
  "m",
  "cm",
  "mm",
  "rad",
  "deg",
  "s",
  "ms",
  "kg",
  "m/s",
  "rad/s",
  "rpm",
  "N",
  "N*m",
  "A",
  "V",
  "Hz",
  "1",
];
export const HW_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The robots root inside the container (and in fw's container): /robots/<name> on both sides (plan D10). */
export const ROBOTS_ROOT = "/robots";

/** Standard mount points inside simulator world containers (Docker & Remote runtimes). */
export const IN_CONTAINER = {
  world: "/fw_sim/world", // the world server's code (the extension's dist/world)
  robots: ROBOTS_ROOT, // the robots root, mounted read-only: /robots/<name>
  assets: "/assets/global", // global asset libraries, mounted read-only
  scene: "/scene", // the world's folder (its world.yaml and what it refers to), read-only
  isaac: "/isaac-sim",
};

/** Path of a robot folder inside a container (mounted read-only from fwSim.robotsRoot). */
export const robotDir = (robotName: string): string => `${IN_CONTAINER.robots}/${robotName}`;

/** Genesis compiles Metal/CUDA kernels on its first launch (~1-2 min). */
export const GENESIS_BOOT_TIMEOUT_MS = 5 * 60_000;

/** The world's default WGS84 point of its (0, 0, 0); matches world/fw_world/protocol.py GEO_ORIGIN. */
export const GEO_ORIGIN = { lat: 47.3977, lon: 8.5456, alt: 488.0 };
export const PHYSICS_DT = 0.002;

/** A follow view rides on its frame (full), on its position and heading, level (yaw), or on its position only (world). */
export const VIEW_MODES = ["full", "yaw", "world"] as const;
export const VIEW_FOV = 70;
export const FOLLOW_OFFSET: [number, number, number] = [-3, 0, 1.5];
