// The files that the World Editor's page shows things by: the models of what is in a world, for the 3D preview, where
// that is a kind of file the page can read, and the pictures of the installed assets. The panel sends them to it: of its
// own accord VS Code lets a page load nothing that lies outside the folders it was opened for, or is only linked there.

import * as fs from "node:fs";
import * as path from "node:path";
import { assetsByRef, infosOf, listLibraries } from "../assets/store";
import type { InstalledAsset } from "../assets/types";
import { DRAWN_MODEL_SUFFIXES } from "../shared/constants";
import type { World } from "../shared/types";
import type { EditorSnapshot, FileKind } from "../shared/webview_protocol";
import { walkObjects } from "../world/check";
import { thingsOf } from "../world/layout_expand";

/** A larger one is not shown: the page takes in the whole of it at once. */
const LARGEST = 64 * 2 ** 20; // bytes

export interface PageFile {
  file: string;
  /** Another text once the file is another. */
  version: string;
}
/** By the asset, or the file that world.yaml names. */
export type PageFiles = Record<FileKind, Map<string, PageFile>>;

type Installed = Map<string, InstalledAsset>;

const isDrawn = (file: string): boolean =>
  (DRAWN_MODEL_SUFFIXES as readonly string[]).includes(path.extname(file).toLowerCase());

/** The model of an asset that can be drawn: that for every backend before those for one. */
function drawnOf({ assetDir, manifest }: InstalledAsset): string | undefined {
  const { default: first, ...others } = manifest.models;
  const model = [first, ...Object.values(others)].find((file) => file && isDrawn(file));
  return model && path.resolve(assetDir, model);
}

function modelsOf(world: World, assets: Installed): Map<string, string> {
  const files = new Map<string, string>();
  walkObjects(thingsOf(world, infosOf(assets), true), "", (_name, { asset, file }) => {
    const installed = assets.get(asset ?? "");
    const model = installed ? drawnOf(installed) : file && isDrawn(file) && path.resolve(world.folder, file);
    if (model) files.set(asset ?? file ?? "", model);
  });
  return files;
}

const picturesOf = (assets: Installed): Map<string, string> =>
  new Map([...assets.values()].flatMap(({ ref, manifest: { thumbnail } }) => (thumbnail ? [[ref, thumbnail]] : [])));

/** Those of them that are there. */
function found(files: Map<string, string>): Map<string, PageFile> {
  const there = [...files].flatMap(([ref, file]): [string, PageFile][] => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size <= LARGEST ? [[ref, { file, version: `${stat.mtimeMs} ${stat.size}` }]] : [];
  });
  return new Map(there);
}

export function pageFiles(world: World, assetsRoot: string): PageFiles {
  const assets = assetsByRef(listLibraries(world.folder, assetsRoot));
  return { model: found(modelsOf(world, assets)), picture: found(picturesOf(assets)) };
}

/** What the page is told of them. */
export function versionsOf({ model, picture }: PageFiles): EditorSnapshot["files"] {
  const of = (files: Map<string, PageFile>) =>
    Object.fromEntries([...files].map(([ref, { version }]) => [ref, version]));
  return { model: of(model), picture: of(picture) };
}
