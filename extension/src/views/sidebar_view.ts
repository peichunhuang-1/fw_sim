// The one tree of the fw sim view container: World, Objects, Asset Libraries, Robots, Views and
// fw launches as its top-level sections. One tree, so the sidebar has one scrollbar and a section
// opens in place, where separate views would split the height and each scroll on their own.
// Each section's content still comes from its own provider (world_view.ts, objects_view.ts, …).

import * as vscode from "vscode";
import { WorldController } from "../world_controller";

/** One section's own provider: the six of them are synchronous ReactiveTreeProviders. */
interface Provider {
  readonly onDidChangeTreeData: vscode.Event<void>;
  getChildren(e?: vscode.TreeItem): vscode.TreeItem[];
}

export type SectionKey = "world" | "objects" | "assets" | "instances" | "views" | "launches";

/** What a section shows when its provider has nothing: a line of text, or an action. */
interface Hint {
  label: string;
  command?: string;
  icon?: string;
}

interface SectionSpec {
  key: SectionKey;
  label: string;
  icon: string;
  expanded: boolean;
  provider: Provider;
  /** The section header's description, from what its provider shows now. */
  describe(children: vscode.TreeItem[]): string;
  hints(): Hint[];
}

export class SectionItem extends vscode.TreeItem {
  constructor(readonly spec: SectionSpec) {
    super(
      spec.label,
      spec.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `fwSim.section.${spec.key}`;
    this.iconPath = new vscode.ThemeIcon(spec.icon);
    this.contextValue = `fwSim.section.${spec.key}`;
  }
}

class HintItem extends vscode.TreeItem {
  constructor(h: Hint) {
    super(h.label, vscode.TreeItemCollapsibleState.None);
    this.tooltip = h.label;
    this.contextValue = "fwSim.hint";
    if (h.command) {
      this.command = { command: h.command, title: h.label };
      this.iconPath = new vscode.ThemeIcon(h.icon ?? "arrow-right");
    } else {
      this.iconPath = new vscode.ThemeIcon(h.icon ?? "info");
    }
  }
}

const count = (n: number, one: string, many = `${one}s`) => (n ? `${n} ${n === 1 ? one : many}` : "");

export class SidebarView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly changed = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly sections: SectionItem[];
  /** Which section an item a provider returned belongs to, to ask that provider for its children. */
  private readonly owner = new WeakMap<vscode.TreeItem, SectionItem>();
  /** Each section's signature() when it was last refreshed. */
  private readonly shown = new Map<SectionItem, string>();

