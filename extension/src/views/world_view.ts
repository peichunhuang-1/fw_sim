// The "World" tree in the fw sim view container: what the world is doing and how it is set up.

import * as vscode from "vscode";
import { rosEnv } from "../docker";
import { ControllerState, WorldController } from "../world_controller";

class Item extends vscode.TreeItem {
  constructor(label: string, description?: string, opts: Partial<vscode.TreeItem> = {}, readonly children: Item[] = []) {
    super(label, children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    this.description = description;
    Object.assign(this, opts);
  }
}

const PHASE: Record<ControllerState["phase"], [string, string]> = {
  unknown: ["checking…", "loading~spin"],
  "no-image": ["no image: pull it first", "cloud-download"],
  pulling: ["pulling the image", "loading~spin"],
  stopped: ["stopped", "debug-stop"],
  starting: ["starting", "loading~spin"],
  running: ["running", "pass-filled"],
  stopping: ["stopping", "loading~spin"],
  failed: ["failed", "error"],
  elsewhere: ["another folder's world is running", "warning"],
};

export function secs(t_ns: number): string {
  return `${(t_ns / 1e9).toFixed(3)} s`;
}

export class WorldView implements vscode.TreeDataProvider<Item> {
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
    const s = this.ctl.state;
    const c = s.config;
    // no world in this window: nothing, so the view's welcome (create one, open a folder) shows
    if (!s.worldFile && !["running", "starting", "stopping", "elsewhere"].includes(s.phase)) return [];
    const [label, icon] = PHASE[s.phase];
    const top: Item[] = [];
    let phase = label;
    if (s.phase === "running" && s.status?.paused) phase = "paused";
    top.push(new Item("World", phase, {
      iconPath: new vscode.ThemeIcon(s.status?.paused ? "debug-pause" : icon),
      tooltip: s.detail ?? phase,
      contextValue: `world.${s.phase}${s.status?.paused ? ".paused" : ""}`,
    }));
    if (s.detail) top.push(new Item("", s.detail, { iconPath: new vscode.ThemeIcon("info"), tooltip: s.detail }));
    if (s.worldFile) {
      top.push(new Item("world.yaml", s.worldFile + (s.worldChanged ? " · changed: applies at the next pause" : ""), {
        iconPath: new vscode.ThemeIcon(s.worldChanged ? "diff-modified" : "file"),
        command: { command: "fwSim.openWorld", title: "Open world.yaml" },
        tooltip: s.worldChanged ? "world.yaml changed while the world runs: the change applies when you pause it" : "this window's world",
      }));
    }
    if (s.status) {
      const st = s.status;
      top.push(new Item("Time", `${secs(st.t_ns)} · step ${st.k} · epoch ${st.epoch}`, { iconPath: new vscode.ThemeIcon("clock") }));
      top.push(new Item("Speed", `${st.rtf.toFixed(2)}× realtime (target ${st.rtf_target || "max"})`, { iconPath: new vscode.ThemeIcon("dashboard") }));
      top.push(new Item("Mode", `${st.mode} · physics ${st.physics_dt * 1e3} ms · render ${st.render_dt ? `${(st.render_dt * 1e3).toFixed(1)} ms` : "on demand"}`, { iconPath: new vscode.ThemeIcon("settings") }));
    }
    const env = rosEnv(c);
    top.push(new Item("Environment", undefined, { iconPath: new vscode.ThemeIcon("server-environment") }, [
      new Item("Image", s.image, { iconPath: new vscode.ThemeIcon(s.imagePresent ? "check" : "cloud-download"), tooltip: s.imagePresent ? "present" : "not pulled" }),
      new Item("Container", `${c.containerName} (${s.container})`, { iconPath: new vscode.ThemeIcon("vm") }),
      new Item("ROS_DOMAIN_ID", env.ROS_DOMAIN_ID),
      new Item("RMW", env.RMW_IMPLEMENTATION),
      ...(env.ROS_DISCOVERY_SERVER ? [new Item("Discovery server", env.ROS_DISCOVERY_SERVER)] : []),
      new Item("Control port", String(c.controlPort)),
    ]));
    return top;
  }
}
