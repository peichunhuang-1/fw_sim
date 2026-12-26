// Shared protocol, world, and robot constants (Single Source of Truth for the extension).
// Contract values are verified against tests/fixtures/contract.yaml in test/robot_yaml.test.ts.

export const FW_ROBOT = 2; // the newest; as robot_schema.py
export const FW_ROBOT_SUPPORTED = [1, 2] as const;
export const FW_WORLD = 1;
export const FW_WORLD_SUPPORTED = [1, 2] as const;
export const WORLD_FILE = "world.yaml";

/** Without fwSim.keepRunning, a world in a container ends once no window has been connected for this long (s): more
 *  than a window takes to reload. */
export const ALONE_LIMIT_S = 30;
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
/** Of these the World Editor's 3D preview draws the model itself: all there is to it can be in the one file. */
export const DRAWN_MODEL_SUFFIXES = [
  ".glb",
  ".gltf",
  ".obj",
  ".stl",
  ".ply",
  ".usd",
  ".usda",
  ".usdc",
  ".usdz",
] as const;
/** "<library>/<asset_id>"; of one in the folder of another "<library>/<asset_id>/parts/<its folder>". */
export const ASSET_REF = /^[a-z0-9_-]+(\/[a-z0-9_-]+)+$/;

/** How large the World Editor shows a model whose size is not known (m). */
export const DEFAULT_OBJECT_BBOX: [number, number, number] = [0.8, 0.8, 0.8];

/** An object's `collision` (true: coacd, false: none): what of a model collides (world/fw_world/authoring/solids.py). */
export const COLLISION_MODES = ["pieces", "coacd", "convex_hull", "box", "none"] as const;

/** robot.yaml's name, its entries' names, instance names, and world map keys (sim-protocol.md). */
export const NAME = /^[a-z0-9_]+$/;
export const ROBOT_NAME_RULE = "a robot's name uses only a-z, 0-9 and _";
export const NAME_RULE = "a name uses only a-z, 0-9 and _";

export const MODEL_SUFFIXES = [".urdf", ".usd", ".usda", ".usdc"];
export const LIVOX_PATTERNS = ["mid360", "avia", "horizon", "hap", "mid40", "mid70", "tele"] as const;
export const LIDAR_PATTERNS = [
  "grid",
  ...LIVOX_PATTERNS,
  "hdl64",
  "vlp32",
  "os128",
  "bpearl",
  "height_scanner",
] as const;
export const HEIGHT_ALIGN_MODES = ["yaw", "full", "world"] as const;
export const CAMERA_PRESETS = ["d455", "oak_d"] as const;
export const CAMERA_DLSS_MODES = ["performance", "balanced", "quality", "auto"] as const;
export const CAMERA_DISTORTION_MODELS = ["plumb_bob", "rational_polynomial", "equidistant"] as const;
export const CAMERA_DISTORTION_LENGTHS: Record<(typeof CAMERA_DISTORTION_MODELS)[number], readonly number[]> = {
  plumb_bob: [4, 5],
  rational_polynomial: [8, 12],
  equidistant: [4],
};
export const CAMERA_PRESET_DEFAULTS: Record<
  (typeof CAMERA_PRESETS)[number],
  { width: number; height: number; fov: number; range_min: number; range_max: number }
> = {
  d455: { width: 480, height: 270, fov: 87.0, range_min: 0.2, range_max: 15.0 },
  oak_d: { width: 480, height: 270, fov: 72.0, range_min: 0.7, range_max: 12.0 },
};
export const LIDAR_DEFAULT_RANGES: Record<string, readonly [number, number]> = {
  grid: [0.1, 30.0],
  mid360: [0.1, 70.0],
  avia: [0.1, 200.0],
  horizon: [0.1, 200.0],
  hap: [0.1, 200.0],
  mid40: [0.1, 200.0],
  mid70: [0.1, 90.0],
  tele: [0.1, 200.0],
  hdl64: [0.5, 120.0],
  vlp32: [0.4, 100.0],
  os128: [0.3, 120.0],
  bpearl: [0.1, 30.0],
  height_scanner: [0.0, 20.0],
};

/** The units a hardware number may carry (sim-protocol.md); "1" is no unit. */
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

/** The robots root inside the container (and in fw's container): /robots/<name> on both sides. */
export const ROBOTS_ROOT = "/robots";

/** The host's assets folder under the home folder (fw's sim_protocol.hpp host_assets_rel): robots/ and worlds/. */
export const HOST_ASSETS_REL = ".local/share/fw/assets";

/** Standard mount points inside simulator world containers (Docker & Remote runtimes). */
export const IN_CONTAINER = {
  world: "/fw_sim/world", // the world server's code (the extension's dist/world)
  robots: ROBOTS_ROOT, // the robots root, mounted read-only: /robots/<name>
  assets: "/assets/global", // global asset libraries, mounted read-only
  scene: "/scene", // the world's folder (its world.yaml and what it refers to), read-only
  omniperception: "/opt/omniperception", // shared host cache of OmniPerception Livox scan tables, mounted read-only
  isaac: "/isaac-sim",
};

/** Path of a robot folder inside a container (mounted read-only from the assets folder's robots/). */
export const robotDir = (robotName: string): string => `${IN_CONTAINER.robots}/${robotName}`;

/** Genesis compiles its kernels on its first launch (~1 min). */
export const GENESIS_BOOT_TIMEOUT_MS = 5 * 60_000;

/** The world's default WGS84 point of its (0, 0, 0); as world/fw_world/world_schema.py's GEO_ORIGIN. */
export const GEO_ORIGIN = { lat: 47.3977, lon: 8.5456, alt: 488.0 };
export const PHYSICS_DT = 0.002;

/** A follow view rides on its frame (full), on its position and heading, level (yaw), or on its position only (world). */
export const VIEW_MODES = ["full", "yaw", "world"] as const;
export const VIEW_FOV = 70;
/** How much wider than high a view's picture is, whatever its size. */
export const VIEW_ASPECT = 16 / 9;
export const FOLLOW_OFFSET: [number, number, number] = [-3, 0, 1.5];
