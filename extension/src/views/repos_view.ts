// The robots and worlds of the fixed assets folder (asset_repos.ts), each its own git repository: a Robots and a
// Worlds group, a row each with where it is (branch, changes, ahead/behind, local only). Listing them runs git,
// so it is done after a change and on Refresh, and the tree shows the last listing.

import * as vscode from "vscode";
import {
  type AssetKind,
  type AssetStatus,
  assetTooltip,
  checkTools,
  describeAsset,
  listAssets,
  rootOf,
} from "../asset_repos";
import { ReactiveTreeProvider } from "./base_tree";

export class RepoItem extends vscode.TreeItem {
  constructor(readonly repo: AssetStatus) {
    super(repo.name, vscode.TreeItemCollapsibleState.None);
    this.id = `fwSim.repo.${repo.kind}.${repo.name}`;
    this.description = describeAsset(repo);
    this.tooltip = assetTooltip(repo);
    this.contextValue = `fwSim.repo.${repo.kind}${repo.repo ? ".git" : ""}`;
    this.iconPath = new vscode.ThemeIcon(
      repo.problem ? "warning" : repo.kind === "robot" ? "robot" : "globe",
      repo.problem ? new vscode.ThemeColor("list.warningForeground") : undefined,
    );
    this.command =
      repo.kind === "world"
        ? { command: "fwSim.repo.openWorld", title: "Open the world", arguments: [repo] }
        : { command: "fwSim.repo.openRobot", title: "Open robot.yaml", arguments: [repo] };
  }
}

export class RepoGroup extends vscode.TreeItem {
  constructor(
    readonly kind: AssetKind,
    readonly children: RepoItem[],
  ) {
    super(kind === "robot" ? "Robots" : "Worlds", vscode.TreeItemCollapsibleState.Expanded);
    this.id = `fwSim.repoGroup.${kind}`;
    this.contextValue = `fwSim.repoGroup.${kind}`;
    this.description = children.length ? String(children.length) : "none yet";
    this.tooltip = rootOf(kind);
    this.iconPath = new vscode.ThemeIcon(kind === "robot" ? "robot" : "globe");
  }
}

export class ReposView extends ReactiveTreeProvider<vscode.TreeItem> {
  private robots: AssetStatus[] = [];
  private worlds: AssetStatus[] = [];
  /** Why the folder cannot be managed here (git or git-lfs missing), else "". */
  toolsProblem = "";
  private loading: Promise<void> | undefined;

  constructor() {
    super();
    void this.reload();
  }

  /** Lists the folder again (git status of each); concurrent calls share one listing. */
  reload(): Promise<void> {
    this.loading ??= (async () => {
      try {
        this.toolsProblem = await checkTools().then(
          () => "",
          (e: Error) => e.message,
        );
        [this.robots, this.worlds] = await Promise.all([listAssets("robot"), listAssets("world")]);
      } catch {
        // a folder that cannot be read: what it had stays listed
      } finally {
        this.loading = undefined;
        this.fire();
      }
    })();
    return this.loading;
  }

  all(): AssetStatus[] {
    return [...this.robots, ...this.worlds];
  }

  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e instanceof RepoGroup) return e.children;
    if (e) return [];
    return [
      new RepoGroup(
        "robot",
        this.robots.map((s) => new RepoItem(s)),
      ),
      new RepoGroup(
        "world",
        this.worlds.map((s) => new RepoItem(s)),
      ),
    ];
  }
}
