// Asset Library management commands: install (Git / local / archive), install missing, copy/promote, update, uninstall.

import * as path from "node:path";
import * as vscode from "vscode";
import {
  copyToProject,
  installFromArchive,
  installFromGit,
  linkLocalLibrary,
  promoteToGlobal,
  uninstallLibrary,
  updateGitLibrary,
} from "../assets/installer";
import { findMissingLibraries } from "../assets/store";
import { readConfig } from "../config";
import { AssetScope } from "../shared/types";
import { ui } from "../ui/dialogs";
import { AssetTreeItem } from "../views/assets_view";
import { WorldController } from "../world_controller";
import { loadWorld, setEntry } from "../world_file";
import { CommandRegistrar, pickLibraryScope } from "./common";

export interface LibraryCommandContext {
  ctl: WorldController;
  out: vscode.OutputChannel;
  refreshWorldUi: () => void;
  currentWorldFolder: () => string | undefined;
}

async function installGitLib(
  ctx: LibraryCommandContext,
  scope: AssetScope,
  worldFolder: string | undefined,
  globalRoot: string,
): Promise<void> {
  const url = await ui.ask({
    title: "Git repository URL",
    prompt: "https://github.com/org/fw-assets.git or local path",
    validateInput: (v) => (v.trim() ? undefined : "Enter a Git URL"),
  });
  if (!url) return;
  const ref = await ui.ask({
    title: "Branch or tag (optional)",
    prompt: "Leave empty for the default branch",
  });
  if (ref === undefined) return;
  const res = await ui.withProgress("Cloning asset library…", () =>
    installFromGit(url.trim(), { scope, worldFolder, globalRoot, ref: ref.trim() || undefined }),
  );
  if (ctx.ctl.state.worldFile) {
    setEntry(ctx.ctl.state.worldFile, "libraries", res.name, {
      source: url.trim(),
      ...(ref.trim() ? { ref: ref.trim() } : {}),
      scope,
    });
  }
  ctx.out.appendLine(`installed library '${res.name}' (${scope}) at ${res.dir}`);
  ctx.refreshWorldUi();
  void ui.info(`fw sim: installed asset library '${res.name}' (${scope})`);
}

async function installLocalLib(
  ctx: LibraryCommandContext,
  scope: AssetScope,
  worldFolder: string | undefined,
  globalRoot: string,
): Promise<void> {
  const picked = await ui.pickFolder({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: "Link Asset Library",
    title: "Select a local Asset Library folder",
  });
  if (!picked) return;
  const res = linkLocalLibrary(picked, { scope, worldFolder, globalRoot });
  ctx.out.appendLine(`linked local library '${res.name}' (${scope}) -> ${picked}`);
  ctx.refreshWorldUi();
  void ui.info(`fw sim: linked asset library '${res.name}' (${scope})`);
}

async function installArchiveLib(
  ctx: LibraryCommandContext,
  scope: AssetScope,
  worldFolder: string | undefined,
  globalRoot: string,
): Promise<void> {
  const picked = await ui.pickFile({
    canSelectFolders: false,
    canSelectFiles: true,
    canSelectMany: false,
    openLabel: "Extract Library",
    title: "Select a .zip or .tar.gz asset library archive",
    filters: { Archives: ["zip", "gz", "tgz", "tar"] },
  });
  if (!picked) return;
  const res = await ui.withProgress("Extracting asset library…", () =>
    installFromArchive(picked, { scope, worldFolder, globalRoot }),
  );
  ctx.out.appendLine(`extracted library '${res.name}' (${scope}) to ${res.dir}`);
  ctx.refreshWorldUi();
  void ui.info(`fw sim: extracted asset library '${res.name}' (${scope})`);
}

function libraryFromArg(arg: unknown) {
  return (arg as AssetTreeItem | undefined)?.library;
}

