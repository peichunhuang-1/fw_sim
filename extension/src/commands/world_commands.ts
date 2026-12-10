// World lifecycle, configuration, and robots-root commands.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { defaultOmniPerceptionDir, LIVOX_TABLES, missingLivoxPatterns } from "../omniperception";
import { BACKEND_DESCRIPTORS } from "../runtime/registry";
import { BACKEND_KINDS } from "../settings";
import { LIVOX_PATTERNS, WORLD_FILE } from "../shared/constants";
import { WorldProblem } from "../shared/errors";
import { BackendKind } from "../shared/types";
import { CommandRunner, ui } from "../ui/dialogs";
import { WorldController } from "../world_controller";
import { copyTemplate, worldTemplates } from "../world/templates";
import { defaultWorldText } from "../world_file";
import { makeCommandRegistrar, pickWorkspaceFolder } from "./common";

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

  /** A world.yaml in one of the window's folders (asked when it has several), from a template; opened in the editor. */
  const createWorld = async (): Promise<void> => {
    const folder = await pickWorkspaceFolder(
      "Create the world in",
      () => new WorldProblem("open a folder first: a world is a folder with world.yaml at its root"),
    );
    if (!folder) return;
    const file = path.join(folder, WORLD_FILE);
    if (!fs.existsSync(file)) {
      const templates = worldTemplates(path.join(deps.ctx.extensionPath, "dist", "world"));
      const pick = templates.length
        ? await ui.pickItem(
            [
              { label: "Blank", description: "a ground plane and nothing on it", dir: "" },
              ...templates.map((t) => ({ label: t.name, detail: t.description, dir: t.dir })),
            ],
            { title: "Start the world from", matchOnDetail: true },
          )
        : { label: "Blank", dir: "" };
      if (!pick) return;
      const name =
        path
          .basename(folder)
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, "_") || "world";
      if (pick.dir) copyTemplate(pick.dir, folder, name);
      else fs.writeFileSync(file, defaultWorldText(name));
      out.appendLine(`created ${file}${pick.dir ? ` from the ${pick.label} template` : ""}`);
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
  const cmd = makeCommandRegistrar(ctx, run);

  cmd("fwSim.createWorld", "create world", actions.createWorld);
  cmd("fwSim.openWorld", "open world", async () => {
    await vscode.window.showTextDocument(vscode.Uri.file(ctl.worldFile()));
  });
  cmd("fwSim.pullImage", "pull", () => ctl.pull());
  cmd("fwSim.start", "start", async () => {
    out.show(true);
    await ctl.start();
  });
  cmd("fwSim.stop", "stop", async () => {
    // another folder's world: its window may be closed (a world outlives its window), so this one can stop it
    if (ctl.state.phase === "elsewhere") {
      const yes = "Stop it";
      if ((await ui.confirm(`${ctl.state.detail ?? "another folder's world is running"}. Stop it?`, yes)) !== yes)
        return;
    }
    await ctl.stop();
  });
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
    const items = BACKEND_KINDS.map((backend) => ({
      backend,
      label: backend,
      description: `${BACKEND_DESCRIPTORS[backend].label}${backend === current ? " (current)" : ""}`,
    }));
    const picked = await ui.pickItem(items, { title: "Select simulator backend (fwSim.backend)" });
    if (!picked) return;
    const next = picked.backend;
    if (next === current) return;

    let shouldRestart = false;
    if (ctl.running) {
      const choice = await ui.confirmChoice(
        `Switch simulator backend from ${current} to ${BACKEND_DESCRIPTORS[next].label}? The running world will be stopped first.`,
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
  cmd("fwSim.downloadLidarPatterns", "download LiDAR scan patterns", async () => {
    const cacheDir = defaultOmniPerceptionDir();
    const missing = new Set(missingLivoxPatterns(LIVOX_PATTERNS, cacheDir));
    const items = LIVOX_PATTERNS.map((pattern) => {
      const spec = LIVOX_TABLES[pattern];
      const mb = (spec.sizeBytes / 1_000_000).toFixed(1);
      const cached = !missing.has(pattern);
      return {
        pattern,
        label: pattern,
        description: cached ? `cached (${mb} MB)` : `not downloaded (~${mb} MB)`,
        detail: spec.filename,
        picked: !cached,
      };
    });
    const picked = await ui.pickItems(items, {
      title: `Download OmniPerception LiDAR scan patterns to ${cacheDir}`,
      placeHolder: "Select Livox scan patterns to download (pre-selected: not yet cached)",
    });
    if (!picked || !picked.length) return;
    const downloaded = await ctl.ensureLidarPatterns(picked.map((p) => p.pattern));
    if (downloaded.length) {
      void ui.info(`fw sim: downloaded LiDAR scan pattern(s): ${downloaded.join(", ")}`);
    } else {
      void ui.info(`fw sim: selected LiDAR scan pattern(s) are already cached in ${cacheDir}`);
    }
  });
  cmd("fwSim.openSettings", "settings", async () => {
    await vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${ctx.extension.id}`);
  });
}
