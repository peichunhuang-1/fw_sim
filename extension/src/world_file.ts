// Facade for world.yaml schema, I/O, and WorldIR compilation (split into world/{schema,io,wire}.ts).
// Nothing here imports vscode so unit tests and worldc run it directly.

export {
  FOLLOW_OFFSET,
  FW_WORLD,
  FW_WORLD_SUPPORTED,
  GEO_ORIGIN,
  PHYSICS_DT,
  VIEW_FOV,
  VIEW_MODES,
  WORLD_FILE,
} from "./shared/constants";
export { WorldError } from "./shared/errors";
export type {
  AssetScope,
  CollisionMode,
  Vec3,
  ViewMode,
  World,
  WorldLibraryDecl,
  WorldObject,
  WorldRobot,
  WorldView,
} from "./shared/types";
export { checkObject, checkWorld, describeView } from "./world/schema";
export { defaultWorldText, forYaml, loadWorld, locateWorld, setEntry } from "./world/io";
export type { YamlWorldObject } from "./world/io";
export { freeSpot, resolveObjectForWire, wire, worldKey } from "./world/wire";
