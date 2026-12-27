// "Robots" tree: the imported robots, whether each is in the world, and what the world built from
// its robot.yaml (resources arrive by stage, and fw can bind only what is built).

import * as vscode from "vscode";
import { type Robots } from "../robots";
import { type ThingRef } from "../shared/webview_protocol";
import { type InstanceSummary } from "../world_client";
import { type WorldController } from "../world_controller";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

export class InstanceItem extends BaseTreeItem<InstanceItem> {
  constructor(
    label: string,
    opts: Partial<vscode.TreeItem> = {},
    children: InstanceItem[] = [],
    readonly ns?: string,
    /** What it is in world.yaml. */
    readonly ref?: ThingRef,
  ) {
    super(label, opts, children, vscode.TreeItemCollapsibleState.Collapsed);
  }
}

function resources(inst: InstanceSummary): InstanceItem[] {
  const out: InstanceItem[] = [];
  for (const what of ["sensors", "actuators", "truth"] as const) {
    const built = new Set(inst.built[what]);
    const topic = (n: string) => inst.topics?.[what]?.[n] ?? "";
    const kids = inst.declared[what].map(
      (n) =>
        new InstanceItem(n, {
          description: built.has(n) ? topic(n) : "not built yet",
          iconPath: new vscode.ThemeIcon(built.has(n) ? "check" : "circle-outline"),
          tooltip: built.has(n)
            ? `${topic(n)} (fw can bind it)`
            : "declared in robot.yaml; the world does not build it yet, so fw cannot bind it",
        }),
    );
    if (kids.length) {
      out.push(
        new InstanceItem(
          what,
          { description: `${built.size}/${kids.length} built`, iconPath: new vscode.ThemeIcon("symbol-field") },
          kids,
        ),
      );
    }
  }
  return out;
}

export class InstancesView extends ReactiveTreeProvider<InstanceItem> {
  constructor(
    private readonly ctl: WorldController,
    private readonly robots: Robots,
  ) {
    super();
    this.listen(ctl, "change", () => this.fire());
  }

  getChildren(i?: InstanceItem): InstanceItem[] {
    if (i) return i.children;
    const live = new Map(this.ctl.state.instances.map((x) => [x.ns, x]));
    const running = this.ctl.running;
    const out: InstanceItem[] = [];
    for (const s of this.robots.saved) {
      const inst = live.get(s.ns);
      live.delete(s.ns);
      const state = inst ? "in the world" : running ? "not placed (see the log)" : "placed when the world starts";
      const item = new InstanceItem(
        s.ns,
        {
          description: `${inst?.robot ?? ""} · ${state}`.replace(/^ · /, ""),
          tooltip: `${s.folder}\n${state}`,
          iconPath: new vscode.ThemeIcon(inst ? "robot" : "circle-slash"),
          contextValue: inst ? "fwSim.instance.placed" : "fwSim.instance.saved",
        },
        [
          new InstanceItem("folder", {
            description: s.folder + (inst ? " · mounted" : ""),
            tooltip: inst
              ? `in the robots root, mounted read-only at ${inst.path.replace(/\/[^/]*$/, "")}: Reload places what is in the folder now`
              : undefined,
            iconPath: new vscode.ThemeIcon("folder"),
          }),
          ...(inst ? resources(inst) : []),
        ],
        s.ns,
        { kind: "robot", name: s.ns },
      );
      item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      out.push(item);
    }
    for (const inst of live.values()) {
      // placed by someone else (another window, a script, a test)
      out.push(
        new InstanceItem(
          inst.ns,
          {
            description: `${inst.robot} · placed by someone else, not in world.yaml`,
            tooltip:
              `${inst.ns} is in the world but not in world.yaml, so it is gone after the world restarts.\n` +
              `Built from ${inst.path} (inside the world).\nKeep: write it into world.yaml. Remove: take it out of the world.`,
            iconPath: new vscode.ThemeIcon("warning"),
            contextValue: "fwSim.instance.foreign",
          },
          [
            new InstanceItem("robot.yaml in the world", {
              description: inst.path,
              iconPath: new vscode.ThemeIcon("file"),
            }),
            ...resources(inst),
          ],
          inst.ns,
        ),
      );
    }
    return out;
  }
}
