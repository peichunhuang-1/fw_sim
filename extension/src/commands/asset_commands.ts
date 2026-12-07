// Commands for Asset Library management and placing/removing objects in world.yaml.
// Mutating a running world automatically pauses it with a warning notification first.

import * as path from "node:path";
import * as vscode from "vscode";
import {
  copyToProject,
  importSingleAsset,
  installFromArchive,
  installFromGit,
  linkLocalLibrary,
  promoteToGlobal,
  sanitizeId,
  uninstallLibrary,
  updateGitLibrary,
} from "../assets/installer";
import { findMissingLibraries, listLibraries } from "../assets/store";
import { readConfig } from "../config";
import { WorldEditor } from "../editor/world_editor";
import { Robots } from "../robots";
import { ASSET_MODEL_SUFFIXES, NAME, NAME_RULE } from "../shared/constants";
import { AssetScope, Vec3, WorldObject } from "../shared/types";
import { CommandHandler, CommandRunner, notifyAutoPaused } from "../ui/dialogs";
import { AssetTreeItem, AssetsView } from "../views/assets_view";
import { ObjectsView } from "../views/objects_view";
import { ensurePausedForEdit } from "../world/auto_pause";
import { WorldController } from "../world_controller";
import { loadWorld, setEntry } from "../world_file";

