// World lifecycle, configuration, and robots-root commands.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { BACKEND_DESCRIPTORS } from "../runtime/registry";
import { BACKEND_KINDS } from "../settings";
import { WORLD_FILE } from "../shared/constants";
import { WorldProblem } from "../shared/errors";
import { BackendKind } from "../shared/types";
import { CommandHandler, CommandRunner, ui } from "../ui/dialogs";
import { WorldController } from "../world_controller";
import { defaultWorldText } from "../world_file";

export interface WorldCommandDeps {
  ctx: vscode.ExtensionContext;
  ctl: WorldController;
  out: vscode.OutputChannel;
  offerLegacy: () => Promise<void>;
}

export function createWorldActions(deps: WorldCommandDeps): {
  setRoot: () => Promise<boolean>;
  createWorld: () => Promise<void>;
} {
  const { ctl, out, offerLegacy } = deps;

  const restartForRoot = async (root: string): Promise<void> => {
    const yes = await ui.confirm(
      `The world restarts to mount the robots root ${root} at /robots. fw launches lose the world until it is back.`,
      "Restart the world",
    );
    if (yes) {
      await ctl.stop();
      await ctl.start();
    }
  };

  /** Asks for the robots root and saves it (fwSim.robotsRoot); a running world restarts (asked first) to mount it. */
  const setRoot = async (): Promise<boolean> => {
    const now = readConfig().robotsRoot;
    const root = await ui.pickFolder({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: "Use as the robots root",
      title: "The folder that holds your robot repositories (one per robot, named as its robot.yaml's name)",
      defaultUri: now && fs.existsSync(now) ? vscode.Uri.file(now) : undefined,
    });
    if (!root) return false;
    await vscode.workspace.getConfiguration("fwSim").update("robotsRoot", root, vscode.ConfigurationTarget.Global);
    out.appendLine(`the robots root is now ${root} (fwSim.robotsRoot); set the same folder for fw`);
    if (ctl.running && (await ctl.mountedRoot()) !== root) await restartForRoot(root);
    return true;
  };

  /** A default world.yaml in one of the window's folders (asked when it has several); opened in the editor. */
  const createWorld = async (): Promise<void> => {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    if (!folders.length) {
      throw new WorldProblem("open a folder first: a world is a folder with world.yaml at its root");
    }
    const folder = folders.length === 1 ? folders[0] : await ui.pick(folders, "Create the world in");
    if (!folder) return;
    const file = path.join(folder, WORLD_FILE);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(
        file,
        defaultWorldText(
          path
            .basename(folder)
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, "_") || "world",
        ),
      );
      out.appendLine(`created ${file}`);
    }
    ctl.chosen = file;
    await ctl.refresh();
    await vscode.window.showTextDocument(vscode.Uri.file(file));
    await offerLegacy();
  };

  return { setRoot, createWorld };
}

export function registerWorldCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  out: vscode.OutputChannel,
  actions: { setRoot: () => Promise<boolean>; createWorld: () => Promise<void> },
  run: CommandRunner,
): void {
  const cmd = (id: string, what: string, f: CommandHandler) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

  cmd("fwSim.createWorld", "create world", actions.createWorld);
  cmd("fwSim.openWorld", "open world", async () => {
    await vscode.window.showTextDocument(vscode.Uri.file(ctl.worldFile()));
  });
  cmd("fwSim.pullImage", "pull", () => ctl.pull());
  cmd("fwSim.start", "start", async () => {
    out.show(true);
    await ctl.start();
  });
  cmd("fwSim.stop", "stop", () => ctl.stop());
  cmd("fwSim.restart", "restart", async () => {
    await ctl.stop();
    await ctl.start();
  });
  cmd("fwSim.pause", "pause", () => ctl.request("pause"));
  cmd("fwSim.resume", "resume", () => ctl.request("resume"));
  cmd("fwSim.reset", "reset", () => ctl.request("reset"));
  cmd("fwSim.refresh", "refresh", () => ctl.refresh());
  cmd("fwSim.showLog", "log", async () => out.show());
  cmd("fwSim.setRobotsRoot", "robots root", () => actions.setRoot());
  cmd("fwSim.selectBackend", "select backend", async () => {
    const cfg = vscode.workspace.getConfiguration("fwSim");
    const current = readConfig().backend;
    const items = BACKEND_KINDS.map(
      (k) => `${k} — ${BACKEND_DESCRIPTORS[k].label}${k === current ? " (current)" : ""}`,
    );
    const picked = await ui.pick(items, "Select simulator backend (fwSim.backend)");
    if (!picked) return;
    const next = picked.split(" — ")[0] as BackendKind;
    if (next === current) return;

    let shouldRestart = false;
    if (ctl.running) {
      const choice = await vscode.window.showWarningMessage(
        `Switch simulator backend from ${current} to ${BACKEND_DESCRIPTORS[next].label}? The running world will be stopped first.`,
        { modal: true },
        "Switch & Restart",
        "Switch & Stop",
      );
      if (!choice) return;
      shouldRestart = choice === "Switch & Restart";
      await ctl.stop();
    }

    // Update workspace/folder overrides if present so they never shadow the new Global choice
    const inspected = cfg.inspect<BackendKind>("backend");
    if (inspected?.workspaceFolderValue !== undefined) {
      await cfg.update("backend", next, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    if (inspected?.workspaceValue !== undefined) {
      await cfg.update("backend", next, vscode.ConfigurationTarget.Workspace);
    }
    await cfg.update("backend", next, vscode.ConfigurationTarget.Global);
    out.appendLine(`simulator backend set to ${next} (${BACKEND_DESCRIPTORS[next].label})`);

    await ctl.refresh();
    if (shouldRestart) {
      await ctl.start();
    }
  });
  cmd("fwSim.openSettings", "settings", async () => {
    await vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${ctx.extension.id}`);
  });
}
