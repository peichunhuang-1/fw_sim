// The sidebar's Objects tree (views/objects_view.ts) and what a drag in the sidebar does (views/frame_drag.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type * as vscode from "vscode";
import type { Holder } from "../src/shared/views";
import type { ThingRef } from "../src/shared/webview_protocol";
import { FrameDrag } from "../src/views/frame_drag";
import { type AssetTreeItem, AssetsView } from "../src/views/assets_view";
import { type ObjectItem, ObjectsView } from "../src/views/objects_view";
import { SectionItem } from "../src/views/sidebar_view";
import type { WorldController } from "../src/world_controller";
import { DataTransfer, type ThemeIcon, TreeItem, TreeItemCollapsibleState } from "./vscode_stub";

const FIXTURES = path.resolve(__dirname, "../../../tests/fixtures/assets/libraries");

const WORLD = `fw_world: 1
objects:
  screen: { box: [0.6, 0.1, 0.4], position: [0, 0.2], parent: desk }
  desk: { box: [1.5, 0.8, 0.7], position: [0, 0, 0.35], yaw: 90 }
  handle: { sphere: { radius: 0.05 }, position: [0.4, 0, 1], parent: door/leaf, static: false }
  sign: { box: [0.4, 0.01, 0.2], position: [0, 0, 2.2], parent: door }
  door:
    position: [2, 0, 0]
    group:
      leaf: { box: [1, 0.05, 2], position: [0, 0, 1] }
      frame: { box: [1.2, 0.1, 0.1], position: [0, 0, 2.05] }
  floor: { box: [9, 9, 0.1], position: [0, 0, -0.05], locked: true }
  lamp: { box: [0.1, 0.1, 0.5], position: [0, 0], parent: posts/n1 }
layout:
  posts: { along: { object: { box: [0.1, 0.1, 1], position: [0, 0, 0.5] }, path: [[0, 0], [4, 0]], every: 2 }, position: [0, 3, 0] }
robots:
  r1: { robot: rover, position: [0, 0, 0], yaw: 0 }
  r2: { robot: rover, position: [0, 0, 0.35], yaw: 0, parent: desk }
views:
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0] }
  desk_cam: { position: [0, -1.2, 1.4], look_at: [0, 0, 0.7], parent: desk }
  chase: { follow: r2, offset: [-3, 0, 1.5], locked: true }
  ahead: { follow: r1, offset: [1, 0, 0.5], look_at: [2, 0, 0.5] } # r1 goes with nothing here: neither is in the list
`;

/** Of a world with the asset libraries of tests/fixtures beside it. */
function objects(yaml: string): ObjectItem[] {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fw-side-")), "world.yaml");
  fs.writeFileSync(file, yaml);
  fs.symlinkSync(FIXTURES, path.join(path.dirname(file), "libraries"));
  try {
    return new ObjectsView({
      state: { worldFile: file },
      on: () => undefined,
    } as unknown as WorldController).getChildren();
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true });
  }
}
const all = (items: ObjectItem[]): ObjectItem[] => items.flatMap((i) => [i, ...all(i.children)]);
const lines = (items: ObjectItem[], depth = 0): string[] =>
  items.flatMap((i) => [
    `${"  ".repeat(depth)}${String(i.label)} (${(i.iconPath as unknown as ThemeIcon).id}): ${String(i.description)}`,
    ...lines(i.children, depth + 1),
  ]);

test("the Objects tree: each thing is below the one that it goes with, wherever world.yaml has it", () => {
  const items = objects(WORLD);
  assert.deepEqual(lines(items), [
    "desk (symbol-struct): box 1.5×0.8×0.7 · (0, 0, 0.35) · 90°",
    "  screen (symbol-struct): box 0.6×0.1×0.4 · (0, 0.2)",
    "  r2 (robot): robot rover · (0, 0, 0.35)",
    "    chase (device-camera-video): locked · view · (-3, 0, 1.5)",
    "  desk_cam (device-camera-video): view · (0, -1.2, 1.4)",
    "door (layers): group (2) · (2, 0, 0)",
    "  frame (symbol-struct): part · box 1.2×0.1×0.1 · (0, 0, 2.05)",
    "  leaf (symbol-struct): part · box 1×0.05×2 · (0, 0, 1)",
    "    handle (globe): sphere r=0.05 · (0.4, 0, 1) · dynamic",
    "  sign (symbol-struct): box 0.4×0.01×0.2 · (0, 0, 2.2)",
    "floor (symbol-struct): locked · box 9×9×0.1 · (0, 0, -0.05)",
    "posts (list-tree): along · (0, 3, 0)",
    "  lamp (symbol-struct): box 0.1×0.1×0.5 · (0, 0)", // in a post that has no line of its own
  ]);
});

