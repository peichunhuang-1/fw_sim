// Types for the fw_sim Asset Library system (spec/asset-library.md).
// Zero vscode dependencies so all library operations are unit-testable in plain Node.

import { type AssetScope, type CollisionMode, type Vec3, type WrittenObject } from "../shared/types";

export interface LibraryManifest {
  fw_asset_lib: number;
  name: string;
  version?: string;
  description?: string;
  author?: string;
  license?: string;
  tags: string[];
}

/** Which backend loads which model file (asset.yaml `model:` as a map); a plain `model: f` is { default: f }. */
export const ASSET_MODEL_KEYS = ["default", "isaac", "mujoco", "genesis", "mock"] as const;
export type AssetModelKey = (typeof ASSET_MODEL_KEYS)[number];
export const ASSET_PLACEMENTS = ["floor", "ground", "wall", "on_top", "ceiling"] as const;
export type AssetPlacement = (typeof ASSET_PLACEMENTS)[number];
export type AssetFront = "-Y" | "+X" | "+Y" | "-X";

/** asset.yaml (fw_asset: 1 | 2; spec/asset.schema.json). world/fw_world/authoring/manifest.py reads the same. */
export interface AssetManifest {
  id: string;
  version: 1 | 2;
  name: string;
  category: string;
  tags: string[];
  model?: string; // relative path inside assetDir: the default model (models.default, else the first)
  models: Partial<Record<AssetModelKey, string>>; // per backend; none: it is made of parts
  object?: WrittenObject; // what it is made of then, as a world writes an object, its references those of a world
  flaw?: string; // what is wrong with that
  bbox?: Vec3; // [x, y, z] m; an imported (v2) asset is centred in x/y with its base at z = 0
  up_axis: "Z" | "Y";
  front: AssetFront; // where its front faces at yaw 0 (imports turn it to -Y)
  placement: AssetPlacement; // floor: base on z = 0; ground: flat, sunk to its top (roads, lawns); on_top: on another
  surface_height?: number; // m above its base that things stand on (a table's top)
  clearance?: { front?: number; back?: number; left?: number; right?: number }; // m to keep free around it
  layer?: number; // ground stacking order: higher draws over lower (lawn 0 < pavement 1 < road 2 < marking 3)
  static: boolean;
  mass?: number;
  collision?: CollisionMode;
  collision_boxes?: [Vec3, Vec3][]; // around the pieces that it collides as: the lowest and the highest corner of each
  license?: string;
  source?: Record<string, unknown>;
  thumbnail?: string; // absolute path if thumbnail.png exists
  views?: string; // absolute path if views.png (its four sides) exists
}

export interface InstalledAsset {
  ref: string; // "<library>/<asset_id>"
  library: string;
  scope: AssetScope;
  assetDir: string;
  modelPath?: string; // absolute host path
  manifest: AssetManifest;
  parts: InstalledAsset[]; // the assets in its own folder that it is made of: "<library>/<asset_id>/parts/door"
}

export interface InstalledLibrary {
  name: string; // its folder's, by which world.yaml declares it and asset references begin
  alias?: string; // the name in its library.yaml, when that is another: references by it are understood too
  scope: AssetScope;
  dir: string;
  isSymlink: boolean;
  isGit: boolean;
  manifest: LibraryManifest;
  assets: InstalledAsset[];
}

export interface ResolvedAsset {
  ref: string;
  library: string;
  assetId: string;
  scope: AssetScope;
  libraryDir: string;
  assetDir: string;
  modelPath: string; // absolute host path
  manifest: AssetManifest;
}
