// Single 3D model file import command (interactive authoring pipeline with fallback to direct copy).

import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { importSingleAsset } from "../assets/installer";
import { sanitizeId } from "../assets/store";
import { AuthoringError, ensureAuthoringPython, runAuthoring } from "../authoring/cli_bridge";
import { importArgs } from "../authoring/import_args";
import { showImportPanel } from "../authoring/import_panel";
import { type ImportedAsset, tellOfOne } from "../authoring/tell_imported";
import { readConfig } from "../config";
import { ASSET_MODEL_SUFFIXES, NAME, NAME_RULE } from "../shared/constants";
import { type AssetScope } from "../shared/types";
import { type InspectResult } from "../shared/webview_protocol";
import { ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { type CommandRegistrar, pickLibraryScope } from "./common";

/** Model files the authoring tools import (sized, turned, for every backend); URDF / MJCF are copied as they are. */
const AUTHORING_SUFFIXES = [".glb", ".gltf", ".obj", ".stl", ".ply", ".usd", ".usda", ".usdc", ".usdz"];

/** Imports through `fw-sim asset import` after the dialog, with what that has said of the file: undefined when closed, null
 * without the tools. */
async function importWithAuthoring(
  worldDir: string,
  out: vscode.OutputChannel,
  file: string,
  scope: AssetScope,
  worldFolder: string | undefined,
  lib: string,
  id: string,
): Promise<{ made: ImportedAsset; said: string[] } | undefined | null> {
  const python = await ensureAuthoringPython(worldDir, out);
  if (!python) return null;
  const viewsFile = path.join(os.tmpdir(), `fw-sim-views-${process.pid}-${id}.png`);
  let said: string[] = [];
  const inspect = async (up?: string, unit?: number) => {
    const found = await ui.withProgress(`fw sim: looking at ${path.basename(file)}…`, () =>
      runAuthoring<InspectResult>(
        python,
        worldDir,
        [
          "asset",
          "inspect",
          file,
          "--views",
          viewsFile,
          ...(up ? ["--up", up] : []),
          ...(unit ? ["--unit", String(unit)] : []),
        ],
        { out },
      ),
    );
    said = found.warnings ?? [];
    return found;
  };
  const choice = await showImportPanel(await inspect(), inspect);
  if (!choice) return undefined;
  const args = importArgs(
    file,
    scope === "project" && worldFolder ? { world: worldFolder } : "global",
    lib,
    id,
    choice,
  );
  let overwrite = false;
  for (;;) {
    try {
      const made = await ui.withProgress(`fw sim: importing ${id} for every backend…`, () =>
        runAuthoring<ImportedAsset>(python, worldDir, [...args, ...(overwrite ? ["--overwrite"] : [])], { out }),
      );
      out.appendLine(`imported '${made.ref}' at ${made.dir}: ${made.bbox.map((v) => v.toFixed(2)).join(" x ")} m`);
      if (made.moves?.length) out.appendLine(`  moves: ${made.moves.map(({ name }) => name).join(", ")}`);
      return { made, said };
    } catch (e) {
      if (!overwrite && e instanceof AuthoringError && /exists/i.test(e.message)) {
        const yes = await ui.confirm(`${lib}/${id} already exists. Replace it?`, "Replace");
        if (!yes) return undefined;
        overwrite = true;
        continue;
      }
      throw e;
    }
  }
}

export function registerImportAssetCommand(
  cmd: CommandRegistrar,
  deps: {
    ctl: WorldController;
    worldDir: string;
    out: vscode.OutputChannel;
    refreshWorldUi: () => void;
    currentWorldFolder: () => string | undefined;
  },
): void {
  const { ctl, worldDir, out, refreshWorldUi, currentWorldFolder } = deps;

  cmd("fwSim.importAssetFile", "import 3D asset", async () => {
    const file = await ui.pickFile({
      canSelectFolders: false,
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: "Import 3D Model",
      title: "Select a 3D model (.glb, .obj, .stl, .usd, .urdf, .xml)",
      filters: { "3D Models": ASSET_MODEL_SUFFIXES.map((s) => s.slice(1)) },
    });
    if (!file) return;
    const worldFolder = currentWorldFolder();
    const globalRoot = readConfig().assetsRoot;
    const scope = await pickLibraryScope(worldFolder, globalRoot);
    if (!scope) return;
    const libraryName = await ui.ask({
      title: "Target library name",
      value: "local_assets",
      validateInput: (v) => (NAME.test(sanitizeId(v)) ? undefined : NAME_RULE),
    });
    if (!libraryName) return;
    const defaultId = sanitizeId(path.basename(file, path.extname(file)));
    const assetId = await ui.ask({
      title: "Asset ID",
      value: defaultId,
      validateInput: (v) => (NAME.test(sanitizeId(v)) ? undefined : NAME_RULE),
    });
    if (!assetId) return;
    const imported = AUTHORING_SUFFIXES.includes(path.extname(file).toLowerCase())
      ? await importWithAuthoring(worldDir, out, file, scope, worldFolder, sanitizeId(libraryName), sanitizeId(assetId))
      : null;
    if (imported === undefined) return; // closed the dialog
    let made: Pick<ImportedAsset, "ref" | "warnings"> | undefined = imported?.made;
    if (!made) {
      const res = importSingleAsset(file, { scope, worldFolder, globalRoot, libraryName, assetId });
      out.appendLine(`imported asset '${res.ref}' (${scope}) at ${res.assetDir} as it is (no size or front set)`);
      made = res;
    }
    refreshWorldUi();
    const next = ctl.state.worldFile ? ["Place in world"] : [];
    const action = await tellOfOne(out, `fw sim: imported '${made.ref}' (${scope})`, made, next, imported?.said);
    if (action === "Place in world") {
      await vscode.commands.executeCommand("fwSim.placeObject", { asset: made.ref });
    }
  });
}
