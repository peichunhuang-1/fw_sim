// "Asset Libraries" sidebar tree: shows dual-scope (Project > Global) installed libraries,
// their assets (clickable to place), and any missing libraries referenced by world.yaml.

import * as path from "node:path";
import * as vscode from "vscode";
import { findMissingLibraries, listLibraries, whatIs } from "../assets/store";
import { type InstalledAsset, type InstalledLibrary } from "../assets/types";
import { readConfig } from "../config";
import { count } from "../shared/format";
import { type AssetScope } from "../shared/types";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

export class AssetTreeItem extends BaseTreeItem<AssetTreeItem> {
  constructor(
    label: string,
    opts: Partial<vscode.TreeItem> = {},
    children: AssetTreeItem[] = [],
    collapsible: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.Expanded,
    readonly library?: InstalledLibrary,
    readonly asset?: InstalledAsset,
  ) {
    super(label, opts, children, collapsible);
  }
}

export class AssetsView extends ReactiveTreeProvider<AssetTreeItem> {
  constructor(private readonly ctl: WorldController) {
    super();
    // the libraries are on disk: read again when the world changes, or on reload(), not on every tick of the world
    let file = ctl.state.worldFile;
    this.listen(ctl, "change", () => {
      if (ctl.state.worldFile === file) return;
      file = ctl.state.worldFile;
      this.fire();
    });
  }

  reload(): void {
    this.fire();
  }

  private buildLibraryNode(lib: InstalledLibrary, overridden: boolean): AssetTreeItem {
    const badges: string[] = [];
    if (lib.manifest.version) badges.push(`v${lib.manifest.version}`);
    badges.push(count(lib.assets.length, "asset"));
    if (lib.isSymlink) badges.push("symlink");
    else if (lib.isGit) badges.push("git");
    if (overridden) badges.push("overridden by project");

    const assetNodes = lib.assets.map(
      (a) =>
        new AssetTreeItem(
          a.manifest.id,
          {
            description: `${a.manifest.category} · ${whatIs(a)}`,
            tooltip: [
              `${a.ref} (${a.scope})`,
              a.modelPath
                ? `model: ${a.modelPath}\ncollision: ${String(a.manifest.collision ?? "coacd")}`
                : `${whatIs(a)}: ${a.manifest.flaw ?? path.join(a.assetDir, "asset.yaml")}`,
              "Click to place into world.yaml",
            ].join("\n"),
            iconPath: new vscode.ThemeIcon("package"),
            contextValue: "fwSim.asset",
            command: {
              command: "fwSim.placeObject",
              title: "Place Asset in World",
              arguments: [{ asset: a.ref }],
            },
          },
          [],
          vscode.TreeItemCollapsibleState.None,
          lib,
          a,
        ),
    );

    const ctx = `fwSim.library.${lib.scope}${lib.isGit ? ".git" : ""}`;
    return new AssetTreeItem(
      lib.name,
      {
        description: badges.join(" · "),
        tooltip: `${lib.name} (${lib.scope})\n${lib.dir}${lib.manifest.description ? `\n${lib.manifest.description}` : ""}`,
        iconPath: new vscode.ThemeIcon(
          lib.isSymlink ? "file-symlink-directory" : lib.isGit ? "repo" : "folder-library",
        ),
        contextValue: ctx,
      },
      assetNodes,
      vscode.TreeItemCollapsibleState.Collapsed,
      lib,
    );
  }

  private buildScopeSection(
    scope: AssetScope,
    libs: InstalledLibrary[],
    projectNames: Set<string>,
  ): AssetTreeItem | undefined {
    const matching = libs.filter((l) => l.scope === scope);
    if (!matching.length) return undefined;
    const title = scope === "project" ? "Project Libraries" : "Global Libraries";
    const desc = scope === "project" ? "<world>/libraries (overrides global)" : "~/.local/share/fw_sim/libraries";
    return new AssetTreeItem(
      title,
      {
        description: desc,
        iconPath: new vscode.ThemeIcon(scope === "project" ? "folder" : "globe"),
        contextValue: `fwSim.scope.${scope}`,
      },
      matching.map((l) => this.buildLibraryNode(l, scope === "global" && projectNames.has(l.name))),
      vscode.TreeItemCollapsibleState.Expanded,
    );
  }

  getChildren(element?: AssetTreeItem): AssetTreeItem[] {
    if (element) return element.children;
    const worldFile = this.ctl.state.worldFile;
    const worldFolder = worldFile ? path.dirname(worldFile) : undefined;
    const globalRoot = readConfig().assetsRoot;
    const libs = listLibraries(worldFolder, globalRoot);
    const projectNames = new Set(libs.filter((l) => l.scope === "project").map((l) => l.name));

    const out: AssetTreeItem[] = [];
    if (worldFile) {
      try {
        const w = loadWorld(worldFile);
        const missing = findMissingLibraries(w, worldFolder, globalRoot);
        if (missing.length) {
          out.push(
            new AssetTreeItem(
              `Missing Libraries (${missing.length})`,
              {
                description: missing.map((m) => m.name).join(", "),
                tooltip: "Libraries referenced in world.yaml that are not yet installed. Click to install.",
                iconPath: new vscode.ThemeIcon("warning", new vscode.ThemeColor("problemsWarningIcon.foreground")),
                contextValue: "fwSim.missingLibraries",
                command: { command: "fwSim.installMissingLibraries", title: "Install Missing Asset Libraries" },
              },
              [],
              vscode.TreeItemCollapsibleState.None,
            ),
          );
        }
      } catch {
        // world.yaml syntax error is surfaced by WorldView
      }
    }

    const proj = this.buildScopeSection("project", libs, projectNames);
    if (proj) out.push(proj);
    const glob = this.buildScopeSection("global", libs, projectNames);
    if (glob) out.push(glob);
    return out;
  }
}