export function registerLibraryCommands(cmd: CommandRegistrar, ctx: LibraryCommandContext): void {
  cmd("fwSim.installLibrary", "install asset library", async () => {
    const method = await ui.pickItem(
      [
        { label: "$(repo-clone) Git repository", description: "Shallow-clone a Git asset library", id: "git" as const },
        {
          label: "$(file-symlink-directory) Local folder",
          description: "Symlink an existing folder",
          id: "local" as const,
        },
        {
          label: "$(file-zip) Archive (.zip / .tar.gz)",
          description: "Extract a library archive",
          id: "archive" as const,
        },
      ],
      { title: "Install Asset Library" },
    );
    if (!method) return;
    const worldFolder = ctx.currentWorldFolder();
    const globalRoot = readConfig().assetsRoot;
    const scope = await pickLibraryScope(worldFolder, globalRoot);
    if (!scope) return;
    if (method.id === "git") await installGitLib(ctx, scope, worldFolder, globalRoot);
    else if (method.id === "local") await installLocalLib(ctx, scope, worldFolder, globalRoot);
    else await installArchiveLib(ctx, scope, worldFolder, globalRoot);
  });

  cmd("fwSim.installMissingLibraries", "install missing libraries", async () => {
    const worldFile = ctx.ctl.worldFile();
    const world = loadWorld(worldFile);
    const globalRoot = readConfig().assetsRoot;
    const missing = findMissingLibraries(world, world.folder, globalRoot);
    if (!missing.length) {
      void ui.info("fw sim: all asset libraries referenced by world.yaml are installed.");
      return;
    }
    const installed: string[] = [];
    const undeclared: string[] = [];
    await ui.withProgress("Installing missing asset libraries…", async () => {
      for (const m of missing) {
        if (!m.decl) {
          undeclared.push(m.name);
          continue;
        }
        const src = m.decl.source;
        if (/^(https?:|git@|ssh:|file:)|\.git$/i.test(src)) {
          await installFromGit(src, {
            scope: m.decl.scope,
            worldFolder: world.folder,
            globalRoot,
            name: m.name,
            ref: m.decl.ref,
          });
        } else {
          linkLocalLibrary(src, { scope: m.decl.scope, worldFolder: world.folder, globalRoot, name: m.name });
        }
        installed.push(m.name);
      }
    });
    if (installed.length) ctx.out.appendLine(`installed missing libraries: ${installed.join(", ")}`);
    ctx.refreshWorldUi();
    if (undeclared.length) {
      void ui.warn(
        `fw sim: libraries without a 'libraries:' source declaration must be installed manually: ${undeclared.join(", ")}`,
      );
    } else {
      void ui.info(`fw sim: installed ${installed.length} library(ies): ${installed.join(", ")}`);
    }
  });

  cmd("fwSim.copyLibraryToProject", "copy library to project", async (arg?: unknown) => {
    const lib = libraryFromArg(arg);
    if (!lib || lib.scope !== "global") return;
    const worldFolder = path.dirname(ctx.ctl.worldFile());
    const dst = copyToProject(lib.name, worldFolder, readConfig().assetsRoot);
    ctx.out.appendLine(`copied global library '${lib.name}' to project: ${dst}`);
    ctx.refreshWorldUi();
    void ui.info(`fw sim: copied '${lib.name}' into project libraries`);
  });

  cmd("fwSim.promoteLibraryToGlobal", "promote library to global", async (arg?: unknown) => {
    const lib = libraryFromArg(arg);
    if (!lib || lib.scope !== "project") return;
    const worldFolder = path.dirname(ctx.ctl.worldFile());
    const dst = promoteToGlobal(lib.name, worldFolder, readConfig().assetsRoot);
    ctx.out.appendLine(`promoted project library '${lib.name}' to global: ${dst}`);
    ctx.refreshWorldUi();
    void ui.info(`fw sim: promoted '${lib.name}' to global libraries`);
  });

  cmd("fwSim.updateLibrary", "update git library", async (arg?: unknown) => {
    const lib = libraryFromArg(arg);
    if (!lib) return;
    const msg = await ui.withProgress(`Updating ${lib.name}…`, () => updateGitLibrary(lib.dir));
    ctx.out.appendLine(`updated library '${lib.name}': ${msg || "up to date"}`);
    ctx.refreshWorldUi();
    void ui.info(`fw sim: updated '${lib.name}'`);
  });

  cmd("fwSim.uninstallLibrary", "uninstall library", async (arg?: unknown) => {
    const lib = libraryFromArg(arg);
    if (!lib) return;
    const pick = await ui.confirm(`Remove ${lib.scope} asset library '${lib.name}' (${lib.dir})?`, "Remove");
    if (pick !== "Remove") return;
    uninstallLibrary(lib.dir);
    ctx.out.appendLine(`removed ${lib.scope} library '${lib.name}'`);
    ctx.refreshWorldUi();
  });
}
