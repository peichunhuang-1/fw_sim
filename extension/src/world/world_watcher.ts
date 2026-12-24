// Watches world.yaml for edits and brings the running world in line with it, pausing it (with a warning) first.

import * as vscode from "vscode";
import { type Robots } from "../robots";
import { WORLD_FILE } from "../shared/constants";
import { errorMessage } from "../shared/format";
import { type World } from "../shared/types";
import { type CommandRunner, notifyAutoPaused } from "../ui/dialogs";
import { type ViewsView } from "../views/views_view";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "./auto_pause";
import { loadWorld } from "./io";
import { worldKey } from "./wire";

export interface WorldWatcherDeps {
  ctx: vscode.ExtensionContext;
  ctl: WorldController;
  robots: Robots;
  viewsView: ViewsView;
  onWorldChanged?: () => void;
  out: vscode.OutputChannel;
  run: CommandRunner;
}

export function setupWorldWatcher(deps: WorldWatcherDeps): void {
  const { ctx, ctl, robots, viewsView, onWorldChanged, out, run } = deps;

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
  watcher.onDidCreate(() => void ctl.refresh());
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
}
