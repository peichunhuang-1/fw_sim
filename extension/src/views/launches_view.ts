// "fw launches" tree: who has said hello, which boxes of each launch are still missing, and the
// hellos the world refused, with the reason (the protocol asks the world to show it).

import * as vscode from "vscode";
import { WorldController } from "../world_controller";

class Item extends vscode.TreeItem {
  constructor(label: string, opts: Partial<vscode.TreeItem> = {}, readonly children: Item[] = []) {
    super(label, children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    Object.assign(this, opts);
  }
}

export class LaunchesView implements vscode.TreeDataProvider<Item> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly ctl: WorldController) {
    ctl.on("change", () => this.changed.fire());
  }

  getTreeItem(i: Item) {
    return i;
  }

  getChildren(i?: Item): Item[] {
    if (i) return i.children;
    const { launches, refused } = this.ctl.state.participants;
    const out: Item[] = launches.map((l) => new Item(`launch ${l.launch}`, {
      description: `${l.ns} · ${l.joined.length}/${l.boxes.length} boxes`,
      iconPath: new vscode.ThemeIcon(l.missing.length ? "loading~spin" : "pass-filled"),
      tooltip: l.missing.length ? `waiting for hello from ${l.missing.join(", ")}` : "every box has said hello",
    }, l.boxes.map((b) => new Item(b, {
      description: l.joined.includes(b) ? "joined" : "no hello yet",
      iconPath: new vscode.ThemeIcon(l.joined.includes(b) ? "check" : "circle-outline"),
    }))));
    for (const r of refused) {
      out.push(new Item(`${r.launch}/${r.box}`, {
        description: "refused",
        iconPath: new vscode.ThemeIcon("error"),
        tooltip: r.problems.join("\n"),
      }, r.problems.map((p) => new Item(p, { iconPath: new vscode.ThemeIcon("dash"), tooltip: p }))));
    }
    return out;
  }
}
