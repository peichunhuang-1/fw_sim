// Watches world.yaml for edits and brings the running world in line with it, pausing it (with a warning) first.

import * as vscode from "vscode";
import { type Robots } from "../robots";
import { WORLD_FILE } from "../shared/constants";
import { errorMessage } from "../shared/format";
import { type World } from "../shared/types";
import { type CommandRunner, notifyAutoPaused } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "./auto_pause";
import { loadWorld } from "./io";
import { worldKey } from "./wire";

const SETTLE_MS = 150;

export interface WorldWatcherDeps {
  ctx: vscode.ExtensionContext;
  ctl: WorldController;
  robots: Robots;
  onWorldChanged: () => void;
  out: vscode.OutputChannel;
  run: CommandRunner;
}

export function setupWorldWatcher(deps: WorldWatcherDeps): void {
  const { ctx, ctl, robots, onWorldChanged, out, run } = deps;

  /** Applies world.yaml edits: views apply immediately; scene changes auto-pause with warning and apply right away. */
  const applyWorld = async (): Promise<void> => {
    onWorldChanged();
    if (!ctl.running || !ctl.state.worldFile) return;
    let w: World;
    let views: World["views"];
    try {
      w = loadWorld(ctl.state.worldFile);
      ({ views } = ctl.expand(w));
    } catch (e) {
      out.appendLine(`world.yaml: ${errorMessage(e)}`);
      return;
    }
    await ctl.request("set_views", { views });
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
  let soon: NodeJS.Timeout | undefined;
  const changed = async (uri: vscode.Uri): Promise<void> => {
    if (uri.fsPath !== ctl.state.worldFile) await ctl.refresh(); // one that was not there, or was gone for a moment
    if (uri.fsPath !== ctl.state.worldFile) return;
    clearTimeout(soon); // VS Code tells of one save two or three times, up to 0.1 s apart
    soon = setTimeout(() => void run("world.yaml", applyWorld)(), SETTLE_MS);
  };
  watcher.onDidChange((uri) => void changed(uri));
  watcher.onDidCreate((uri) => void changed(uri)); // a file renamed into its place is a new one
  watcher.onDidDelete(() => void ctl.refresh());
  let wasPaused = false;
  const onCtlChange = () => {
    const paused = ctl.running && !!ctl.state.status?.paused;
    if (paused && !wasPaused && ctl.state.worldChanged) void run("world.yaml", applyWorld)();
    wasPaused = paused;
  };
  ctl.on("change", onCtlChange);
  ctx.subscriptions.push(
    watcher,
    vscode.workspace.onDidChangeWorkspaceFolders(() => void ctl.refresh()),
    {
      dispose: () => {
        clearTimeout(soon);
        ctl.off("change", onCtlChange);
      },
    },
  );
}
