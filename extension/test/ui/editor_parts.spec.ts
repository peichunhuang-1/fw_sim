// Assets that are made of parts, in the World Editor: their parts are there as those of a group are, and what is changed
// of one is written in this world, beside the asset, as what is different from it.

import * as path from "node:path";
import type { Page } from "@playwright/test";
import { registerSaveAssetCommand } from "../../src/commands/save_asset_command";
import type { WorldEditor } from "../../src/editor/world_editor";
import type { ThingRef } from "../../src/shared/webview_protocol";
import { type CommandHandler, ui } from "../../src/ui/dialogs";
import { commands } from "../vscode_stub";
import { caughtUp, expect, test } from "./fixtures";
import { freePort, mockProblem, PageServer, REPO, type TestWorld } from "./host";
import * as in3d from "./in_3d";
import { at, dragOver, drawn, field, inspector, picture, select, slide } from "./on_plan";

const HOME = `fw_world: 1
name: home
objects:
  cab: { asset: madelib/cabinet, position: [0, 0], yaw: 0 } # by the wall
  kitchen: { asset: madelib/kitchen, position: [-3, 1] }
  wall: { asset: madelib/wall, position: [0, 3] }
  cup: { box: [0.1, 0.1, 0.1], position: [2, 0, 1] }
`;

let home: TestWorld;
let editor: WorldEditor;
let host: PageServer;
test.beforeEach(async ({ page, makeWorld, show }) => {
  home = makeWorld(HOME, true);
  editor = home.editor();
  host = await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("4 objects · 0 robots");
});
test.afterEach(() => {
  expect(home.told.filter((text) => text.startsWith("error:"))).toEqual([]);
});

/** What world.yaml has of a thing, without the space and the comment beside it. */
const line = (name: string) =>
  home.yaml
    .split("\n")
    .find((text) => text.startsWith(`  ${name}:`))
    ?.trim();
const undo = async (page: Page) => {
  await caughtUp(page, host);
  await page.locator("#btnUndo").click();
  await expect.poll(() => home.yaml).toBe(HOME);
  await caughtUp(page, host);
};
const part = (page: Page, name: string) => page.locator(`[data-part="${name}"]`);
const pressed = (page: Page) => inspector(page).locator('.part[aria-pressed="true"]');
const apply = (page: Page) => page.locator("#btnApply").click();

test("its parts are chosen by a second click or from the list, and what the asset says of them is grey", async ({
  page,
}) => {
  await select(page, 0, 0);
  await expect(inspector(page)).toContainText("Object · cab");
  await expect(inspector(page)).toContainText("asset (madelib/cabinet)");
  await expect(pressed(page)).toHaveCount(0);
  await expect(part(page, "cab/door")).toHaveText("doorhinge");
  await select(page, 0, 0);
  await expect(pressed(page)).toHaveText("frame");
  await part(page, "cab/door").click();
  await expect(inspector(page)).toContainText("Part · door");
  await expect(field(page, "Asset")).toHaveValue("madelib/cabinet/parts/door");
  const y = field(page, "Position Y (m)");
  await expect(y).toHaveValue("");
  await expect(y).toHaveAttribute("placeholder", "-0.21");
  await expect(field(page, "Mass (kg)")).toHaveValue("");
  const snapsBefore = host.panel!.of("snapshot").length;
  await apply(page); // nothing is changed: nothing is written
  await expect.poll(() => host.panel?.of("snapshot").length).toBe(snapsBefore + 1);
  await caughtUp(page, host);
  expect(home.yaml).toBe(HOME);
});

test("a part that is chosen in the Objects list is selected, and in the middle of the plan", async ({ page }) => {
  const kitchen: ThingRef = { kind: "object", name: "kitchen" };
  editor.open(kitchen, "kitchen/desk");
  await expect(inspector(page)).toContainText("Part · desk");
  await expect(pressed(page)).toHaveText("desk");
  await page.mouse.move(...(await at(page, 0, 0))); // the middle, whatever is there now
  await expect(page.locator("#hudCursor")).toHaveText(/^x -(3\.0|2\.9)\d\s+y -(1\.0|0\.9)\d$/);
  editor.open(kitchen);
  await expect(pressed(page)).toHaveCount(0);
  editor.open(kitchen, "kitchen/gone"); // the list may be older than the world
  await expect(inspector(page)).toContainText("Object · kitchen");
  await expect(pressed(page)).toHaveCount(0);
});