test("what an asset is made of is below it as the parts of a group are, each by the asset that it is itself", () => {
  const items = objects(`fw_world: 1
objects:
  cab: { asset: madelib/cabinet, position: [1, 2], yaw: 90, parts: { frame: null, door: { position: [0, -0.3] } } }
  mug: { cylinder: [0.04, 0.1], position: [0, 0], parent: cab/door }
  kitchen: { asset: madelib/kitchen, position: [4, 4], parts: { desk: { static: false } } }
  wall: { asset: madelib/wall, position: [0, 9] }
  gone: { asset: madelib/nothing, position: [0, 0] }
`);
  assert.deepEqual(lines(items), [
    "cab (package): asset madelib/cabinet · (1, 2) · 90°",
    "  door (package): part · asset madelib/cabinet/parts/door · (0, -0.3)",
    "    mug (circle-outline): cyl r=0.04 h=0.1 · (0, 0)",
    "gone (package): asset madelib/nothing · (0, 0)",
    "kitchen (package): asset madelib/kitchen · (4, 4)",
    "  desk (package): part · asset fixlib/desk · (0, -2) · dynamic",
    "  left (package): part · asset madelib/cabinet · (-0.31, 0)",
    "    door (package): part · asset madelib/cabinet/parts/door · (0, -0.21, 0)",
    "    frame (package): part · asset madelib/cabinet/parts/frame · (0, 0.01, 0)",
    "  right (package): part · asset madelib/cabinet · (0.31, 0)",
    "    door (package): part · asset madelib/cabinet/parts/door · (0, -0.21, 0)",
    "    frame (package): part · asset madelib/cabinet/parts/frame · (0, 0.01, 0)",
    "wall (package): asset madelib/wall · (0, 9)",
  ]);
});

test("the Asset Libraries list says of an asset which file it is, or what it is made of", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-side-"));
  const file = path.join(folder, "world.yaml");
  fs.writeFileSync(file, "fw_world: 1\n");
  fs.cpSync(FIXTURES, path.join(folder, "libraries"), { recursive: true });
  const wall = path.join(folder, "libraries", "madelib", "assets", "wall", "asset.yaml");
  fs.writeFileSync(wall, "fw_asset: 2\ncategory: building\nobject: { box: 3 }\n");
  const view = new AssetsView({ state: { worldFile: file }, on: () => undefined } as unknown as WorldController);
  const every = (items: AssetTreeItem[]): AssetTreeItem[] => items.flatMap((i) => [i, ...every(i.children)]);
  const assets = every(view.getChildren()).filter((i) => i.contextValue === "fwSim.asset");
  const says = Object.fromEntries(assets.map((i) => [i.asset?.ref ?? "", [i.description, i.tooltip].join("\n")]));
  assert.match(says["fixlib/desk"], /^furniture · .+\..+\n[^]*model: .*fixlib/);
  assert.match(says["madelib/cabinet"], /^furniture · 2 parts\n[^]*2 parts: .*cabinet\/asset\.yaml/);
  assert.match(says["madelib/wall"], /^building · cannot be used\n[^]*cannot be used: object\.box must be/);
  assert.equal(says["madelib/cabinet/parts/door"], undefined);
  fs.rmSync(folder, { recursive: true });
});

