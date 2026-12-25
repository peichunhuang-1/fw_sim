// The sidebar's Objects tree (views/objects_view.ts) and what a drag in the sidebar does (views/frame_drag.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type * as vscode from "vscode";
import type { ThingRef } from "../src/shared/webview_protocol";
import { FrameDrag } from "../src/views/frame_drag";
import { type ObjectItem, ObjectsView } from "../src/views/objects_view";
import { SectionItem } from "../src/views/sidebar_view";
import type { WorldController } from "../src/world_controller";
import { DataTransfer, type ThemeIcon, TreeItem, TreeItemCollapsibleState } from "./vscode_stub";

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
`;

function objects(yaml: string): ObjectItem[] {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fw-side-")), "world.yaml");
  fs.writeFileSync(file, yaml);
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

test("the Objects tree: each thing is in the one whose frame it is in, wherever world.yaml has it", () => {
  const lines = (items: ObjectItem[], depth = 0): string[] =>
    items.flatMap((i) => [
      `${"  ".repeat(depth)}${String(i.label)} (${(i.iconPath as unknown as ThemeIcon).id}): ${String(i.description)}`,
      ...lines(i.children, depth + 1),
    ]);
  const items = objects(WORLD);
  assert.deepEqual(lines(items), [
    "desk (symbol-struct): box 1.5×0.8×0.7 · (0, 0, 0.35) · 90°",
    "  screen (symbol-struct): box 0.6×0.1×0.4 · (0, 0.2)",
    "  r2 (robot): robot rover · (0, 0, 0.35)",
    "  desk_cam (device-camera-video): view fixed at (0, -1.2, 1.4)",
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
  const ids = all(objects(WORLD)).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a drag onto a thing or a part puts it in that frame, one onto the header of Objects in none", async () => {
  const items = all(objects(WORLD));
  const of = (name: string) => items.find((i) => i.label === name)!;
  const did: [string[], string | undefined][] = [];
  const drag = new FrameDrag("fwSim.sidebar", async (things, parent) => {
    did.push([things.map(({ kind, name }) => `${kind} ${name}`), parent]);
  });
  const section = (key: string) => new SectionItem({ key, label: key, icon: "x" } as SectionItem["spec"]);
  const move = async (item: unknown, target: unknown) => {
    const data = new DataTransfer() as unknown as vscode.DataTransfer;
    drag.handleDrag([item as ObjectItem], data);
    await drag.handleDrop(target as ObjectItem, data);
    return did.splice(0);
  };
  assert.deepEqual(await move(of("sign"), of("desk")), [[["object sign"], "desk"]]);
  assert.deepEqual(await move(of("posts"), of("leaf")), [[["layout posts"], "door/leaf"]]);
  const elsewhere = { label: "r1", ref: { kind: "robot", name: "r1" } satisfies ThingRef }; // in the Robots section
  assert.deepEqual(await move(elsewhere, of("posts")), [[["robot r1"], "posts"]]);
  assert.deepEqual(await move(of("screen"), section("objects")), [[["object screen"], undefined]]);
  // onto a robot, which nothing can be in the frame of: world.yaml's check says so
  assert.deepEqual(await move(of("lamp"), of("r2")), [[["object lamp"], "r2"]]);
  // a part is no thing of its own; and these are no frames
  assert.deepEqual(await move(of("leaf"), of("desk")), []);
  for (const target of [section("robots"), new TreeItem("folder"), undefined]) {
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
  const [detach, lock] = ["detachObject 1_frame", "lockObject 1_frame"];
  assert.deepEqual(of("desk"), [see, remove, lock]);
  assert.deepEqual(of("screen"), [see, remove, detach, lock]);
  assert.deepEqual(of("floor"), [see, "unlockObject inline", remove, "unlockObject 1_frame"]);
  assert.deepEqual(of("posts"), [see, remove, lock]);
  assert.deepEqual(of("r2"), [see, detach, lock]);
  assert.deepEqual(of("desk_cam"), [detach, lock]);
  assert.deepEqual(of("leaf"), []);
});
