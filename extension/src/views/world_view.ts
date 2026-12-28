// The "World" tree in the fw sim view container: what the world is doing and how it is set up.

import * as vscode from "vscode";
import { rosEnv } from "../docker";
import { ALONE_LIMIT_S } from "../shared/constants";
import { waitingText } from "../world_client";
import { type ControllerState, type WorldController } from "../world_controller";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

class WorldTreeItem extends BaseTreeItem<WorldTreeItem> {
  constructor(
    label: string,
    description?: string,
    opts: Partial<vscode.TreeItem> = {},
    children: WorldTreeItem[] = [],
  ) {
    super(label, { description, ...opts }, children, vscode.TreeItemCollapsibleState.Expanded);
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

/** The row whose checkbox is fwSim.keepRunning. */
export const KEEP_RUNNING = "fwSim.world.keepRunning";

export class WorldView extends ReactiveTreeProvider<WorldTreeItem> {
  constructor(private readonly ctl: WorldController) {
    super();
    this.listen(ctl, "change", () => this.fire());
  }

  getChildren(i?: WorldTreeItem): WorldTreeItem[] {
    if (i) return i.children;
    const s = this.ctl.state;
    const c = s.config;
    // no world in this window: nothing, so the view's welcome (create one, open a folder) shows
    if (!s.worldFile && !["running", "starting", "stopping", "elsewhere"].includes(s.phase)) return [];
    const [label, icon] = PHASE[s.phase];
    const top: WorldTreeItem[] = [];
    let phase = s.phase === "running" && s.status?.paused ? "paused" : label;
    if (!s.usesDocker && s.phase === "no-image") phase = "not installed: prepare environment";
    if (!s.usesDocker && s.phase === "pulling") phase = "installing environment";
    if (s.phase === "running" && s.compiling) phase = "compiling shaders for the first pictures (minutes, only once)";
    const waiting = s.phase === "running" && !s.compiling ? waitingText(s.status) : "";
    if (waiting) phase = waiting;
    const built = s.usesDocker && s.backend !== "isaac"; // MuJoCo / Genesis: an image built here, not pulled
    if (built && s.phase === "no-image") phase = "no image: build it first";
    if (built && s.phase === "pulling") phase = "building the image";
    top.push(
      new WorldTreeItem("World", phase, {
        iconPath: new vscode.ThemeIcon(
          s.compiling || waiting ? "loading~spin" : s.status?.paused ? "debug-pause" : icon,
        ),
        tooltip: s.detail ?? phase,
        contextValue: `fwSim.world.${s.phase}${s.status?.paused ? ".paused" : ""}`,
      }),
      new WorldTreeItem("Backend", `${s.backendLabel} · click to switch`, {
        iconPath: new vscode.ThemeIcon("layers"),
        command: { command: "fwSim.selectBackend", title: "Select simulator backend" },
        tooltip: "Click to switch simulator backend (isaac / genesis / mujoco / mock / remote)",
        contextValue: "fwSim.world.backend",
      }),
    );
    if (s.phase === "elsewhere" && s.elsewhere) {
      top.push(
        new WorldTreeItem("Stop the running world", s.elsewhere, {
          iconPath: new vscode.ThemeIcon("debug-stop"),
          command: { command: "fwSim.stop", title: "Stop the running world" },
          tooltip: `The world of ${s.elsewhere} is running. Click to stop it.`,
        }),
      );
      if (s.worldFile) {
        top.push(
          new WorldTreeItem("Stop it and start this window's world", undefined, {
            iconPath: new vscode.ThemeIcon("debug-restart"),
            command: { command: "fwSim.start", title: "Stop it and start this window's world" },
          }),
        );
      }
    }
    if (s.usesDocker) {
      top.push(
        new WorldTreeItem("Keep running without a window", c.keepRunning ? "until you stop it" : "off", {
          checkboxState: c.keepRunning ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
          contextValue: KEEP_RUNNING,
          tooltip:
            `Off: the world ends by itself ${ALONE_LIMIT_S} s after its window closes. A remote connection that drops ` +
            "does not close the window: VS Code waits for it (3 hours by default).\n" +
            "On: the world never ends by itself, only when you stop it.",
        }),
      );
    }
    // s.detail is a note in the World section's header (sidebar_view.ts)
    if (s.worldFile) {
      top.push(
        new WorldTreeItem("world.yaml", s.worldFile + (s.worldChanged ? " · changed: applies at the next pause" : ""), {
          iconPath: new vscode.ThemeIcon(s.worldChanged ? "diff-modified" : "file"),
          command: { command: "fwSim.openWorld", title: "Open world.yaml" },
          tooltip: s.worldChanged
            ? "world.yaml changed while the world runs: the change applies when you pause it"
            : "this window's world",
        }),
      );
    }
    if (s.status) {
      const st = s.status;
      // the live clock and speed are the status bar's: here they would refresh the tree every second
      top.push(
        new WorldTreeItem(
          "Time",
          `epoch ${st.epoch} · target ${st.rtf_target ? `${st.rtf_target}×` : "max"} realtime · live in the status bar`,
          {
            iconPath: new vscode.ThemeIcon("clock"),
            tooltip: "The simulated time and the speed are shown live in the status bar (bottom left).",
          },
        ),
      );
      top.push(
        new WorldTreeItem(
          "Mode",
          `${st.mode} · physics ${st.physics_dt * 1e3} ms · render ${st.render_dt ? `${(st.render_dt * 1e3).toFixed(1)} ms` : "on demand"}`,
          { iconPath: new vscode.ThemeIcon("settings") },
        ),
      );
    }
    const env = rosEnv(c);
    const runtimeItems: WorldTreeItem[] = [];
    if (s.usesDocker) {
      runtimeItems.push(
        new WorldTreeItem("Image", s.image, {
          iconPath: new vscode.ThemeIcon(s.imagePresent ? "check" : "cloud-download"),
          tooltip: s.imagePresent ? "present" : s.backend === "isaac" ? "not pulled" : "not built",
        }),
        new WorldTreeItem("Container", `${c.containerName} (${s.container})`, { iconPath: new vscode.ThemeIcon("vm") }),
      );
    } else if (s.backend === "remote") {
      runtimeItems.push(
        new WorldTreeItem("Remote host", `${c.remoteHost}:${c.controlPort}`, {
          iconPath: new vscode.ThemeIcon("remote"),
        }),
      );
    } else {
      runtimeItems.push(
        new WorldTreeItem("Python", c.pythonPath || "auto-detect", { iconPath: new vscode.ThemeIcon("terminal") }),
      );
    }
    top.push(
      new WorldTreeItem("Environment", undefined, { iconPath: new vscode.ThemeIcon("server-environment") }, [
        ...runtimeItems,
        new WorldTreeItem("ROS_DOMAIN_ID", env.ROS_DOMAIN_ID),
        new WorldTreeItem("RMW", env.RMW_IMPLEMENTATION),
        ...(env.ROS_DISCOVERY_SERVER ? [new WorldTreeItem("Discovery server", env.ROS_DISCOVERY_SERVER)] : []),
        new WorldTreeItem("Control port", String(c.controlPort)),
      ]),
    );
    return top;
  }
}
