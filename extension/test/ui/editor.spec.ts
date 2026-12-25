// The World Editor as a user has it: the mouse and the keys on its page, and what world.yaml says after.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "@playwright/test";
import type { WorldEditor } from "../../src/editor/world_editor";
import { caughtUp, drag, expect, test } from "./fixtures";
import { freePort, mockProblem, PageServer, type TestWorld } from "./host";

const PPM = 48; // pixels per metre, before any zoom

/** Where the point (x, y) of the world is on the page, the view as it opens: (0, 0) in the canvas's middle, y up. */
async function at(page: Page, x: number, y: number): Promise<[number, number]> {
  const box = (await page.locator("#canvas").boundingBox())!;
  return [box.x + box.width / 2 + x * PPM, box.y + box.height / 2 - y * PPM];
}
const inspector = (page: Page) => page.locator("#inspector");
const select = async (page: Page, x: number, y: number) => page.mouse.click(...(await at(page, x, y)));

const TWO_BOXES = `# the lab
fw_world: 1
name: lab
objects:
  a: { box: [1, 1, 1], position: [-2, 0, 0.5] }
  b: { box: [1, 1, 1], position: [2, 1, 0.5] } # stays here
robots:
  r1: { robot: rover, position: [0, -2, 0], yaw: 0 }
`;

let world: TestWorld;
let editor: WorldEditor;
let server: PageServer;
test.beforeEach(async ({ page, makeWorld, show }) => {
  world = makeWorld(TWO_BOXES, true);
  editor = world.editor();
  server = await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("2 objects · 1 robot");
});
test.afterEach(() => {
  expect(world.told.filter((text) => text.startsWith("error:"))).toEqual([]); // no edit failed
});

test("an object is placed with a click, a key, or by dragging it onto the floor, and undone", async ({ page }) => {
  const palette = page.locator("#primPalette .palette-item");
  await palette.filter({ hasText: "Box" }).click();
  await expect(inspector(page)).toContainText("Object · box");
  await palette.filter({ hasText: "Sphere" }).focus();
  await page.keyboard.press("Enter");
  await expect(inspector(page)).toContainText("Object · sphere");
  await page.keyboard.press("Space");
  await expect(inspector(page)).toContainText("Object · sphere_1");
  const canvas = (await page.locator("#canvas").boundingBox())!;
  await palette.filter({ hasText: "Cylinder" }).dragTo(page.locator("#canvas"), {
    targetPosition: { x: canvas.width / 2 + 1.1 * PPM, y: canvas.height / 2 - 2 * PPM },
  });
  await expect(inspector(page)).toContainText("Object · cylinder");
  expect(world.now.objects.cylinder.position.slice(0, 2)).toEqual([1, 2]); // on the grid of 0.25 m
  expect(Object.keys(world.now.objects)).toEqual(["a", "b", "box", "sphere", "sphere_1", "cylinder"]);
  await expect(page.locator("#hudCounts")).toHaveText("6 objects · 1 robot");
  for (const left of [5, 4, 3, 2]) {
    await page.locator("#btnUndo").click();
    await expect(page.locator("#hudCounts")).toHaveText(`${left} objects · 1 robot`);
  }
  await expect(page.locator("#btnUndo")).toBeDisabled();
  expect(world.yaml).toBe(TWO_BOXES); // comments and all
  await page.locator("#btnRedo").click();
  await expect(page.locator("#hudCounts")).toHaveText("3 objects · 1 robot");
});

test("a drag moves an object, on the grid, and keeps the rest of world.yaml as it is written", async ({ page }) => {
  await drag(page, await at(page, -2, 0), await at(page, -1.05, 1.95));
  await expect(page.locator("#inpX")).toHaveValue("-1");
  await expect.poll(() => world.now.objects.a.position).toEqual([-1, 2, 0.5]);
  expect(world.yaml).toContain("b: { box: [1, 1, 1], position: [2, 1, 0.5] } # stays here");
  await page.locator("#gridSnap").selectOption({ label: "Off" });
  await drag(page, await at(page, -1, 2), await at(page, -1.1, 2));
  await expect.poll(() => world.now.objects.a.position[0]).toBeCloseTo(-1.1, 1);
  await page.keyboard.press("Control+z");
  await expect.poll(() => world.now.objects.a.position).toEqual([-1, 2, 0.5]);
  await page.keyboard.press("Control+z");
  await expect.poll(() => world.now.objects.a.position).toEqual([-2, 0, 0.5]);
  await page.keyboard.press("Control+Shift+z");
  await expect.poll(() => world.now.objects.a.position).toEqual([-1, 2, 0.5]);
});