test("what is changed of a part is written beside the asset, and what is as the asset says again is gone", async ({
  page,
}) => {
  await select(page, 0, 0);
  const shut = await picture(page);
  await slide(page, "door starts at", -60, false);
  expect(await picture(page)).not.toBe(shut);
  expect(home.yaml).toBe(HOME); // not before it is let go
  await slide(page, "door starts at", -60);
  await expect
    .poll(() => line("cab"))
    .toBe(
      "cab: { asset: madelib/cabinet, position: [0, 0], yaw: 0, parts: { door: { joint: { start: -60 } } } } # by the wall",
    );
  await caughtUp(page, host);
  await part(page, "cab/door").click();
  await field(page, "Mass (kg)").fill("7");
  await field(page, "Position Y (m)").fill("-0.25");
  await apply(page);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { joint: { start: -60 }, mass: 7, position: [0, -0.25, 0] } }); // prettier-ignore
  await caughtUp(page, host);
  await field(page, "Mass (kg)").fill("");
  await field(page, "Position Y (m)").fill("-0.21"); // as it is in the asset
  await apply(page);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { joint: { start: -60 } } });
  const undoExpect: (Record<string, unknown> | undefined)[] = [
    { door: { joint: { start: -60 }, mass: 7, position: [0, -0.25, 0] } },
    { door: { joint: { start: -60 } } },
    undefined,
  ];
  for (const expected of undoExpect) {
    const before = host.panel!.of("snapshot").length;
    await expect(page.locator("#btnUndo")).toBeEnabled();
    await page.locator("#btnUndo").click();
    await expect.poll(() => home.now.objects.cab.parts).toEqual(expected);
    await expect.poll(() => host.panel?.of("snapshot").length).toBeGreaterThan(before);
    await caughtUp(page, host);
  }
  await expect(page.locator("#btnUndo")).toBeDisabled();
  expect(home.yaml).toBe(HOME);
});

test("a part's joint is taken away here alone, and is the asset's again when there is to be one", async ({ page }) => {
  await select(page, 0, 0);
  await part(page, "cab/door").click();
  await inspector(page).getByText("Joint", { exact: true }).click();
  await inspector(page).getByRole("button", { name: "Take away the joint" }).click();
  await expect.poll(() => home.now.objects.cab.parts?.door).toMatchObject({ joint: null });
  await caughtUp(page, host);
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(part(page, "cab/door")).toHaveText("door"); // on no joint
  await inspector(page).getByRole("button", { name: "Add a joint" }).click();
  await expect.poll(() => home.yaml).toBe(HOME);
  await expect(page.getByRole("slider", { name: "door starts at" })).toHaveAttribute("min", "-110");
});

test("what cannot be is refused with the reason, and world.yaml stays", async ({ page }) => {
  await select(page, 0, 0);
  await part(page, "cab/door").click();
  await inspector(page).getByText("Joint", { exact: true }).click();
  await field(page, "Range lowest (°)").fill("30"); // the asset has [-110, 0]
  await apply(page);
  await expect.poll(() => home.told.join()).toMatch(/parts\.door\.joint\.range/);
  expect(home.yaml).toBe(HOME);
  await field(page, "Range highest (°)").fill("80");
  await apply(page);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { joint: { range: [30, 80] } } });
  home.told.length = 0;
});

test("another asset takes the place of a part, and of the whole", async ({ page }) => {
  await select(page, 0, 0);
  await part(page, "cab/frame").click();
  await field(page, "Asset").selectOption("fixlib/desk");
  await apply(page);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ frame: { asset: "fixlib/desk" } });
  await caughtUp(page, host);
  await expect(field(page, "Asset")).toHaveValue("fixlib/desk");
  await part(page, "cab/frame").click(); // the whole again
  await field(page, "Asset").selectOption("madelib/kitchen");
  await apply(page);
  // what was said of the parts of the one before is not for this one's
  await expect.poll(() => line("cab")).toContain("cab: { asset: madelib/kitchen, position: [0, 0], yaw: 0 }");
  await expect(part(page, "cab/right/door")).toHaveCount(1);
});

test("a part is offered no asset that it is in, nor one made of that: it would be made of itself", async ({ page }) => {
  const kitchen: ThingRef = { kind: "object", name: "kitchen" };
  const offered = () => field(page, "Asset").locator("option").allTextContents();
  editor.open(kitchen, "kitchen/left/frame"); // the frame of a cabinet in a kitchen
  await expect(inspector(page)).toContainText("Object · kitchen");
  await expect(field(page, "Asset")).toHaveValue(/frame/);
  const forFrame = await offered();
  expect(forFrame).not.toContain("madelib/kitchen");
  expect(forFrame).not.toContain("madelib/cabinet");
  expect(forFrame).toContain("madelib/wall");
  editor.open(kitchen); // the whole can be any of them
  await expect(field(page, "Asset")).toHaveValue("madelib/kitchen");
  expect(await offered()).toEqual(expect.arrayContaining(["madelib/kitchen", "madelib/cabinet", "madelib/wall"]));
});

