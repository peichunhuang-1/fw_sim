// Types for the fw_sim Asset Library system (spec/asset-library.md).
// Zero vscode dependencies so all library operations are unit-testable in plain Node.

import { AssetScope, CollisionMode, Vec3 } from "../shared/types";

export interface LibraryManifest {
  fw_asset_lib: number;
  name: string;
  version?: string;
  description?: string;
  author?: string;
  license?: string;
  tags: string[];
}

export interface AssetManifest {
  id: string;
  name: string;
  category: string;
  tags: string[];
  model: string; // relative path inside assetDir
  bbox?: Vec3;
  up_axis: "Z" | "Y";
  static: boolean;
  mass?: number;
  collision?: CollisionMode;
  thumbnail?: string; // absolute path if thumbnail.png exists
}

export interface InstalledAsset {
  ref: string; // "<library>/<asset_id>"
  library: string;
  scope: AssetScope;
  assetDir: string;
  modelPath: string; // absolute host path
  manifest: AssetManifest;
}

export interface InstalledLibrary {
  name: string;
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
