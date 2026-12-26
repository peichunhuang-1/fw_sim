// "Objects" sidebar tree: what is placed in world.yaml, each thing below the one that it goes with (its parent:, or the
// robot that a view follows), and a group's parts below the group. Robots and views that go with nothing here are not
// in it: they have sections of their own. A thing dragged onto another one goes with it from then on (frame_drag.ts).

import * as vscode from "vscode";
import {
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
import { BaseTreeItem, ReactiveTreeProvider } from "./base_tree";

const LAYOUT_KINDS = ["road", "along", "room", "grid"] as const;

function shapeIcon(o: WorldObject): string {
  if (o.group) return "layers";
  if (o.asset) return "package";
  if (o.file) return "file";
  if (o.cylinder) return "circle-outline";
  if (o.sphere) return "globe";
  if (o.plane) return "layout";
  return "symbol-struct";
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

/** Where it is in its frame, as world.yaml has it: a height that is worked out is not said. */
function placeText({ position, yaw, autoZ, on }: Partial<WorldObject>): string[] {
  const given = position?.slice(0, autoZ || on ? 2 : 3).map((n) => Number(n.toFixed(2)));
  return [...(given ? [`(${given.join(", ")})`] : []), ...(yaw ? [`${yaw}°`] : [])];
}

/** A thing, or a part of a group. */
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

  constructor(private readonly scene: Scene) {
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
    const object = this.scene.objects[name];
    const [icon, what] = describe(ref, entry);
    const holder = holderOf(entry);
    const frame = holder ? `in the frame of ${holderName(holder)}` : "in the world's frame";
    const parts = kind === "object" && object.group ? this.parts(object.group, name) : [];
    const locked = entry.locked ? "locked" : "unlocked";
    const description = [...(entry.locked ? ["locked"] : []), what].join(" · "); // first: a narrow list cuts the rest off
    return new ObjectItem(
      name,
      {
        description,
        tooltip: `${name}: ${description}\n${frame}${object?.collision ? `\ncollision: ${String(object.collision)}` : ""}`,
        iconPath: new vscode.ThemeIcon(icon),
        contextValue: `fwSim.thing.${kind}.${holder ? "attached" : "free"}.${locked}`,
        command: { command: "fwSim.focusObjectInEditor", title: "Focus in World Editor", arguments: [{ ref }] },
      },
      [...parts, ...this.goingWith(asHolder(ref), parts)],
      ref,
      name,
    );
  }

  private parts(group: Record<string, WorldObject>, path: string): ObjectItem[] {
    return Object.entries(group)
      .sort(byName)
      .map(([name, o]) => {
        const at = `${path}/${name}`;
        const parts = o.group ? this.parts(o.group, at) : [];
        const description = ["part", shapeLabel(o), ...placeText(o)].join(" · ");
        return new ObjectItem(
          name,
          {
            description,
            tooltip: `${at}: ${description}`,
            iconPath: new vscode.ThemeIcon(shapeIcon(o)),
            contextValue: "fwSim.part",
          },
          [...parts, ...this.goingWith({ parent: at }, parts)],
          undefined,
          at,
        );
      });
  }
}

/** A thing's icon, and what it is and where in its frame. */
function describe({ kind }: ThingRef, entry: Placed): [icon: string, text: string] {
  if (kind === "object") {
    const o = entry as WorldObject;
    return [shapeIcon(o), [shapeLabel(o), ...placeText(o), ...(o.static === false ? ["dynamic"] : [])].join(" · ")];
  }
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
  private cache: { file: string; scene: Scene } | undefined;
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

  private scene(): Scene | undefined {
    const file = this.ctl.state.worldFile;
    if (!file) return undefined;
    if (this.cache?.file !== file) {
      try {
        this.cache = { file, scene: loadWorld(file) };
      } catch {
        return this.cache?.scene;
      }
    }
    return this.cache.scene;
  }

  getChildren(element?: ObjectItem): ObjectItem[] {
    if (element) return element.children;
    const scene = this.scene();
    return scene ? new Objects(scene).roots() : [];
  }
}