test("what has something in its frame is open, what has only parts is not", () => {
  const { Collapsed, Expanded, None } = TreeItemCollapsibleState;
  const door = "door: { group: { leaf: { box: [1, 1, 1] } } }";
  const lines = (...more: string[]) => all(objects(["fw_world: 1\nobjects:", door, ...more].join("\n  ")));
  const state = (items: ObjectItem[]) => items.map((i) => i.collapsibleState as number);
  const [open, closed, single] = [Expanded, Collapsed, None] as number[];
  const [alone, onLeaf, onDoor] = [[], ["door/leaf"], ["door"]].map((parents) =>
    lines(...parents.map((parent) => `knob: { box: [1, 1, 1], parent: ${parent} }`)),
  );
  assert.deepEqual(state(alone), [closed, single]);
  assert.deepEqual(state(onLeaf), [open, open, single]);
  assert.deepEqual(state(onDoor), [open, single, single]);
  // VS Code leaves a line that it knows, by its id, as it is: these are to open for what is new in them, and only then
  const idOfDoor = (items: ObjectItem[]) => items.find((i) => i.path === "door")?.id;
  assert.notEqual(idOfDoor(alone), idOfDoor(onLeaf));
  assert.equal(idOfDoor(alone), idOfDoor(lines("box: { box: [1, 1, 1] }")));
  // a thing and a robot of one name are two: what goes with one is not below the other
  const twins = `fw_world: 1
objects: { r1: { box: [1, 1, 1] } }
robots: { r1: { robot: rover, parent: r1 } }
views: { on_box: { position: [0, 0, 2], look_at: [1, 0, 2], parent: r1 }, on_robot: { follow: r1 } }
`;
  const below = (item: ObjectItem): unknown => [item.ref?.kind, item.label, item.children.map(below)];
  assert.deepEqual(objects(twins).map(below), [
    [
      "object",
      "r1",
      [
        ["robot", "r1", [["view", "on_robot", []]]],
        ["view", "on_box", []],
      ],
    ],
  ]);
  const ids = all(objects(WORLD)).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a drag onto a thing or a part puts it in that frame, one onto the header of Objects in none", async () => {
  const items = all(objects(WORLD));
  const of = (name: string) => items.find((i) => i.label === name)!;
  const did: [string[], Holder | undefined][] = [];
  const drag = new FrameDrag("fwSim.sidebar", async (things, to) => {
    did.push([things.map(({ kind, name }) => `${kind} ${name}`), to]);
  });
  const section = (key: string) => new SectionItem({ key, label: key, icon: "x" } as SectionItem["spec"]);
  const move = async (item: unknown, target: unknown) => {
    const data = new DataTransfer() as unknown as vscode.DataTransfer;
    drag.handleDrag([item as ObjectItem], data);
    await drag.handleDrop(target as ObjectItem, data);
    return did.splice(0);
  };
  assert.deepEqual(await move(of("sign"), of("desk")), [[["object sign"], { parent: "desk" }]]);
  assert.deepEqual(await move(of("posts"), of("leaf")), [[["layout posts"], { parent: "door/leaf" }]]);
  const elsewhere = { label: "r1", ref: { kind: "robot", name: "r1" } satisfies ThingRef }; // in the Robots section
  assert.deepEqual(await move(elsewhere, of("posts")), [[["robot r1"], { parent: "posts" }]]);
  assert.deepEqual(await move(of("screen"), section("objects")), [[["object screen"], undefined]]);
  // onto a robot: a view follows it then; of anything else the editor says that it cannot
  const view = { label: "top", ref: { kind: "view", name: "top" } satisfies ThingRef }; // in the Views section
  for (const robot of [elsewhere, of("r2")]) {
    assert.deepEqual(await move(view, robot), [[["view top"], { follow: robot.label }]]);
  }
  assert.deepEqual(await move(of("chase"), of("leaf")), [[["view chase"], { parent: "door/leaf" }]]);
  // a part is no thing of its own; and these are no frames
  assert.deepEqual(await move(of("leaf"), of("desk")), []);
  for (const target of [view, of("desk_cam"), section("robots"), new TreeItem("folder"), undefined]) {
    assert.deepEqual(await move(of("sign"), target), []);
  }
  assert.deepEqual(drag.dropMimeTypes, ["application/vnd.code.tree.fwsim.sidebar"]);
});

test("each line has the buttons and the menu for what it is and how it is", () => {
  const { menus } = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")).contributes;
  const offered = (item: vscode.TreeItem): string[] =>
    menus["view/item/context"]
      .filter(({ when }: { when: string }) => {
        const [, pattern, value] = /viewItem (?:=~ \/(.*)\/|== (\S+))/.exec(when) ?? [];
        return pattern ? new RegExp(pattern).test(item.contextValue ?? "") : item.contextValue === value;
      })
      .map(({ command, group }: Record<string, string>) => `${command.slice("fwSim.".length)} ${group.split("@")[0]}`);
  const items = all(objects(WORLD));
  const of = (name: string) => offered(items.find((i) => i.label === name)!);
  const [see, remove] = ["focusObjectInEditor inline", "removeObject inline"];
  const [detach, lock, save] = ["detachObject 1_frame", "lockObject 1_frame", "saveAsAsset 2_asset"];
  assert.deepEqual(of("desk"), [see, remove, lock, save]);
  assert.deepEqual(of("screen"), [see, remove, detach, lock, save]);
  assert.deepEqual(of("floor"), [see, "unlockObject inline", remove, "unlockObject 1_frame", save]);
  assert.deepEqual(of("posts"), [see, remove, lock, save]);
  assert.deepEqual(of("r2"), [see, detach, lock]);
  assert.deepEqual(of("desk_cam"), [see, detach, lock]);
  assert.deepEqual(of("chase"), [see, "unlockObject inline", detach, "unlockObject 1_frame"]);
  assert.deepEqual(of("leaf"), []);
  // a click shows it in the World Editor, a part too
  const shown = (name: string) => items.find((i) => i.label === name)?.command?.arguments;
  assert.deepEqual(shown("desk"), [{ ref: { kind: "object", name: "desk" }, part: undefined }]);
  assert.deepEqual(shown("leaf"), [{ ref: { kind: "object", name: "door" }, part: "door/leaf" }]);
});