  constructor(ctl: WorldController, p: Record<SectionKey, Provider>) {
    const found = () => !!ctl.state.worldFile;
    const specs: SectionSpec[] = [
      {
        key: "world",
        label: "World",
        icon: "globe",
        expanded: true,
        provider: p.world,
        describe: (c) => String(c[0]?.description ?? ""),
        hints: () => {
          const s = ctl.state;
          const out: Hint[] = [];
          if (!s.worldFile) {
            out.push(
              { label: "No world in this window yet: a folder with world.yaml at its root" },
              { label: "Create a default world here", command: "fwSim.createWorld", icon: "new-file" },
              { label: "Open a folder…", command: "workbench.action.files.openFolder", icon: "folder-opened" },
            );
          }
          if (s.phase === "no-image") {
            out.push({
              label: "Install / Pull the simulator environment",
              command: "fwSim.pullImage",
              icon: "cloud-download",
            });
          }
          out.push(
            { label: "Select backend…", command: "fwSim.selectBackend", icon: "layers" },
            { label: "Settings", command: "fwSim.openSettings", icon: "gear" },
          );
          return out;
        },
      },
      {
        key: "objects",
        label: "Objects",
        icon: "symbol-struct",
        expanded: false,
        provider: p.objects,
        describe: (c) => count(c.length, "object"),
        hints: () =>
          found()
            ? [
                { label: "No objects in world.yaml yet" },
                { label: "Open World Editor", command: "fwSim.openWorldEditor", icon: "edit" },
                { label: "Place an object…", command: "fwSim.placeObject", icon: "add" },
              ]
            : [{ label: "No world yet" }],
      },
      {
        key: "assets",
        label: "Asset Libraries",
        icon: "library",
        expanded: false,
        provider: p.assets,
        describe: (c) =>
          c
            .map((i) => String(i.label ?? ""))
            .filter((l) => l.startsWith("Missing"))
            .join(""),
        hints: () => [
          {
            label:
              "No asset library installed yet (Project: <world>/libraries, Global: ~/.local/share/fw_sim/libraries)",
          },
          { label: "Install Asset Library…", command: "fwSim.installLibrary", icon: "library" },
          { label: "Import 3D Asset File…", command: "fwSim.importAssetFile", icon: "new-file" },
        ],
      },
      {
        key: "instances",
        label: "Robots",
        icon: "robot",
        expanded: true,
        provider: p.instances,
        describe: (c) => count(c.length, "robot"),
        hints: () => [
          { label: "No robot imported yet: a robot is a folder with robot.yaml at its root" },
          { label: "Import a robot…", command: "fwSim.addRobot", icon: "add" },
        ],
      },
      {
        key: "views",
        label: "Views",
        icon: "device-camera-video",
        expanded: true,
        provider: p.views,
        describe: (c) => count(c.length, "view"),
        hints: () =>
          found()
            ? [
                { label: "No view yet: a spectator camera of world.yaml's, or a robot's camera" },
                { label: "Add a view…", command: "fwSim.addView", icon: "add" },
              ]
            : [{ label: "No world yet" }],
      },
      {
        key: "launches",
        label: "fw launches",
        icon: "rocket",
        expanded: true,
        provider: p.launches,
        describe: () => {
          const { launches, refused } = ctl.state.participants;
          return [count(launches.length, "launch", "launches"), refused.length ? `${refused.length} refused` : ""]
            .filter(Boolean)
            .join(" · ");
        },
        hints: () => [{ label: "No fw launch has connected: launch a graph with --target sim" }],
      },
    ];
    this.sections = specs.map((s) => new SectionItem(s));
    // The world's tick comes every second, paused too, and every provider fires on it. A refresh shows the view's
    // progress line, so a section is refreshed only when what it shows changed.
    for (const section of this.sections) {
      section.spec.provider.onDidChangeTreeData(() => {
        const sig = this.signature(section);
        if (sig === this.shown.get(section)) return;
        this.shown.set(section, sig);
        this.changed.fire(section);
      });
    }
  }

  /** What a section shows, its header's description and every item under it, as one string. */
  private signature(section: SectionItem): string {
    const parts: string[] = [];
    const walk = (items: vscode.TreeItem[], depth: number) => {
      for (const i of items) {
        const icon = i.iconPath instanceof vscode.ThemeIcon ? i.iconPath.id : "";
        const tip = typeof i.tooltip === "string" ? i.tooltip : "";
        parts.push(
          JSON.stringify([depth, i.label, i.description, icon, i.contextValue, tip, i.collapsibleState, i.command]),
        );
        if (!(i instanceof HintItem) && i.collapsibleState) walk(section.spec.provider.getChildren(i), depth + 1);
      }
    };
    const kids = this.safeChildren(section);
    parts.push(section.spec.describe(kids));
    walk(kids.length ? kids : section.spec.hints().map((h) => new HintItem(h)), 0);
    return parts.join("\n");
  }

  section(key: SectionKey): SectionItem {
    return this.sections.find((s) => s.spec.key === key)!;
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    if (element instanceof SectionItem) {
      element.description = element.spec.describe(this.safeChildren(element)) || undefined;
    }
    return element;
  }

  getChildren(element?: vscode.TreeItem): vscode.TreeItem[] {
    if (!element) return this.sections;
    if (element instanceof HintItem) return [];
    const section = element instanceof SectionItem ? element : this.owner.get(element);
    if (!section) return [];
    const kids =
      element instanceof SectionItem ? this.safeChildren(section) : section.spec.provider.getChildren(element);
    if (element instanceof SectionItem && !kids.length) return section.spec.hints().map((h) => new HintItem(h));
    for (const k of kids) this.owner.set(k, section);
    return kids;
  }

  private safeChildren(section: SectionItem): vscode.TreeItem[] {
    try {
      return section.spec.provider.getChildren();
    } catch (e) {
      return [new HintItem({ label: `could not list: ${(e as Error).message}`, icon: "error" })];
    }
  }
}