test("an asset that is made of others has their parts too, however deep", async ({ page }) => {
  await select(page, -3, -1); // its desk
  await expect(inspector(page)).toContainText("Object · kitchen");
  await expect(inspector(page).locator(".part")).toHaveText([
    "desk",
    "left",
    "left/doorhinge",
    "left/frame",
    "right",
    "right/doorhinge",
    "right/frame",
  ]);
  const right = page.getByRole("slider", { name: "right/door starts at" });
  await expect(right).toHaveValue("-90"); // the kitchen's own
  await slide(page, "right/door starts at", -20);
  await expect.poll(() => home.now.objects.kitchen.parts).toEqual({ "right/door": { joint: { start: -20 } } });
  await undo(page);
  await part(page, "kitchen/left").click();
  await expect(field(page, "Asset")).toHaveValue("madelib/cabinet");
  await dragOver(page, [-3 - 0.31, 1], [-3 - 1.31, 1]); // its middle, onto the grid
  await expect.poll(() => home.now.objects.kitchen.parts).toEqual({ left: { position: [-1.25, 0] } });
  await undo(page);
});

test("an asset that is a shape is pulled as a shape is, and so are its openings", async ({ page }) => {
  const wall = () => home.now.objects.wall;
  await select(page, 1.5, 3);
  await expect(inspector(page)).toContainText("Object · wall");
  await expect(field(page, "Box size X (m)")).toHaveAttribute("placeholder", "4");
  await dragOver(page, [2, 3], [3, 3]);
  await expect.poll(() => wall()).toMatchObject({ box: [5, 0.1, 2.5], position: [0.5, 3, 0], autoZ: true });
  expect(wall().asset).toBe("madelib/wall");
  await caughtUp(page, host);
  await select(page, 0, 0);
  await select(page, 2, 3);
  await expect(field(page, "Box size X (m)")).toHaveValue("5");
  await undo(page);
  await dragOver(page, [0.45, 3], [1.05, 3]); // a side of its door
  await expect.poll(() => wall().openings).toEqual({ door: { size: [1.5, 2.1], at: [0.3, -0.2] } });
  await undo(page);
});

test("what a group is given holds for its parts, but for what has its own", async ({ page }) => {
  await select(page, 0, 0);
  await field(page, "Collision").selectOption("none");
  await apply(page);
  await expect.poll(() => line("cab")).toContain("collision: none }");
  await caughtUp(page, host);
  await part(page, "cab/door").click();
  await expect(field(page, "Collision")).toHaveValue("none");
  await field(page, "Collision").selectOption("box");
  await apply(page);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { collision: "box" } });
});

test("something is hung on a part of an asset, and goes with it", async ({ page }) => {
  await select(page, 2, 0);
  await expect(inspector(page)).toContainText("Object · cup");
  await page.locator("#selParent").selectOption("cab/door");
  await expect.poll(() => home.now.objects.cup).toMatchObject({ parent: "cab/door", position: [2, 0.21, 1] });
  await caughtUp(page, host);
  await expect(inspector(page)).toContainText("Held by cab/door");
  await select(page, 0, 0);
  await slide(page, "door starts at", -90);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { joint: { start: -90 } } });
  await caughtUp(page, host);
  // round the hinge, which is at (-0.3, -0.21): 2.3 along the door, and 0.21 beside it
  await select(page, -0.3 + 0.21, -0.21 - 2.3);
  await expect(inspector(page)).toContainText("Object · cup");
});

test("in 3D a part is taken by a second click, and moved by its arrows", async ({ page }) => {
  await page.locator("#mode3d").click();
  await expect.poll(() => host.of("wantFile").length).toBeGreaterThan(2); // the models of its parts
  await caughtUp(page, host);
  await drawn(page);
  await in3d.click(page, 0, -0.22, 0.4);
  await expect(inspector(page)).toContainText("Object · cab");
  await in3d.click(page, 0, -0.22, 0.4);
  await expect(pressed(page)).toHaveText("doorhinge");
  const middle = await in3d.handle(page, "move XYZ");
  const [x, y] = await in3d.handle(page, "move X");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 2 * (x - middle[0]), y + 2 * (y - middle[1]), { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => home.now.objects.cab.parts?.door).toHaveProperty("position");
  const { parts } = home.now.objects.cab;
  expect(Object.keys(parts!)).toEqual(["door"]);
  const [dx, dy, dz] = parts!.door!.position as number[];
  expect([dy, dz]).toEqual([-0.21, 0]);
  expect(dx).toBeGreaterThan(0.2);
  await undo(page);
});