test("its handle turns an object, with Shift by 15 degrees", async ({ page }) => {
  await select(page, -2, 0);
  const handle = await at(page, -2 + 0.95, 0); // half the box and 0.45 m, along its x
  await drag(page, handle, await at(page, -2, 1.5));
  await expect.poll(() => world.now.objects.a.yaw).toBe(90);
  await page.keyboard.down("Shift");
  await drag(page, await at(page, -2, 0.95), await at(page, -3.5, 0.5)); // 162 degrees
  await page.keyboard.up("Shift");
  await expect.poll(() => world.now.objects.a.yaw).toBe(165);
});

test("a robot is dragged and turned like an object", async ({ page }) => {
  await drag(page, await at(page, 0, -2), await at(page, 1, -1));
  await expect(inspector(page)).toContainText("Robot · r1");
  await expect.poll(() => world.now.robots.r1.position).toEqual([1, -1, 0]);
  await page.locator("#inpYaw").fill("30");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.robots.r1.yaw).toBe(30);
});

test("every input of the inspector has a name, and a click on it goes there", async ({ page }) => {
  const nameless = () =>
    inspector(page)
      .locator("input, select")
      .evaluateAll((all) =>
        (all as HTMLInputElement[]).filter((i) => !i.labels?.length && !i.ariaLabel).map((i) => i.id),
      );
  for (const [x, y] of [
    [-2, 0],
    [0, -2],
  ]) {
    await select(page, x, y);
    expect(await nameless()).toEqual([]);
    await inspector(page).getByText("Yaw (°)").click();
    await expect(page.locator("#inpYaw")).toBeFocused();
    await expect(page.getByLabel("Position Y (m)")).toHaveValue(String(y));
  }
  await page.locator("#primPalette .palette-item").filter({ hasText: "Cylinder" }).click();
  expect(await nameless()).toEqual([]);
  await expect(page.getByLabel("Height (m)")).toHaveValue(/./);
});

test("keys: duplicate and delete what is selected, but not while a number is typed", async ({ page }) => {
  await select(page, -2, 0);
  await page.keyboard.press("d");
  await expect(inspector(page)).toContainText("Object · a_1");
  await page.locator("#inpX").focus();
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Delete");
  await page.keyboard.press("d");
  expect(Object.keys(world.now.objects)).toEqual(["a", "b", "a_1"]);
  await page.locator("#canvas").click({ position: { x: 5, y: 5 } }); // the empty floor: nothing is selected
  await expect(page.locator("#btnDel")).toBeDisabled();
  await page.keyboard.press("Delete");
  await select(page, 2, 1);
  await page.keyboard.press("Delete");
  await expect(page.locator("#hudCounts")).toHaveText("2 objects · 1 robot");
  expect(Object.keys(world.now.objects)).toEqual(["a", "a_1"]);
});

test("Apply writes what was changed in the inspector and nothing else", async ({ page }) => {
  await select(page, -2, 0);
  await page.locator("#btnApply").click(); // nothing changed
  await expect.poll(() => server.panel?.of("snapshot").length).toBe(2);
  await caughtUp(page, server);
  await expect(page.locator("#btnUndo")).toBeDisabled();
  expect(world.yaml).toBe(TWO_BOXES);
  await page.locator("#dim1").fill("0.4");
  await page.locator("#inpStatic").uncheck();
  await page.locator("#inpMass").fill("3.5");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.mass).toBe(3.5);
  await caughtUp(page, server);
  expect(world.yaml).toContain("a: { box: [1, 0.4, 1], position: [-2, 0, 0.5], static: false, mass: 3.5 }");
  await page.locator("#inpColor").fill("#ff0000");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.color).toEqual([1, 0, 0]);
});

