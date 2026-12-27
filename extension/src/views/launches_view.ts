// "fw launches" tree: who has said hello, which boxes of each launch are still missing, and the
// hellos the world refused, with the reason (the protocol asks the world to show it).

import * as vscode from "vscode";
import { missingText } from "../world_client";
import { type WorldController } from "../world_controller";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

class LaunchItem extends BaseTreeItem<LaunchItem> {}

export class LaunchesView extends ReactiveTreeProvider<LaunchItem> {
  constructor(private readonly ctl: WorldController) {
    super();
    this.listen(ctl, "change", () => this.fire());
  }

  getChildren(i?: LaunchItem): LaunchItem[] {
    if (i) return i.children;
    const { launches, refused } = this.ctl.state.participants;
    const out: LaunchItem[] = launches.map(
      (l) =>
        new LaunchItem(
          `launch ${l.launch}`,
          {
            description: `${l.ns} · ${l.joined.length}/${l.boxes.length} boxes`,
            iconPath: new vscode.ThemeIcon(
              l.left?.length ? "warning" : l.missing.length ? "loading~spin" : "pass-filled",
            ),
            tooltip: missingText(l) || "every box has said hello",
          },
          l.boxes.map(
            (b) =>
              new LaunchItem(b, {
                description: l.joined.includes(b) ? "joined" : l.left?.includes(b) ? "ended" : "no hello yet",
                iconPath: new vscode.ThemeIcon(
                  l.joined.includes(b) ? "check" : l.left?.includes(b) ? "warning" : "circle-outline",
                ),
              }),
          ),
        ),
    );
    for (const r of refused) {
      out.push(
        new LaunchItem(
          `${r.launch}/${r.box}`,
          {
            description: "refused",
            iconPath: new vscode.ThemeIcon("error"),
            tooltip: r.problems.join("\n"),
          },
          r.problems.map((p) => new LaunchItem(p, { iconPath: new vscode.ThemeIcon("dash"), tooltip: p })),
        ),
      );
    }
    return out;
  }
}
