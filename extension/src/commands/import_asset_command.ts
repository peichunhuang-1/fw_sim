// Single 3D model file import command (interactive authoring pipeline with fallback to direct copy).

import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { importSingleAsset } from "../assets/installer";
import { sanitizeId } from "../assets/store";
import { AuthoringError, ensureAuthoringPython, runAuthoring } from "../authoring/cli_bridge";
import { importArgs } from "../authoring/import_args";
import { showImportPanel } from "../authoring/import_panel";
import { readConfig } from "../config";
import { ASSET_MODEL_SUFFIXES, NAME, NAME_RULE } from "../shared/constants";
import { type AssetScope } from "../shared/types";
import { type InspectResult } from "../shared/webview_protocol";
import { ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { type CommandRegistrar, pickLibraryScope } from "./common";

/** Model files the authoring tools import (sized, turned, for every backend); URDF / MJCF are copied as they are. */
const AUTHORING_SUFFIXES = [".glb", ".gltf", ".obj", ".stl", ".ply", ".usd", ".usda", ".usdc", ".usdz"];

/** Imports through `fw-sim asset import` after the dialog: the ref, undefined when closed, null without the tools. */
async function importWithAuthoring(
  worldDir: string,
  out: vscode.OutputChannel,
  file: string,
  scope: AssetScope,
  worldFolder: string | undefined,
  lib: string,
  id: string,
): Promise<string | undefined | null> {
  const python = await ensureAuthoringPython(worldDir, out);
  if (!python) return null;
  const viewsFile = path.join(os.tmpdir(), `fw-sim-views-${process.pid}-${id}.png`);
  const inspect = (up?: string, unit?: number) =>
    ui.withProgress(`fw sim: looking at ${path.basename(file)}…`, () =>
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
  const choice = await showImportPanel(await inspect(), async (up, unit) => inspect(up, unit));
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
      const res = await ui.withProgress(`fw sim: importing ${id} for every backend…`, () =>
        runAuthoring<{ ref: string; dir: string; bbox: number[]; warnings?: string[] }>(
          python,
          worldDir,
          [...args, ...(overwrite ? ["--overwrite"] : [])],
          { out },
        ),
      );
      out.appendLine(`imported '${res.ref}' at ${res.dir}: ${res.bbox.map((v) => v.toFixed(2)).join(" x ")} m`);
      for (const w of res.warnings ?? []) out.appendLine(`  warning: ${w}`);
      return res.ref;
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
    const ref = AUTHORING_SUFFIXES.includes(path.extname(file).toLowerCase())
      ? await importWithAuthoring(worldDir, out, file, scope, worldFolder, sanitizeId(libraryName), sanitizeId(assetId))
      : null;
    if (ref === undefined) return; // closed the dialog
    let done = ref;
    if (done === null) {
      const res = importSingleAsset(file, { scope, worldFolder, globalRoot, libraryName, assetId });
      out.appendLine(`imported asset '${res.ref}' (${scope}) at ${res.assetDir} as it is (no size or front set)`);
      done = res.ref;
    }
    refreshWorldUi();
    const action = await ui.info(
      `fw sim: imported '${done}' (${scope})`,
      ...(ctl.state.worldFile ? ["Place in world"] : []),
    );
    if (action === "Place in world") {
      await vscode.commands.executeCommand("fwSim.placeObject", { asset: done });
    }
  });
}