test("Apply leaves to an asset what it says itself", async ({ page }) => {
  await page.locator("#assetSearch").fill("desk");
  await expect(page.locator("#assetList .palette-item")).toHaveCount(1);
  await page.locator("#assetList .palette-item").click();
  await expect(inspector(page)).toContainText("asset (fixlib/desk)");
  await expect(page.locator("#inpCollision")).toHaveValue(""); // the asset's
  await expect(page.locator("#inpStatic")).toBeChecked(); // as its asset.yaml says
  await page.locator("#btnApply").click();
  await page.locator("#inpCollision").selectOption("coacd");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.desk.collision).toBe("coacd");
  expect(world.yaml).toContain("desk: { asset: fixlib/desk, position: [0, 0], yaw: 0, collision: coacd }");
  await page.locator("#assetSearch").fill("nothing like it");
  await expect(page.locator("#assetList")).toHaveText("No installed assets match filter.");
});

test("Apply leaves a door its hinge and its mass", async ({ page, makeWorld, show }) => {
  const joint = "{ type: hinge, at: [-0.5, 0, 0], range: [0, 110] }";
  const hinged = makeWorld(TWO_BOXES.replace("0, 0.5] }", `0, 0.5], mass: 8, joint: ${joint} }`), true);
  const other = hinged.editor();
  await show(new PageServer(() => other.open()));
  await select(page, -2, 0);
  await expect(inspector(page)).toContainText("box on a hinge");
  await expect(page.locator("#inpStatic")).toBeDisabled();
  await page.locator("#dim1").fill("0.4");
  await page.locator("#btnApply").click();
  await expect.poll(() => hinged.now.objects.a.box).toEqual([1, 0.4, 1]);
  expect(hinged.yaml).toContain(`a: { box: [1, 0.4, 1], position: [-2, 0, 0.5], mass: 8, joint: ${joint} }`);
});

test("a long list of assets scrolls and leaves the search above it its height", async ({ page, makeWorld, show }) => {
  const many = makeWorld(TWO_BOXES, true);
  const library = path.join(many.folder, "libraries", "fixlib", "assets");
  for (let i = 0; i < 40; i++)
    fs.cpSync(path.join(library, "crate"), path.join(library, `crate${i}`), { recursive: true });
  const other = many.editor();
  await show(new PageServer(() => other.open()));
  await expect(page.locator("#assetList .palette-item")).toHaveCount(43);
  expect((await page.locator("#assetSearch").boundingBox())!.height).toBeGreaterThanOrEqual(28);
  await page.locator("#btnImportFile").scrollIntoViewIfNeeded();
  await expect(page.locator("#btnImportFile")).toBeInViewport();
});

test("a size that cannot be is refused with the reason, and world.yaml stays", async ({ page }) => {
  await select(page, -2, 0);
  await page.locator("#dim0").fill("0");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.told.splice(0)).toEqual([expect.stringMatching(/^error: .*objects\.a.*box/)]);
  expect(world.yaml).toBe(TWO_BOXES);
  await expect(page.locator("#dim0")).toHaveValue("0"); // still there, to be put right
  await page.locator("#dim0").fill("0.5");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.box).toEqual([0.5, 1, 1]);
});

test("objects are lined up, spaced out, repeated and put against a wall", async ({ page }) => {
  await select(page, -2, 0);
  await page.keyboard.down("Shift");
  await select(page, 2, 1);
  await page.keyboard.up("Shift");
  await expect(inspector(page)).toContainText("2 selected");
  await page.getByRole("button", { name: "Align Y" }).click();
  await expect.poll(() => world.now.objects.b.position).toEqual([2, 0, 0.5]);
  await caughtUp(page, server);
  await select(page, 2, 0);
  await page.locator("#arrN").fill("3");
  await page.locator("#arrDx").fill("0");
  await page.locator("#arrDy").fill("1.5");
  await page.locator("#btnArray").click();
  await expect.poll(() => Object.keys(world.now.layout ?? {})).toEqual(["b"]);
  expect(Object.keys(world.now.objects)).toEqual(["a"]);
  await select(page, -2, 0);
  await page.locator("#btnSnapWall").click();
  await expect.poll(() => world.told).toEqual([expect.stringMatching(/^info: .*no wall/)]);
});

