// The files that the World Editor's 3D preview draws the things of a world from: the models of their assets, and what
// `file:` names, where that is a kind of file the page can read.

import * as fs from "node:fs";
import * as path from "node:path";
import { assetsByRef, infosOf, listLibraries } from "../assets/store";
import type { InstalledAsset } from "../assets/types";
import { DRAWN_MODEL_SUFFIXES } from "../shared/constants";
import type { World } from "../shared/types";
import { walkObjects } from "../world/check";
import { thingsOf } from "../world/layout_expand";

/** A larger one is not drawn: the page takes in the whole of it at once. */
const LARGEST = 64 * 2 ** 20; // bytes

export interface ModelFile {
  file: string;
  /** Another text once the file is another. */
  version: string;
}

const isDrawn = (file: string): boolean =>
  (DRAWN_MODEL_SUFFIXES as readonly string[]).includes(path.extname(file).toLowerCase());

/** The model of an asset that can be drawn: that for every backend before those for one. */
function drawnOf({ assetDir, manifest }: InstalledAsset): string | undefined {
  const { default: first, ...others } = manifest.models;
  const model = [first, ...Object.values(others)].find((file) => file && isDrawn(file));
  return model && path.resolve(assetDir, model);
}

/** The models of all that is in a world, by the asset or the file that world.yaml names. */
export function modelFiles(world: World, assetsRoot: string): Map<string, ModelFile> {
  const assets = assetsByRef(listLibraries(world.folder, assetsRoot));
  const files = new Map<string, string>();
  walkObjects(thingsOf(world, infosOf(assets), true), "", (_name, { asset, file }) => {
    const installed = assets.get(asset ?? "");
    const model = installed ? drawnOf(installed) : file && isDrawn(file) && path.resolve(world.folder, file);
    if (model) files.set(asset ?? file ?? "", model);
  });
  const models = [...files].flatMap(([ref, file]): [string, ModelFile][] => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size <= LARGEST ? [[ref, { file, version: `${stat.mtimeMs} ${stat.size}` }]] : [];
  });
  return new Map(models);
}
