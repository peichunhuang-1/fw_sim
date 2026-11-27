// "Robots" tree: the imported robots, whether each is in the world, and what the world built from
// its robot.yaml (resources arrive by stage, and fw can bind only what is built).

import * as vscode from "vscode";
import { Robots } from "../robots";
import { WorldController } from "../world_controller";
import { InstanceSummary } from "../world_client";

export class InstanceItem extends vscode.TreeItem {
  constructor(label: string, opts: Partial<vscode.TreeItem> = {}, readonly children: InstanceItem[] = [], readonly ns?: string) {
    super(label, children.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    Object.assign(this, opts);
  }
}

function resources(inst: InstanceSummary): InstanceItem[] {
  const out: InstanceItem[] = [];
  for (const what of ["sensors", "actuators", "truth"] as const) {
    const built = new Set(inst.built[what]);
    const topic = (n: string) =>
      what === "sensors" ? `/${inst.ns}/${n}` : what === "actuators" ? `/${inst.ns}/${n}/cmd` : `/${inst.ns}/truth/${n}`;
    const kids = inst.declared[what].map((n) => new InstanceItem(n, {
      description: built.has(n) ? topic(n) : "not built yet",
      iconPath: new vscode.ThemeIcon(built.has(n) ? "check" : "circle-outline"),
      tooltip: built.has(n) ? `${topic(n)} (fw can bind it)` : "declared in robot.yaml; the world does not build it yet, so fw cannot bind it",
    }));
    if (kids.length) {
      out.push(new InstanceItem(what, { description: `${built.size}/${kids.length} built`, iconPath: new vscode.ThemeIcon("symbol-field") }, kids));
    }
  }
  return out;
}

export class InstancesView implements vscode.TreeDataProvider<InstanceItem> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly ctl: WorldController, private readonly robots: Robots) {
    ctl.on("change", () => this.changed.fire());
  }

  getTreeItem(i: InstanceItem) {
    return i;
  }

  getChildren(i?: InstanceItem): InstanceItem[] {
    if (i) return i.children;
    const live = new Map(this.ctl.state.instances.map((x) => [x.ns, x]));
    const running = this.ctl.running;
    const out: InstanceItem[] = [];
    for (const s of this.robots.saved) {
      const inst = live.get(s.ns);
      live.delete(s.ns);
      const via = inst ? this.robots.via.get(s.ns) : undefined;
      const state = inst ? "in the world" : running ? "not placed (see the log)" : "placed when the world starts";
      const item = new InstanceItem(s.ns, {
        description: `${inst?.robot ?? ""} · ${state}`.replace(/^ · /, ""),
        tooltip: `${s.folder}\n${state}`,
        iconPath: new vscode.ThemeIcon(inst ? "robot" : "circle-slash"),
        contextValue: inst ? "fwSim.instance.placed" : "fwSim.instance.saved",
      }, [new InstanceItem("folder", {
        description: s.folder + (via === "mount" ? " · mounted" : via === "copy" ? " · copied in (not under the robots root)" : ""),
        tooltip: via === "mount" ? "in the robots root, mounted read-only at /robots: Reload places what is in the folder now"
          : via === "copy" ? "outside the robots root (fwSim.robotsRoot), so copied in; Reload copies it again. Move it under the root to have it mounted."
          : undefined,
        iconPath: new vscode.ThemeIcon("folder"),
      }), ...(inst ? resources(inst) : [])], s.ns);
      item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
      out.push(item);
    }
    for (const inst of live.values()) { // placed by someone else (another window, a script, a test)
      out.push(new InstanceItem(inst.ns, {
        description: `${inst.robot} · placed by someone else, not remembered`,
        tooltip: `${inst.ns} is in the world but was not imported here, so it is gone after the world restarts.\n` +
          `Built from ${inst.path} (inside the world).\nKeep: remember it from its folder. Remove: take it out of the world.`,
        iconPath: new vscode.ThemeIcon("warning"),
        contextValue: "fwSim.instance.foreign",
      }, [new InstanceItem("robot.yaml in the world", { description: inst.path, iconPath: new vscode.ThemeIcon("file") }), ...resources(inst)], inst.ns));
    }
    return out;
  }
}
