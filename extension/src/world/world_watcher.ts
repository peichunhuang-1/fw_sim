// Watches world.yaml for edits, syncs views/objects/robots (auto-pausing with warning if needed),
// and offers one-time migration of legacy pre-world.yaml robots.

import * as vscode from "vscode";
import { Robots } from "../robots";
import { WORLD_FILE } from "../shared/constants";
import { errorMessage } from "../shared/format";
import { World } from "../shared/types";
import { CommandRunner, notifyAutoPaused } from "../ui/dialogs";
import { ViewsView } from "../views/views_view";
import { WorldController } from "../world_controller";
import { loadWorld, worldKey } from "../world_file";
import { ensurePausedForEdit } from "./auto_pause";

export interface WorldWatcherDeps {
  ctx: vscode.ExtensionContext;
  ctl: WorldController;
  robots: Robots;
  viewsView: ViewsView;
  onWorldChanged?: () => void;
  out: vscode.OutputChannel;
  run: CommandRunner;
}

export function setupWorldWatcher(deps: WorldWatcherDeps): { offerLegacy: () => Promise<void> } {
  const { ctx, ctl, robots, viewsView, onWorldChanged, out, run } = deps;

  /** The robots remembered before world.yaml (0.1.6 and earlier): offered once for this world. */
  const offerLegacy = async (): Promise<void> => {
    const old = robots.legacy();
    if (!old.length || !ctl.state.worldFile) return;
    const add = "Add them";
    const pick = await vscode.window.showInformationMessage(
      `fw sim: ${old.length} robot(s) were remembered before world.yaml (${old.map((s) => s.ns).join(", ")}). Add them to ${ctl.state.worldFile}?`,
      add,
      "Forget them",
    );
    if (pick === add) {
      for (const line of await robots.adoptLegacy()) out.appendLine(`world.yaml: ${line}`);
    } else if (pick) {
      await ctx.globalState.update("fwSim.robots", undefined);
    }
  };

  /** Applies world.yaml edits: views apply immediately; scene changes auto-pause with warning and apply right away. */
  const applyWorld = async (): Promise<void> => {
    viewsView.reload();
    onWorldChanged?.();
    if (!ctl.running || !ctl.state.worldFile) return;
    let w: World;
    try {
      w = loadWorld(ctl.state.worldFile);
    } catch (e) {
      out.appendLine(`world.yaml: ${errorMessage(e)}`);
      return;
    }
    await ctl.request("set_views", { views: w.views });
    if (worldKey(w) === ctl.state.applied) {
      ctl.noteWorldChanged(false);
      return;
    }
    await ensurePausedForEdit(ctl, "apply changes from world.yaml", notifyAutoPaused);
    for (const line of await robots.apply()) out.appendLine(`world.yaml: ${line}`);
    ctl.noteApplied(w);
    const was = ctl.state.started;
    const later = was
      ? (["name", "physicsDt", "geoOrigin", "ground", "light"] as const).filter(
          (k) => JSON.stringify(was[k]) !== JSON.stringify(w[k]),
        )
      : [];
    if (later.length) {
      const pick = await vscode.window.showInformationMessage(
        `fw sim: world.yaml's ${later.join(", ")} apply when the world restarts.`,
        "Restart",
      );
      if (pick) await vscode.commands.executeCommand("fwSim.restart");
    }
  };

  const watcher = vscode.workspace.createFileSystemWatcher(`**/${WORLD_FILE}`);
  const changed = (uri: vscode.Uri) => {
    if (uri.fsPath !== ctl.state.worldFile) {
      void ctl.refresh();
      return;
    }
    void run("world.yaml", applyWorld)();
  };
  watcher.onDidChange(changed);
  watcher.onDidCreate(() => void ctl.refresh().then(offerLegacy));
  watcher.onDidDelete(() => void ctl.refresh());
  ctx.subscriptions.push(
    watcher,
    vscode.workspace.onDidChangeWorkspaceFolders(() => void ctl.refresh()),
  );

  let wasPaused = false;
  ctl.on("change", () => {
    const paused = ctl.running && !!ctl.state.status?.paused;
    if (paused && !wasPaused && ctl.state.worldChanged) void run("world.yaml", applyWorld)();
    wasPaused = paused;
  });

  return { offerLegacy };
}