function parseVec3Input(raw: string): Vec3 | undefined {
  const parts = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

async function pickScope(worldFolder: string | undefined): Promise<AssetScope | undefined> {
  const items: Array<vscode.QuickPickItem & { scope: AssetScope }> = [];
  if (worldFolder) {
    items.push({
      label: "$(folder) Project library",
      description: "<world>/libraries (overrides global, portable with this world)",
      scope: "project",
    });
  }
  items.push({
    label: "$(globe) Global library",
    description: "~/.local/share/fw_sim/libraries (shared across all worlds)",
    scope: "global",
  });
  const pick = await vscode.window.showQuickPick(items, { title: "Select Asset Library scope" });
  return pick?.scope;
}

export function registerAssetCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  robots: Robots,
  objectsView: ObjectsView,
  assetsView: AssetsView,
  editor: WorldEditor,
  out: vscode.OutputChannel,
  run: CommandRunner,
): void {
  const cmd = (id: string, what: string, f: CommandHandler) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

  const refreshAll = () => {
    objectsView.reload();
    assetsView.reload();
    editor.reload();
  };

  const currentWorldFolder = (): string | undefined => {
    const f = ctl.state.worldFile ?? ctl.locate();
    return f ? path.dirname(f) : undefined;
  };

  async function writeAndSyncObject(name: string, obj: WorldObject | undefined, actionLabel: string): Promise<void> {
    const worldFile = ctl.worldFile();
    await ensurePausedForEdit(ctl, actionLabel, notifyAutoPaused);
    setEntry(worldFile, "objects", name, obj);
    ctl.emit("change", ctl.state);
    if (ctl.running) {
      for (const line of await robots.apply()) out.appendLine(`world.yaml: ${line}`);
      ctl.noteApplied(loadWorld(worldFile));
    }
    refreshAll();
  }

  cmd("fwSim.openWorldEditor", "open world editor", async () => {
    editor.open();
  });

  cmd("fwSim.focusObjectInEditor", "focus object in world editor", async (arg?: unknown) => {
    const name = typeof arg === "string" ? arg : (arg as { name?: string } | undefined)?.name;
    editor.open(name);
  });

  cmd("fwSim.refreshAssets", "refresh asset libraries", async () => {
    refreshAll();
  });

  cmd("fwSim.installLibrary", "install asset library", async () => {
    const method = await vscode.window.showQuickPick(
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
    const worldFolder = currentWorldFolder();
    const scope = await pickScope(worldFolder);
    if (!scope) return;
    const globalRoot = readConfig().assetsRoot;

    if (method.id === "git") {
      const url = await vscode.window.showInputBox({
        title: "Git repository URL",
        prompt: "https://github.com/org/fw-assets.git or local path",
        validateInput: (v) => (v.trim() ? undefined : "Enter a Git URL"),
      });
      if (!url) return;
      const ref = await vscode.window.showInputBox({
        title: "Branch or tag (optional)",
        prompt: "Leave empty for the default branch",
      });
      if (ref === undefined) return;
      const res = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Cloning asset library…` },
        () => installFromGit(url.trim(), { scope, worldFolder, globalRoot, ref: ref.trim() || undefined }),
      );
      if (ctl.state.worldFile) {
        setEntry(ctl.state.worldFile, "libraries", res.name, {
          source: url.trim(),
          ...(ref.trim() ? { ref: ref.trim() } : {}),
          scope,
        });
      }
      out.appendLine(`installed library '${res.name}' (${scope}) at ${res.dir}`);
      refreshAll();
      void vscode.window.showInformationMessage(`fw sim: installed asset library '${res.name}' (${scope})`);
      return;
    }

    if (method.id === "local") {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: "Link Asset Library",
        title: "Select a local Asset Library folder",
      });
      if (!picked?.[0]) return;
      const res = linkLocalLibrary(picked[0].fsPath, { scope, worldFolder, globalRoot });
      out.appendLine(`linked local library '${res.name}' (${scope}) -> ${picked[0].fsPath}`);
      refreshAll();
      void vscode.window.showInformationMessage(`fw sim: linked asset library '${res.name}' (${scope})`);
      return;
    }

    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: false,
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: "Extract Library",
      title: "Select a .zip or .tar.gz asset library archive",
      filters: { Archives: ["zip", "gz", "tgz", "tar"] },
    });
    if (!picked?.[0]) return;
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Extracting asset library…" },
      () => installFromArchive(picked[0].fsPath, { scope, worldFolder, globalRoot }),
    );
    out.appendLine(`extracted library '${res.name}' (${scope}) to ${res.dir}`);
    refreshAll();
    void vscode.window.showInformationMessage(`fw sim: extracted asset library '${res.name}' (${scope})`);
  });

  cmd("fwSim.importAssetFile", "import 3D asset", async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: false,
      canSelectFiles: true,
      canSelectMany: false,
      openLabel: "Import 3D Model",
      title: "Select a 3D model (.glb, .obj, .stl, .usd, .urdf, .xml)",
      filters: {
        "3D Models": ASSET_MODEL_SUFFIXES.map((s) => s.slice(1)),
      },
    });
    if (!picked?.[0]) return;
    const file = picked[0].fsPath;
    const worldFolder = currentWorldFolder();
    const scope = await pickScope(worldFolder);
    if (!scope) return;
    const libraryName = await vscode.window.showInputBox({
      title: "Target library name",
      value: "local_assets",
      validateInput: (v) => (NAME.test(sanitizeId(v)) ? undefined : NAME_RULE),
    });
    if (!libraryName) return;
    const defaultId = sanitizeId(path.basename(file, path.extname(file)));
    const assetId = await vscode.window.showInputBox({
      title: "Asset ID",
      value: defaultId,
      validateInput: (v) => (NAME.test(sanitizeId(v)) ? undefined : NAME_RULE),
    });
    if (!assetId) return;
    const res = importSingleAsset(file, {
      scope,
      worldFolder,
      globalRoot: readConfig().assetsRoot,
      libraryName,
      assetId,
    });
    out.appendLine(`imported asset '${res.ref}' (${scope}) at ${res.assetDir}`);
    refreshAll();
    const action = await vscode.window.showInformationMessage(
      `fw sim: imported '${res.ref}' (${scope})`,
      ...(ctl.state.worldFile ? ["Place in world"] : []),
    );
    if (action === "Place in world") {
      await vscode.commands.executeCommand("fwSim.placeObject", { asset: res.ref });
    }
  });

  cmd("fwSim.placeObject", "place object", async (arg?: unknown) => {
    const worldFile = ctl.worldFile();
    const world = loadWorld(worldFile);
    const presetAsset = (arg as { asset?: string } | undefined)?.asset;

    let kind: "box" | "cylinder" | "sphere" | "asset" | "file" = "box";
    let selectedAsset = presetAsset;

    if (presetAsset) {
      kind = "asset";
    } else {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "$(symbol-struct) Box", description: "Static/dynamic box primitive", id: "box" as const },
          {
            label: "$(circle-outline) Cylinder",
            description: "Cylinder primitive (radius, height)",
            id: "cylinder" as const,
          },
          { label: "$(globe) Sphere", description: "Sphere primitive (radius)", id: "sphere" as const },
          {
            label: "$(library) Asset from Library",
            description: "Place an installed asset (<lib>/<id>)",
            id: "asset" as const,
          },
          {
            label: "$(file) 3D File",
            description: "Reference a local .glb/.obj/.stl/.usd/.xml file",
            id: "file" as const,
          },
        ],
        { title: "Place Object in world.yaml" },
      );
      if (!choice) return;
      kind = choice.id;
    }

    if (kind === "asset" && !selectedAsset) {
      const libs = listLibraries(world.folder, readConfig().assetsRoot);
      const assetItems = libs.flatMap((lib) =>
        lib.assets.map((a) => ({
          label: a.ref,
          description: `${lib.scope} · ${a.manifest.category}`,
          detail: a.manifest.model,
          ref: a.ref,
        })),
      );
      if (!assetItems.length) {
        throw new Error(
          "No assets installed yet. Run 'fw sim: Install Asset Library' or 'fw sim: Import 3D Asset File' first.",
        );
      }
      const pick = await vscode.window.showQuickPick(assetItems, { title: "Select Asset to Place" });
      if (!pick) return;
      selectedAsset = pick.ref;
    }

    let filePath: string | undefined;
    if (kind === "file") {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: false,
        canSelectFiles: true,
        canSelectMany: false,
        openLabel: "Select 3D Model",
        defaultUri: vscode.Uri.file(world.folder),
        filters: { "3D Models": ASSET_MODEL_SUFFIXES.map((s) => s.slice(1)) },
      });
      if (!picked?.[0]) return;
      const rel = path.relative(world.folder, picked[0].fsPath);
      filePath =
        !rel.startsWith("..") && !path.isAbsolute(rel) ? `./${rel.split(path.sep).join("/")}` : picked[0].fsPath;
    }

    const baseName = sanitizeId(
      kind === "asset" && selectedAsset
        ? (selectedAsset.split("/").pop() ?? "asset")
        : kind === "file" && filePath
          ? path.basename(filePath, path.extname(filePath))
          : kind,
    );
    let suggested = baseName;
    for (let i = 1; world.objects[suggested]; i++) suggested = `${baseName}_${i}`;

    const name = await vscode.window.showInputBox({
      title: "Object name",
      value: suggested,
      validateInput: (v) => (!NAME.test(v) ? NAME_RULE : world.objects[v] ? `object '${v}' already exists` : undefined),
    });
    if (!name) return;

    const posStr = await vscode.window.showInputBox({
      title: `Position for ${name} [x, y, z] (m)`,
      value: kind === "box" || kind === "cylinder" || kind === "sphere" ? "2, 0, 0.5" : "2, 0, 0",
      validateInput: (v) => (parseVec3Input(v) ? undefined : "Enter three numbers: x, y, z"),
    });
    if (!posStr) return;
    const position = parseVec3Input(posStr)!;

    let obj: WorldObject;
    if (kind === "box") {
      const szStr = await vscode.window.showInputBox({
        title: `Box size for ${name} [x, y, z] (m)`,
        value: "1, 1, 1",
        validateInput: (v) => {
          const parsed = parseVec3Input(v);
          return parsed && parsed.every((n) => n > 0) ? undefined : "Enter three positive numbers: sx, sy, sz";
        },
      });
      if (!szStr) return;
      obj = { box: parseVec3Input(szStr)!, position };
    } else if (kind === "cylinder") {
      const dimStr = await vscode.window.showInputBox({
        title: `Cylinder dimensions for ${name} (radius, height in m)`,
        value: "0.3, 1.0",
        validateInput: (v) => {
          const p = v
            .split(/[\s,]+/)
            .filter(Boolean)
            .map(Number);
          return p.length === 2 && p.every((n) => Number.isFinite(n) && n > 0)
            ? undefined
            : "Enter two positive numbers: radius, height";
        },
      });
      if (!dimStr) return;
      const [radius, height] = dimStr
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number);
      obj = { cylinder: { radius, height }, position };
    } else if (kind === "sphere") {
      const radStr = await vscode.window.showInputBox({
        title: `Sphere radius for ${name} (m)`,
        value: "0.5",
        validateInput: (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? undefined : "Enter a positive radius"),
      });
      if (!radStr) return;
      obj = { sphere: { radius: Number(radStr) }, position };
    } else if (kind === "asset") {
      obj = { asset: selectedAsset!, position };
    } else {
      obj = { file: filePath!, position };
    }

    await writeAndSyncObject(name, obj, `place object ${name}`);
    out.appendLine(`placed object '${name}' into ${worldFile}`);
  });

  cmd("fwSim.removeObject", "remove object", async (arg?: unknown) => {
    const worldFile = ctl.worldFile();
    const world = loadWorld(worldFile);
    const names = Object.keys(world.objects).sort();
    if (!names.length) throw new Error("world.yaml has no objects to remove");
    const name =
      typeof arg === "string"
        ? arg
        : ((arg as { name?: string } | undefined)?.name ??
          (await vscode.window.showQuickPick(names, { title: "Select object to remove" })));
    if (!name || !world.objects[name]) return;
    await writeAndSyncObject(name, undefined, `remove object ${name}`);
    out.appendLine(`removed object '${name}' from ${worldFile}`);
  });

  cmd("fwSim.installMissingLibraries", "install missing libraries", async () => {
    const worldFile = ctl.worldFile();
    const world = loadWorld(worldFile);
    const globalRoot = readConfig().assetsRoot;
    const missing = findMissingLibraries(world, world.folder, globalRoot);
    if (!missing.length) {
      void vscode.window.showInformationMessage("fw sim: all asset libraries referenced by world.yaml are installed.");
      return;
    }
    const installed: string[] = [];
    const undeclared: string[] = [];
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Installing missing asset libraries…" },
      async () => {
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
      },
    );
    if (installed.length) {
      out.appendLine(`installed missing libraries: ${installed.join(", ")}`);
    }
    refreshAll();
    if (undeclared.length) {
      void vscode.window.showWarningMessage(
        `fw sim: libraries without a 'libraries:' source declaration must be installed manually: ${undeclared.join(", ")}`,
      );
    } else {
      void vscode.window.showInformationMessage(
        `fw sim: installed ${installed.length} library(ies): ${installed.join(", ")}`,
      );
    }
  });

  cmd("fwSim.copyLibraryToProject", "copy library to project", async (arg?: unknown) => {
    const item = arg as AssetTreeItem | undefined;
    const lib = item?.library;
    if (!lib || lib.scope !== "global") return;
    const worldFolder = path.dirname(ctl.worldFile());
    const dst = copyToProject(lib.name, worldFolder, readConfig().assetsRoot);
    out.appendLine(`copied global library '${lib.name}' to project: ${dst}`);
    refreshAll();
    void vscode.window.showInformationMessage(`fw sim: copied '${lib.name}' into project libraries`);
  });

  cmd("fwSim.promoteLibraryToGlobal", "promote library to global", async (arg?: unknown) => {
    const item = arg as AssetTreeItem | undefined;
    const lib = item?.library;
    if (!lib || lib.scope !== "project") return;
    const worldFolder = path.dirname(ctl.worldFile());
    const dst = promoteToGlobal(lib.name, worldFolder, readConfig().assetsRoot);
    out.appendLine(`promoted project library '${lib.name}' to global: ${dst}`);
    refreshAll();
    void vscode.window.showInformationMessage(`fw sim: promoted '${lib.name}' to global libraries`);
  });

  cmd("fwSim.updateLibrary", "update git library", async (arg?: unknown) => {
    const item = arg as AssetTreeItem | undefined;
    const lib = item?.library;
    if (!lib) return;
    const msg = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Updating ${lib.name}…` },
      () => updateGitLibrary(lib.dir),
    );
    out.appendLine(`updated library '${lib.name}': ${msg || "up to date"}`);
    refreshAll();
    void vscode.window.showInformationMessage(`fw sim: updated '${lib.name}'`);
  });

  cmd("fwSim.uninstallLibrary", "uninstall library", async (arg?: unknown) => {
    const item = arg as AssetTreeItem | undefined;
    const lib = item?.library;
    if (!lib) return;
    const pick = await vscode.window.showWarningMessage(
      `Remove ${lib.scope} asset library '${lib.name}' (${lib.dir})?`,
      { modal: true },
      "Remove",
    );
    if (pick !== "Remove") return;
    uninstallLibrary(lib.dir);
    out.appendLine(`removed ${lib.scope} library '${lib.name}'`);
    refreshAll();
  });
}