test("what is being typed stays when something else in world.yaml changes", async ({ page }) => {
  await select(page, -2, 0);
  await page.locator("#inpX").fill("-3");
  fs.writeFileSync(
    world.file,
    world.yaml.replace("position: [2, 1, 0.5]", "position: [2, 3, 0.5]").replace("r1:", "r2:"),
  );
  editor.reload(); // as the watcher of world.yaml does
  await expect.poll(() => server.panel?.of("snapshot").length).toBe(2);
  await expect(page.locator("#inpX")).toHaveValue("-3");
  await select(page, 2, 3); // the page has it: b is there now
  await expect(inspector(page)).toContainText("Object · b");
  await select(page, 0, -2);
  await expect(inspector(page)).toContainText("Robot · r2");
});

test("the view: 3D and back, zoom about the pointer, pan, and back to the start", async ({ page }) => {
  const picture = async () => (await page.locator("#canvas").screenshot()).toString("base64");
  const flat = await picture();
  await page.locator("#mode3d").click();
  const solid = await picture();
  expect(solid).not.toBe(flat);
  await drag(page, await at(page, 1, 0), await at(page, 3, 1));
  expect(await picture()).not.toBe(solid);
  await page.locator("#mode2d").click();
  await page.mouse.move(...(await at(page, 2, 1)));
  const cursor = page.locator("#hudCursor");
  await expect(cursor).toHaveText("x 2.00  y 1.00");
  await page.mouse.wheel(0, -300);
  await page.mouse.move(...(await at(page, 2, 1)), { steps: 2 });
  await expect(cursor).toHaveText("x 2.00  y 1.00"); // what is under the pointer stays there
  await drag(page, await at(page, -3, 3), await at(page, -2, 3));
  await page.locator("#btnResetView").click();
  await page.mouse.move(...(await at(page, 0, 0)));
  await expect(cursor).toHaveText(/^x -?0.00 {2}y -?0.00$/);
  expect(world.yaml).toBe(TWO_BOXES);
});

test("the editor closed and opened again has the world and its undo", async ({ page }) => {
  await page.locator("#primPalette .palette-item").first().click();
  await expect(page.locator("#hudCounts")).toHaveText("3 objects · 1 robot");
  await page.reload();
  await expect(page.locator("#hudCounts")).toHaveText("3 objects · 1 robot");
  await page.locator("#btnUndo").click();
  await expect(page.locator("#hudCounts")).toHaveText("2 objects · 1 robot");
});

test.describe("while the world runs", () => {
  test.skip(mockProblem !== undefined, mockProblem);
  test.beforeEach(async ({ page }, info) => {
    await world.start(freePort(info.parallelIndex));
    await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
  });
  const inWorld = async (name: string) => (await world.ctl.request("status")).objects?.[name];

  test("it follows a drag, and an edit pauses it first", async ({ page }) => {
    await page.locator("#btnPauseToggle").click();
    await expect(page.locator("#rtLabel")).toHaveText("mock · running");
    await page.locator("#primPalette .palette-item").filter({ hasText: "Sphere" }).click();
    await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
    expect(world.told).toEqual([expect.stringMatching(/^warn: .*automatically paused to place sphere/)]);
    await expect.poll(() => inWorld("sphere")).toMatchObject({ sphere: { radius: 0.35 } });

    await page.mouse.move(...(await at(page, -2, 0)));
    await page.mouse.down();
    await page.mouse.move(...(await at(page, -2, 2)), { steps: 5 });
    await expect.poll(async () => (await inWorld("a"))?.position[1]).toBeGreaterThan(0.5); // before it is let go
    await page.mouse.up();
    await expect.poll(async () => (await inWorld("a"))?.position).toEqual([-2, 2, 0.5]);

    await page.keyboard.press("Delete");
    await expect.poll(() => inWorld("a")).toBeUndefined();
    await page.locator("#btnUndo").click();
    await expect.poll(async () => (await inWorld("a"))?.position).toEqual([-2, 2, 0.5]);
  });
});
