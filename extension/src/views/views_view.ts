// "Views" tree: what a viewer panel can show. world.yaml's views (fixed, or following a robot) and the robots'
// cameras and depths the world built; a click opens the view's panel (viewer.ts).

import * as vscode from "vscode";
import { type WorldView } from "../shared/types";
import { type ThingRef } from "../shared/webview_protocol";
import { type Viewers } from "../viewer";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { describeView } from "../world/schema";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

export class ViewItem extends BaseTreeItem<ViewItem> {
  constructor(
    label: string,
    readonly view: string,
    opts: Partial<vscode.TreeItem> = {},
    /** What it is in world.yaml. */
    readonly ref?: ThingRef,
  ) {
    super(label, opts);
    this.command = { command: "fwSim.openView", title: "Open the view", arguments: [view] };
  }
}

export class ViewsView extends ReactiveTreeProvider<ViewItem> {
  private cache: { file: string; views: Record<string, WorldView> } | undefined;

  constructor(
    private readonly ctl: WorldController,
    private readonly viewers: Viewers,
  ) {
    super();
    this.listen(ctl, "change", () => this.fire());
    this.listen(viewers, "change", () => this.fire());
  }

  /** Called when world.yaml changed. */
  reload(): void {
    this.cache = undefined;
    this.fire();
  }

  private views(): Record<string, WorldView> {
    const file = this.ctl.state.worldFile;
    if (!file) return {};
    if (this.cache?.file !== file) {
      try {
        this.cache = { file, views: loadWorld(file).views };
      } catch {
        return this.cache?.views ?? {};
      }
    }
    return this.cache.views;
  }

  getChildren(): ViewItem[] {
    const open = (n: string) =>
      this.viewers.panels.get(n)?.streaming ? " · showing" : this.viewers.panels.has(n) ? " · panel open" : "";
    const out: ViewItem[] = [];
    for (const [name, v] of Object.entries(this.views())) {
      out.push(
        new ViewItem(
          name,
          name,
          {
            description: describeView(v) + open(name),
            tooltip: `world.yaml's view ${name}: ${describeView(v)}, fov ${v.fov}°\nRendered only while its panel shows it.`,
            iconPath: new vscode.ThemeIcon("device-camera-video"),
            contextValue: "fwSim.view.world",
          },
          { kind: "view", name },
        ),
      );
    }
    for (const inst of this.ctl.state.instances) {
      for (const [cam, c] of Object.entries(inst.cameras ?? {})) {
        const name = `${inst.ns}/${cam}`;
        out.push(
          new ViewItem(name, name, {
            description: `${c.kind} ${c.width}×${c.height}${c.rate ? ` · ${c.rate} Hz` : ""}${open(name)}`,
            tooltip: `${inst.ns}'s ${c.kind} ${cam}: the frames it publishes, no render of its own${c.kind === "depth" ? " (in false colour, near blue, far red)" : ""}`,
            iconPath: new vscode.ThemeIcon("device-camera"),
            contextValue: "fwSim.view.camera",
          }),
        );
      }
    }
    return out;
  }
}