test("a paused world follows the slider, and has the part as the page shows it", async ({ page }, info) => {
  test.skip(mockProblem !== undefined, mockProblem);
  await home.start(freePort(info.parallelIndex));
  await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
  const inWorld = async (name: string): Promise<number | undefined> => {
    const reply: unknown = await home.ctl.request("object_joints");
    return (reply as { joints: Record<string, { position: number }> }).joints[name]?.position;
  };
  expect(await inWorld("kitchen/right/door")).toBeCloseTo(-90, 3);
  await select(page, 0, 0);
  await slide(page, "door starts at", -45, false);
  await expect.poll(() => inWorld("cab/door")).toBeCloseTo(-45, 3);
  expect(home.yaml).toBe(HOME);
  await slide(page, "door starts at", -70);
  await expect.poll(() => home.now.objects.cab.parts).toEqual({ door: { joint: { start: -70 } } });
  await caughtUp(page, host);
  await home.ctl.request("reset");
  await expect.poll(() => inWorld("cab/door")).toBeCloseTo(-70, 3);
  await page.locator("#btnUndo").click();
  await expect.poll(() => inWorld("cab/door")).toBeCloseTo(0, 3);
});

test("a door that was made here is saved as an asset, and each one that is placed of it opens by itself", async ({
  page,
  makeWorld,
  show,
}) => {
  const world = makeWorld(
    `fw_world: 1
objects:
  wall: { box: [3, 0.1, 2.5], position: [0, 3], openings: { door: { size: [0.9, 2.1], at: [0, -0.2] } } }
  leaf: { parent: wall/door, box: [0.88, 0.04, 2.08], position: [0, 0], joint: { type: hinge, at: [-0.44, 0, 0] } }
`,
    true,
  );
  const at3 = world.yaml;
  const own = world.editor();
  const server = await show(new PageServer(() => own.open()));
  await expect(page.locator("#hudCounts")).toHaveText("2 objects · 0 robots");

  // what VS Code asks for on the way: a library, which is new, and what the asset is to be called
  const saveAs: { run?: CommandHandler } = {};
  registerSaveAssetCommand((_id, _what, run) => void (saveAs.run = run), {
    ctl: world.ctl,
    worldDir: path.join(REPO, "world"),
    out: { appendLine: () => undefined, append: () => undefined } as never,
    refreshWorldUi: () => own.reload(),
  });
  commands.executeCommand = async (_id: unknown, things: unknown) => void (await saveAs.run?.(things));
  ui.pickItem = async (rows) => rows.find(({ label }) => /New library|Project/.test(label));
  ui.ask = async ({ title }) => (title === "Name of the asset" ? "Doorway" : "mine");
  await select(page, 1.2, 3);
  await expect(inspector(page)).toContainText("In its frame: leaf");
  await inspector(page).getByRole("button", { name: "Save as asset…" }).click();
  await expect
    .poll(() => world.told.splice(0), { timeout: 20_000 })
    .toEqual([expect.stringMatching(/^info: fw sim: saved mine\/doorway/)]);
  expect(world.yaml).toBe(at3);

  const tile = page.locator("#assetList .palette-item").filter({ hasText: "Doorway" });
  const canvas = page.locator("#canvasWrap");
  const { x: left, y: top } = (await canvas.boundingBox())!;
  for (const y of [0, -3]) {
    const [toX, toY] = await at(page, 0, y);
    await caughtUp(page, server);
    await tile.dragTo(canvas, { targetPosition: { x: toX - left, y: toY - top } });
  }
  await expect.poll(() => Object.keys(world.now.objects)).toEqual(["wall", "leaf", "doorway", "doorway_1"]);
  await caughtUp(page, server);
  await slide(page, "leaf starts at", 60);
  await expect.poll(() => world.now.objects.doorway_1).toMatchObject({ parts: { leaf: { joint: { start: 60 } } } });
  expect(world.now.objects.doorway).toEqual({ asset: "mine/doorway", position: [0, 0, 0], yaw: 0, autoZ: true });
});
