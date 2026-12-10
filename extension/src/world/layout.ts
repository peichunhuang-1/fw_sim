// Facade re-exporting world.yaml `layout:` schema checks and geometric expansion.

export type { AlongSpec, DoorSpec, GridSpec, LayoutEntry, LayoutItem, RoadSpec, RoomSpec, Vec2 } from "../shared/types";
export { checkLayoutEntry } from "./layout_schema";
export { assetInfos, autoZ, expandLayoutEntry, expandRoom, expandWorld, spotsAlong } from "./layout_expand";
