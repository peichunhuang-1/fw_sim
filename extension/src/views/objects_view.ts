// "Objects" sidebar tree: lists all primitives, assets, 3D files, and recursive groups in world.yaml.

import * as vscode from "vscode";
import { type WorldObject } from "../shared/types";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

function shapeIcon(o: WorldObject): vscode.ThemeIcon {
  if (o.group) return new vscode.ThemeIcon("layers");
  if (o.asset) return new vscode.ThemeIcon("package");
  if (o.file) return new vscode.ThemeIcon("file");
  if (o.cylinder) return new vscode.ThemeIcon("circle-outline");
  if (o.sphere) return new vscode.ThemeIcon("globe");
  if (o.plane) return new vscode.ThemeIcon("layout");
  return new vscode.ThemeIcon("symbol-struct");
}

function shapeLabel(o: WorldObject): string {
  if (o.group) return `group (${Object.keys(o.group).length})`;
  if (o.asset) return `asset ${o.asset}`;
  if (o.file) return `file ${o.file}`;
  if (o.cylinder) return `cyl r=${o.cylinder.radius} h=${o.cylinder.height}`;
  if (o.sphere) return `sphere r=${o.sphere.radius}`;
  if (o.plane) return `plane ${o.plane[0]}×${o.plane[1]}`;
  if (o.box) return `box ${o.box.join("×")}`;
  return "object";
}

function formatObjectDesc(o: WorldObject): string {
  const pos = `(${o.position.map((n) => Number(n.toFixed(2))).join(", ")})`;
  const yaw = o.yaw ? ` · ${o.yaw}°` : "";
  const dyn = o.static === false ? " · dynamic" : "";
  return `${shapeLabel(o)} · ${pos}${yaw}${dyn}`;
}

export class ObjectItem extends BaseTreeItem<ObjectItem> {
  constructor(
    readonly name: string,
    readonly obj: WorldObject,
    readonly isTopLevel: boolean,
    children: ObjectItem[] = [],
  ) {
    super(
      name,
      {
        description: formatObjectDesc(obj),
        tooltip: `${name}\n${formatObjectDesc(obj)}${obj.collision ? `\ncollision: ${String(obj.collision)}` : ""}`,
        iconPath: shapeIcon(obj),
        contextValue: isTopLevel ? "fwSim.object.root" : "fwSim.object.child",
        ...(isTopLevel
          ? {
              command: {
                command: "fwSim.focusObjectInEditor",
                title: "Focus in World Editor",
                arguments: [name],
              },
            }
          : {}),
      },
      children,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
  }
}

function buildItem(name: string, obj: WorldObject, isTopLevel: boolean): ObjectItem {
  const children = obj.group
    ? Object.entries(obj.group)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, child]) => buildItem(k, child, false))
    : [];
  return new ObjectItem(name, obj, isTopLevel, children);
}

export class ObjectsView extends ReactiveTreeProvider<ObjectItem> {
  private cache: { file: string; objects: Record<string, WorldObject> } | undefined;
  private lastWorldFile: string | undefined;

  constructor(private readonly ctl: WorldController) {
    super();
    this.lastWorldFile = ctl.state.worldFile;
    ctl.on("change", () => {
      if (ctl.state.worldFile !== this.lastWorldFile) {
        this.lastWorldFile = ctl.state.worldFile;
        this.cache = undefined;
        this.fire();
      }
    });
  }

  reload(): void {
    this.cache = undefined;
    this.fire();
  }

  private objects(): Record<string, WorldObject> {
    const file = this.ctl.state.worldFile;
    if (!file) return {};
    if (this.cache?.file !== file) {
      try {
        this.cache = { file, objects: loadWorld(file).objects };
      } catch {
        return this.cache?.objects ?? {};
      }
    }
    return this.cache.objects;
  }

  getChildren(element?: ObjectItem): ObjectItem[] {
    if (element) return element.children;
    return Object.entries(this.objects())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, obj]) => buildItem(name, obj, true));
  }
}
