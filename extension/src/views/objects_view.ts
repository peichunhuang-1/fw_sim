// "Objects" sidebar tree: what is placed in world.yaml, each thing below the one that it goes with (its parent:, or the
// robot that a view follows), and below a group, or an asset that is made of parts, its parts. Robots and views that go
// with nothing here are not in it: they have sections of their own. A thing dragged onto another one goes with it from
// then on (frame_drag.ts).

import * as vscode from "vscode";
import { assetInfos, collectAssetRefs } from "../assets/store";
import { readConfig } from "../config";
import {
  type AssetInfo,
  type LayoutEntry,
  type Placed,
  type World,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { type Holder, holderName, holderOf, pointsOf } from "../shared/views";
import { asHolder, isSolid, type ThingKind, type ThingRef } from "../shared/webview_protocol";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { assetAt, writtenOut } from "../world/made_of";
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

const LAYOUT_KINDS = ["road", "along", "room", "grid"] as const;

/** What an object is, as an icon and in words. `asset`: the one that it is, be that a model or made of parts. */
function shapeOf(o: WorldObject, asset = o.asset): [icon: string, text: string] {
  if (asset) return ["package", `asset ${asset}`];
  if (o.group) return ["layers", `group (${Object.keys(o.group).length})`];
  if (o.file) return ["file", `file ${o.file}`];
  if (o.cylinder) return ["circle-outline", `cyl r=${o.cylinder.radius} h=${o.cylinder.height}`];
  if (o.sphere) return ["globe", `sphere r=${o.sphere.radius}`];
  if (o.plane) return ["layout", `plane ${o.plane[0]}×${o.plane[1]}`];
  return ["symbol-struct", o.box ? `box ${o.box.join("×")}` : "object"];
}

/** Where it is in its frame, as world.yaml has it: a height that is worked out is not said. */
function placeText({ position, yaw, autoZ, on }: Partial<WorldObject>): string[] {
  const given = position?.slice(0, autoZ || on ? 2 : 3).map((n) => Number(n.toFixed(2)));
  return [...(given ? [`(${given.join(", ")})`] : []), ...(yaw ? [`${yaw}°`] : [])];
}

/** A thing, or a part of one. */
export class ObjectItem extends BaseTreeItem<ObjectItem> {
  /** The things below it, however deep. */
  private readonly things: string[];

  /** `ref`: of a thing. `path`: what it is called, from the thing that it is a part of ("desk", "door/leaf"). */
  constructor(
    label: string,
    opts: Partial<vscode.TreeItem>,
    children: ObjectItem[],
    readonly ref: ThingRef | undefined,
    readonly path: string,
  ) {
    const things = children.flatMap((c) => [...(c.ref ? [c.path] : []), ...c.things]);
    const { Expanded, Collapsed } = vscode.TreeItemCollapsibleState;
    super(label, opts, children, things.length ? Expanded : Collapsed);
    this.things = things;
    // VS Code leaves a line of the same id as open or shut as it was: what is new below it would not be seen
    this.id = ["fwSim", ref?.kind ?? "part", path, ...things].join(" ");
  }

  /** What a thing that goes with it says it goes with; undefined: nothing can. */
  get holder(): Holder | undefined {
    return this.ref ? asHolder(this.ref) : { parent: this.path };
  }
}

/** What a click on its line does: it is selected in the World Editor; `part`: what of an object, by its path. */
const showing = (ref: ThingRef, part?: string): vscode.Command => ({
  command: "fwSim.focusObjectInEditor",
  title: "Focus in World Editor",
  arguments: [{ ref, part }],
});

type Scene = Pick<World, "objects" | "layout" | "robots" | "views">;
interface Thing {
  ref: ThingRef;
  entry: Placed;
}

const byName = ([a]: [string, unknown], [b]: [string, unknown]): number => a.localeCompare(b);
/** Whether that is it, or something in it. */
const isWithin = (it: Holder | undefined, of: Holder | undefined): boolean =>
  !!it && !!of && `${holderName(it)}/`.startsWith(`${holderName(of)}/`);

/** The tree of a world's objects, by what each thing goes with. */
class Objects {
  private readonly things: Thing[];

  constructor(
    private readonly scene: Scene,
    private readonly assets: Map<string, AssetInfo>,
  ) {
    const of = (kind: ThingKind, all: Record<string, Placed> = {}): Thing[] =>
      Object.entries(all)
        .sort(byName)
        .map(([name, entry]) => ({ ref: { kind, name }, entry }));
    const { objects, layout, robots, views } = scene;
    this.things = [...of("object", objects), ...of("layout", layout), ...of("robot", robots), ...of("view", views)];
  }

  roots(): ObjectItem[] {
    return this.things.filter(({ ref, entry }) => !entry.parent && isSolid(ref)).map((thing) => this.item(thing));
  }

  /** What goes with that, or with something in it that has no item of its own. */
  private goingWith(holder: Holder | undefined, parts: ObjectItem[]): ObjectItem[] {
    return this.things
      .filter(({ entry }) => {
        const own = holderOf(entry);
        return isWithin(own, holder) && !parts.some((part) => isWithin(own, part.holder));
      })
      .map((thing) => this.item(thing));
  }

  private item({ ref, entry }: Thing): ObjectItem {
    const { name, kind } = ref;
    const object = kind === "object" ? writtenOut(entry as WorldObject, this.assets) : undefined;
    const [icon, what] = object ? this.describe(object, name) : describe(ref, entry);
    const holder = holderOf(entry);
    const frame = holder ? `in the frame of ${holderName(holder)}` : "in the world's frame";
    const parts = object?.group ? this.parts(object.group, name) : [];
    const locked = entry.locked ? "locked" : "unlocked";
    const description = [...(entry.locked ? ["locked"] : []), what].join(" · "); // first: a narrow list cuts the rest off
    return new ObjectItem(
      name,
      {
        description,
        tooltip: `${name}: ${description}\n${frame}${object?.collision ? `\ncollision: ${String(object.collision)}` : ""}`,
        iconPath: new vscode.ThemeIcon(icon),
        contextValue: `fwSim.thing.${kind}.${holder ? "attached" : "free"}.${locked}`,
        command: showing(ref),
      },
      [...parts, ...this.goingWith(asHolder(ref), parts)],
      ref,
      name,
    );
  }

  /** An object, or the part of one that is at a path, as an icon and in words, with where it is in its frame. */
  private describe(o: WorldObject, path: string): [icon: string, text: string] {
    const [icon, what] = shapeOf(o, assetAt(this.scene.objects[path.split("/")[0]], path, this.assets));
    return [icon, [what, ...placeText(o), ...(o.static === false ? ["dynamic"] : [])].join(" · ")];
  }

  private parts(group: Record<string, WorldObject>, path: string): ObjectItem[] {
    return Object.entries(group)
      .sort(byName)
      .map(([name, o]) => {
        const at = `${path}/${name}`;
        const parts = o.group ? this.parts(o.group, at) : [];
        const [icon, what] = this.describe(o, at);
        const description = `part · ${what}`;
        return new ObjectItem(
          name,
          {
            description,
            tooltip: `${at}: ${description}`,
            iconPath: new vscode.ThemeIcon(icon),
            contextValue: "fwSim.part",
            command: showing({ kind: "object", name: at.split("/")[0] }, at),
          },
          [...parts, ...this.goingWith({ parent: at }, parts)],
          undefined,
          at,
        );
      });
  }
}

/** The same of a thing that is no object. */
function describe({ kind }: ThingRef, entry: Placed): [icon: string, text: string] {
  if (kind === "layout") {
    const e = entry as LayoutEntry;
    return ["list-tree", [LAYOUT_KINDS.find((k) => k in e) ?? "layout", ...placeText(e)].join(" · ")];
  }
  if (kind === "robot") {
    const r = entry as WorldRobot;
    return ["robot", [`robot ${r.robot}`, ...placeText(r)].join(" · ")];
  }
  const [position] = pointsOf(entry as WorldView);
  return ["device-camera-video", ["view", ...placeText({ position })].join(" · ")];
}

export class ObjectsView extends ReactiveTreeProvider<ObjectItem> {
  private cache: { file: string; objects: Objects } | undefined;
  private lastWorldFile: string | undefined;

  constructor(private readonly ctl: WorldController) {
    super();
    this.lastWorldFile = ctl.state.worldFile;
    this.listen(ctl, "change", () => {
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

  private objects(): Objects | undefined {
    const file = this.ctl.state.worldFile;
    if (!file) return undefined;
    if (this.cache?.file !== file) {
      try {
        const world = loadWorld(file);
        const known = collectAssetRefs(world.objects).length > 0;
        const assets = known ? assetInfos(world.folder, readConfig().assetsRoot) : new Map<string, AssetInfo>();
        this.cache = { file, objects: new Objects(world, assets) };
      } catch {
        return this.cache?.objects;
      }
    }
    return this.cache.objects;
  }

  getChildren(element?: ObjectItem): ObjectItem[] {
    return element ? element.children : (this.objects()?.roots() ?? []);
  }
}
