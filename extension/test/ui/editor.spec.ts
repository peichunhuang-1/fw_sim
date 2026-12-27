// The World Editor as a user has it: the mouse and the keys on its page, and what world.yaml says after.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "@playwright/test";
import type { WorldEditor } from "../../src/editor/world_editor";
import type { AlongSpec, RoomSpec } from "../../src/shared/types";
import { png } from "../model_files";
import { caughtUp, drag, expect, test } from "./fixtures";
import { freePort, mockProblem, PageServer, type TestWorld } from "./host";
import { at, dragOver, drawn, field, inspector, picture, PPM, select, slide } from "./on_plan";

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
  const canvas = (await page.locator("#canvasWrap").boundingBox())!;
  await palette.filter({ hasText: "Cylinder" }).dragTo(page.locator("#canvasWrap"), {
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
  await expect(field(page, "Position X (m)")).toHaveValue("-1");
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
  await dragOver(page, [-2 + 1, 0], [-2, 1.5]); // half the box and 24 px, along its x
  await expect.poll(() => world.now.objects.a.yaw).toBe(90);
  await caughtUp(page, server);
  await dragOver(page, [-2, 1], [-3.5, 0.5], "Shift"); // 162 degrees
  await expect.poll(() => world.now.objects.a.yaw).toBe(165);
  expect(world.now.objects.a.position).toEqual([-2, 0, 0.5]);
});

test("a robot is dragged and turned like an object", async ({ page }) => {
  await drag(page, await at(page, 0, -2), await at(page, 1, -1));
  await expect(inspector(page)).toContainText("Robot · r1");
  await expect.poll(() => world.now.robots.r1.position).toEqual([1, -1, 0]);
  await field(page, "Yaw (°)").fill("30");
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
  for (const [x, y, label, first] of [
    [-2, 0, "Rotation [X, Y, yaw] (°)", "Rotation X (°)"],
    [0, -2, "Yaw (°)", "Yaw (°)"],
  ] as const) {
    await select(page, x, y);
    expect(await nameless()).toEqual([]);
    await inspector(page).getByText(label).click();
    await expect(field(page, first)).toBeFocused();
    await expect(field(page, "Position Y (m)")).toHaveValue(String(y));
  }
  await page.locator("#primPalette .palette-item").filter({ hasText: "Cylinder" }).click();
  await expect(inspector(page)).toContainText("Object · cylinder");
  expect(await nameless()).toEqual([]);
  await expect(field(page, "Height (m)")).toHaveValue(/./);
});

test("keys: duplicate and delete what is selected, but not while a number is typed", async ({ page }) => {
  await select(page, -2, 0);
  await page.keyboard.press("d");
  await expect(inspector(page)).toContainText("Object · a_1");
  await field(page, "Position X (m)").focus();
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Delete");
  await page.keyboard.press("d");
  expect(Object.keys(world.now.objects)).toEqual(["a", "b", "a_1"]);
  await page.locator("#canvasWrap").click({ position: { x: 5, y: 5 } }); // the empty floor: nothing is selected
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
  await field(page, "Box size Y (m)").fill("0.4");
  await field(page, "Static").uncheck();
  await field(page, "Mass (kg)").fill("3.5");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.mass).toBe(3.5);
  await caughtUp(page, server);
  expect(world.yaml).toContain("a: { box: [1, 0.4, 1], position: [-2, 0, 0.5], static: false, mass: 3.5 }");
  await field(page, "Colour, and how solid it is (0 to 1)").fill("#ff0000");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.color).toEqual([1, 0, 0]);
});

test("Apply leaves to an asset what it says itself", async ({ page }) => {
  await page.locator("#assetSearch").fill("desk");
  await expect(page.locator("#assetList .palette-item")).toHaveCount(1);
  await page.locator("#assetList .palette-item").click();
  await expect(inspector(page)).toContainText("asset (fixlib/desk)");
  await expect(field(page, "Collision")).toHaveValue(""); // the asset's
  await expect(field(page, "Static")).toBeChecked(); // as its asset.yaml says
  const color = field(page, "Colour, and how solid it is (0 to 1)");
  await expect(color).toBeHidden(); // a model keeps its own
  await page.locator("#btnApply").click();
  await field(page, "Collision").selectOption("coacd");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.desk.collision).toBe("coacd");
  expect(world.yaml).toContain("desk: { asset: fixlib/desk, position: [0, 0], yaw: 0, collision: coacd }");
  await page.locator("#assetSearch").fill("nothing like it");
  await expect(page.locator("#assetList")).toHaveText("No installed assets match filter.");
  // one that is written all the same is there, to be taken away
  fs.writeFileSync(world.file, world.yaml.replace("collision: coacd", "color: [0, 1, 0]"));
  editor.reload();
  await expect(color).toHaveValue("#00ff00");
  await page.getByRole("button", { name: "Colour: none of its own" }).click();
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.desk.color).toBeUndefined();
  await expect(color).toBeHidden();
});

test("Apply leaves a door its hinge and its mass", async ({ page, makeWorld, show }) => {
  const joint = "{ type: hinge, at: [-0.5, 0, 0], range: [0, 110] }";
  const hinged = makeWorld(TWO_BOXES.replace("0, 0.5] }", `0, 0.5], mass: 8, joint: ${joint} }`), true);
  const other = hinged.editor();
  await show(new PageServer(() => other.open()));
  await select(page, -2, 0);
  await expect(inspector(page)).toContainText("box on a hinge");
  await expect(field(page, "Static")).toBeHidden(); // it moves by its joint
  await field(page, "Box size Y (m)").fill("0.4");
  await page.locator("#btnApply").click();
  await expect.poll(() => hinged.now.objects.a.box).toEqual([1, 0.4, 1]);
  expect(hinged.yaml).toContain(`a: { box: [1, 0.4, 1], position: [-2, 0, 0.5], mass: 8, joint: ${joint} }`);
});

const DOOR = `${TWO_BOXES.replace("robots:", "  door: # to the yard\n    position: [0, 2, 0]\n    group:\n      frame: { box: [0.1, 0.1, 2], position: [-0.05, 0, 1] }\n      leaf:\n        box: [1, 0.04, 2]\n        position: [0.5, 0, 1]\n        joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 110] } # opens to the yard\n      flap: { box: [0.2, 0.2, 0.1], position: [-0.5, 0, 0.1], joint: { type: slide, axis: [0, 1, 0], start: 0.1 } }\nrobots:")}`;

test.describe("a door", () => {
  let doors: TestWorld;
  let host: PageServer;
  test.beforeEach(async ({ page, makeWorld, show }) => {
    doors = makeWorld(DOOR);
    const other = doors.editor();
    host = await show(new PageServer(() => other.open()));
    await expect(page.locator("#hudCounts")).toHaveText("3 objects · 1 robot");
  });
  const start = (name: string) => doors.now.objects.door.group?.[name].joint?.start;

  test("its parts are chosen by a second click or from the list, and the whole is dragged", async ({ page }) => {
    const pressed = inspector(page).locator('[aria-pressed="true"]');
    await select(page, 0.7, 2);
    await expect(inspector(page)).toContainText("Object · door");
    await expect(pressed).toHaveCount(0);
    await select(page, 0.7, 2);
    await expect(pressed).toHaveText("leafhinge");
    await expect(page.locator("#btnDel")).toBeDisabled(); // it would take the whole door
    await page.keyboard.press("Delete");
    await page.keyboard.press("d");
    await page.getByRole("button", { name: "frame" }).click();
    await expect(pressed).toHaveText("frame");
    await page.getByRole("button", { name: "frame" }).click(); // the whole again
    await expect(pressed).toHaveCount(0);
    await expect(page.locator("#btnDel")).toBeEnabled();
    await page.locator("#gridSnap").selectOption({ label: "0.5 m" });
    await drag(page, await at(page, 0.7, 2), await at(page, 1.7, 3));
    await expect.poll(() => doors.now.objects.door.position).toEqual([1, 3, 0]);
    await expect(pressed).toHaveCount(0);
    expect(Object.keys(doors.now.objects)).toEqual(["a", "b", "door"]);
  });

  test("its joints are set with a slider or a number, seen at once, and undone in one step", async ({ page }) => {
    await select(page, 0.7, 2);
    const shut = await picture(page);
    const slider = page.getByRole("slider", { name: "leaf starts at (°)" });
    const number = page.getByRole("spinbutton", { name: "leaf starts at (°)" });
    await expect(slider).toHaveAttribute("max", "110");
    await slide(page, "leaf starts at", 30.3, false);
    await slide(page, "leaf starts at", 60.4, false);
    await expect(number).toHaveValue("60");
    expect(await picture(page)).not.toBe(shut);
    expect(doors.yaml).toBe(DOOR); // not before it is let go
    await slide(page, "leaf starts at", 90.2);
    await expect.poll(() => start("leaf")).toBe(90);
    expect(doors.yaml).toContain(
      "joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 110], start: 90 } # opens to the yard",
    );
    await caughtUp(page, host);
    await select(page, 0, 2.8); // on the leaf where it is now: along y
    await expect(inspector(page).locator('[aria-pressed="true"]')).toHaveText("leafhinge");
    await number.fill("200");
    await number.press("Tab");
    await expect(number).toHaveValue("200"); // out of its range: refused where it is typed
    expect(start("leaf")).toBe(90);
    await number.fill("12.5");
    await number.press("Tab");
    await expect.poll(() => start("leaf")).toBe(12.5);
    await caughtUp(page, host);
    await page.getByRole("spinbutton", { name: "flap starts at (m)" }).fill("-0.25");
    await page.keyboard.press("Tab");
    await expect.poll(() => start("flap")).toBe(-0.25);
    for (const expected of [
      [12.5, 0.1],
      [90, 0.1],
      [undefined, 0.1],
    ] as const) {
      const snaps = host.panel!.of("snapshot").length;
      await page.locator("#btnUndo").click();
      await expect.poll(() => [start("leaf"), start("flap")]).toEqual([...expected]);
      await expect.poll(() => host.panel?.of("snapshot").length).toBeGreaterThan(snaps);
      await caughtUp(page, host);
    }
    await expect(page.locator("#btnUndo")).toBeDisabled();
    expect(doors.yaml).toBe(DOOR);
    await page.getByRole("button", { name: "leaf" }).click(); // the whole is selected, as in the first picture
    await page.mouse.move(...(await at(page, 0.7, 2))); // which has the pointer's place too
    expect(await picture(page)).toBe(shut);
  });

  test("in 3D it is drawn part by part", async ({ page }) => {
    await page.locator("#mode3d").click();
    const shut = await picture(page);
    await page.locator("#mode2d").click();
    await select(page, 0.7, 2);
    await slide(page, "leaf starts at", 90);
    await expect.poll(() => start("leaf")).toBe(90);
    await page.locator("#canvasWrap").click({ position: { x: 5, y: 5 } });
    await page.locator("#mode3d").click();
    expect(await picture(page)).not.toBe(shut);
  });

  test("a paused world follows the slider", async ({ page }, info) => {
    test.skip(mockProblem !== undefined, mockProblem);
    await doors.start(freePort(info.parallelIndex));
    await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
    const inWorld = async (): Promise<number | undefined> => {
      const reply: unknown = await doors.ctl.request("object_joints");
      return (reply as { joints: Record<string, { position: number }> }).joints["door/leaf"]?.position;
    };
    await select(page, 0.7, 2);
    await slide(page, "leaf starts at", 45, false);
    await expect.poll(inWorld).toBeCloseTo(45, 3);
    expect(doors.yaml).toBe(DOOR);
    await slide(page, "leaf starts at", 70);
    await expect.poll(() => start("leaf")).toBe(70);
    await caughtUp(page, host);
    await doors.ctl.request("reset");
    await expect.poll(inWorld).toBeCloseTo(70, 3);
    await page.locator("#btnUndo").click();
    await expect.poll(inWorld).toBeCloseTo(0, 3);
  });
});

test("what is in the frame of a door's leaf goes with it, and with it what is in the frame of that", async ({
  page,
  makeWorld,
  show,
}, info) => {
  test.skip(mockProblem !== undefined, mockProblem);
  const yaml = DOOR.replace(
    "robots:",
    `  handle: { sphere: { radius: 0.15 }, position: [0.35, -0.2, 0], parent: door/leaf }
  tag: { box: [0.3, 0.2, 0.1], position: [0, -0.3, 0], yaw: 30, parent: handle }
robots:`,
  );
  const doors = makeWorld(yaml);
  const other = doors.editor();
  const host = await show(new PageServer(() => other.open()));
  await expect(page.locator("#hudCounts")).toHaveText("5 objects · 1 robot");
  await doors.start(freePort(info.parallelIndex));
  await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
  await select(page, 0.2, 2); // the leaf, near its hinge
  const shut = await picture(page);
  await slide(page, "leaf starts at", 60, false);
  const held = await picture(page);
  expect(held).not.toBe(shut);
  expect(doors.yaml).toBe(yaml);
  await slide(page, "leaf starts at", 60);
  await expect.poll(() => doors.now.objects.door.group?.leaf.joint?.start).toBe(60);
  await caughtUp(page, host);
  expect(await picture(page)).toBe(held); // as world.yaml has them now
  // the handle by itself: along the leaf, and what is on it with it; the world has it there once it is let go
  const [x, y] = [0.85 * Math.cos(Math.PI / 3) + 0.2 * Math.sin(Math.PI / 3), 0.85 * Math.sin(Math.PI / 3) - 0.1];
  await dragOver(page, [x, 2 + y], [x + 1, 2 + y]);
  await expect.poll(() => doors.now.objects.handle.position).not.toEqual([0.35, -0.2, 0]);
  const [hx, hy, hz] = doors.now.objects.handle.position;
  expect(hx).toBeGreaterThan(0.5); // dragged +1 m along world X, leaf rotated +60° -> +cos(60°) in leaf X
  expect(hy).toBeLessThan(-0.7); // and -sin(60°) in leaf Y
  expect(hz).toBeCloseTo(0, 3);
  await caughtUp(page, host);
  expect(doors.now.objects.tag).toEqual({ box: [0.3, 0.2, 0.1], position: [0, -0.3, 0], yaw: 30, parent: "handle" });
  const inWorld = async () => (await doors.ctl.request("status")).objects?.handle?.position; // built again
  await expect.poll(inWorld).toEqual(doors.now.objects.handle.position);
  expect(doors.told).toEqual([]);
});

const DESK = `# the lab
fw_world: 1
name: lab
objects:
  floor: { box: [8, 8, 0.1], position: [0, 0, -0.05] }
  desk: { box: [2, 1, 0.8], position: [0, 0, 0.4] } # by the window
  screen: { box: [0.5, 0.25, 0.5], position: [0, 0], parent: desk }
  crate: { box: [1, 1, 1], position: [-3, 2, 0.5] }
layout:
  row: { grid: { object: { box: [0.5, 0.5, 0.5], position: [0, 0, 0.25] }, origin: [0, 0], count: [2, 1], step: [1, 0] }, position: [2, 2] }
robots:
  r1: { robot: rover, position: [0, -3, 0], yaw: 0 }
`;

test.describe("a desk with a screen in its frame", () => {
  let desks: TestWorld;
  let host: PageServer;
  test.beforeEach(async ({ page, makeWorld, show }) => {
    desks = makeWorld(DESK);
    const other = desks.editor();
    host = await show(new PageServer(() => other.open()));
    await expect(page.locator("#hudCounts")).toHaveText("4 objects · 1 robot");
  });
  test.afterEach(() => expect(desks.told).toEqual([]));
  const line = (name: string) => desks.yaml.split("\n").find((text) => text.startsWith(`  ${name}:`));
  const changes = () => {
    const before = DESK.split("\n");
    return desks.yaml.split("\n").filter((text) => !before.includes(text));
  };

  test("the screen goes with the desk, and with Ctrl or by the switch it stays", async ({ page }) => {
    await dragOver(page, [-0.75, 0], [-0.25, 1]);
    await expect.poll(changes).toEqual(["  desk: { box: [2, 1, 0.8], position: [0.5, 1, 0.4] } # by the window"]);
    await caughtUp(page, host);
    await dragOver(page, [-0.25, 1], [-0.75, 0], "Control");
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, 0, 0.4]);
    expect(line("screen")).toContain("position: [0.5, 1, 0.65], parent: desk"); // where it was, beside the desk now
    await caughtUp(page, host);
    await page.locator("#btnUndo").click();
    await caughtUp(page, host);
    await page.locator("#btnUndo").click();
    await expect.poll(() => desks.yaml).toBe(DESK);
    await caughtUp(page, host);
    await page.locator("#btnFollow").click();
    await dragOver(page, [-0.75, 0], [-0.75, 0.25]);
    await expect.poll(() => line("screen")).toContain("position: [0, -0.25], parent: desk");
    await caughtUp(page, host);
    await page.reload(); // the switch is as it was left
    await expect(page.locator("#btnFollow")).toHaveAttribute("aria-pressed", "false");
  });

  test("what it goes with is chosen in the inspector, and everything stays where it is", async ({ page }) => {
    await select(page, -3, 2);
    const parent = page.getByLabel("Parent: what it goes with");
    await expect(page.locator("#btnDetach")).toBeDisabled();
    expect(await parent.locator("option").allTextContents()).toEqual(["none (the world)", "floor", "desk", "screen", "row"]); // prettier-ignore
    await parent.selectOption("screen");
    await expect
      .poll(() => line("crate"))
      .toBe("  crate: { box: [1, 1, 1], position: [-3, 2, -0.55], parent: screen }");
    await caughtUp(page, host);
    await expect(field(page, "Position Z (m)")).toHaveValue("-0.55"); // as world.yaml has it: in the screen's frame
    await select(page, -0.75, 0);
    await expect(inspector(page)).toContainText("In its frame: screen");
    expect(await parent.locator("option").allTextContents()).toEqual(["none (the world)", "floor", "row"]); // not what goes with it
    await dragOver(page, [-0.75, 0], [-0.75, 1]); // and with the screen the crate goes
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, 1, 0.4]);
    await caughtUp(page, host);
    await select(page, -3, 3);
    await expect(inspector(page)).toContainText("Object · crate");
    await page.locator("#btnDetach").click();
    await expect.poll(() => line("crate")).toBe("  crate: { box: [1, 1, 1], position: [-3, 3, 0.5] }");
  });

  test("locked: every drag moves the view, and a click still selects", async ({ page }) => {
    const seen = async (x: number, y: number) => {
      await page.mouse.move(...(await at(page, x, y)));
      return page.locator("#hudCursor").textContent();
    };
    await page.keyboard.press("l");
    await expect(page.locator("#btnLock")).toHaveAttribute("aria-pressed", "true");
    await dragOver(page, [-0.75, 0], [0.25, 0.5]);
    await expect(inspector(page)).toContainText("Select something");
    expect(await seen(0.25, 0.5)).toBe("x -0.75  y 0.00"); // what was under the pointer went with it
    await page.locator("#btnResetView").click();
    await select(page, -0.75, 0);
    await expect(inspector(page)).toContainText("Object · desk");
    await dragOver(page, [1, 0], [2, 0]); // the desk's side: no handle now
    expect(await seen(0, 0)).toBe("x -1.00  y 0.00");
    await page.locator("#btnLock").click();
    await page.locator("#btnResetView").click();
    expect(desks.yaml).toBe(DESK);
    await dragOver(page, [-0.75, 0], [-0.75, 1]);
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, 1, 0.4]);
  });

  test("the right button always moves the view, whatever is under it, and opens no menu", async ({ page }) => {
    await page.evaluate(() => {
      const own = window as unknown as { menus: number };
      own.menus = 0;
      window.addEventListener("contextmenu", (ev) => (own.menus += ev.defaultPrevented ? 0 : 1));
    });
    for (const mode of ["#mode2d", "#mode3d", "#mode2d"]) {
      await page.locator(mode).click();
      await drag(page, await at(page, -0.75, 0), await at(page, 0.25, 0), "right");
    }
    await page.mouse.move(...(await at(page, 0, 0)));
    await expect(page.locator("#hudCursor")).toHaveText("x -2.00  y 0.00");
    expect(await page.evaluate(() => (window as unknown as { menus: number }).menus)).toBe(0);
    expect(desks.yaml).toBe(DESK);
  });

  test("a locked thing is left alone by the mouse; what stands on it is not", async ({ page }) => {
    await select(page, 3, -3);
    await expect(inspector(page)).toContainText("Object · floor"); // though all else stands on it
    await page.getByLabel("Locked").check();
    await expect.poll(changes).toEqual(["  floor: { box: [8, 8, 0.1], position: [0, 0, -0.05], locked: true }"]);
    await caughtUp(page, host);
    await expect(page.getByLabel("Locked")).toBeChecked();
    await dragOver(page, [3, -3], [2, -2]); // the view
    await page.locator("#btnResetView").click();
    await select(page, 3, -3);
    await expect(inspector(page)).toContainText("Select something");
    await dragOver(page, [-0.75, 0], [-0.75, 1]);
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, 1, 0.4]);
    await caughtUp(page, host);
    await page.keyboard.press("Escape");
    await inspector(page).getByRole("button", { name: "floor" }).click(); // in the list of what is locked
    await expect.poll(() => line("floor")).toBe("  floor: { box: [8, 8, 0.1], position: [0, 0, -0.05] }");
    await caughtUp(page, host);
    await select(page, 3, -3);
    await expect(inspector(page)).toContainText("Object · floor");
  });

  test("all in a box are selected, and go, turn, are copied and are deleted together", async ({ page }) => {
    await dragOver(page, [-3.75, -1], [1.25, 2.75], "Shift"); // the floor and the row reach further
    await expect(inspector(page)).toContainText("3 selected");
    await expect(inspector(page).locator("[data-one]")).toHaveText(["deskObject", "screenObject", "crateObject"]);
    await dragOver(page, [-3, 2], [-2, 1]);
    await expect.poll(() => desks.now.objects.crate.position).toEqual([-2, 1, 0.5]);
    expect(desks.now.objects.desk.position).toEqual([1, -1, 0.4]);
    expect(line("screen")).toContain("position: [0, 0], parent: desk");
    await caughtUp(page, host);
    // their box is now 4.5 x 3 m about (-0.25, 0): its handle is 24 px beside that
    await dragOver(page, [2 + 0.5, 0], [-0.25, 2.75]);
    await expect.poll(() => desks.now.objects.crate).toMatchObject({ position: [-1.25, -1.75, 0.5], yaw: 90 });
    expect(desks.now.objects.desk).toMatchObject({ position: [0.75, 1.25, 0.4], yaw: 90 });
    await caughtUp(page, host);
    await page.keyboard.press("d");
    await expect.poll(() => Object.keys(desks.now.objects)).toEqual(["floor", "desk", "screen", "crate", "desk_1", "screen_1", "crate_1"]); // prettier-ignore
    await expect(inspector(page)).toContainText("2 selected"); // the desk's copy has its screen's
    await page.keyboard.press("Delete");
    await expect.poll(() => Object.keys(desks.now.objects)).toEqual(["floor", "desk", "screen", "crate", "screen_1"]);
  });

  test("with Shift one more is selected or one less, and a click on one of them leaves that", async ({ page }) => {
    const chosen = inspector(page).locator("[data-one]");
    await select(page, -0.75, 0);
    await page.keyboard.down("Shift");
    await select(page, -3, 2);
    await select(page, 2, 2); // of the row
    await select(page, 0, -3);
    await expect(chosen).toHaveText(["deskObject", "crateObject", "rowLayout", "r1Robot"]);
    await select(page, -3, 2);
    await page.keyboard.up("Shift");
    await expect(chosen).toHaveText(["deskObject", "rowLayout", "r1Robot"]);
    await dragOver(page, [0, -3], [0, -2]); // by the robot
    await expect.poll(() => desks.now.robots.r1.position).toEqual([0, -2, 0]);
    expect([desks.now.objects.desk.position, line("row")]).toEqual([
      [0, 1, 0.4],
      DESK.split("\n")
        .find((text) => text.startsWith("  row:"))!
        .replace("[2, 2] }", "[2, 3] }"),
    ]);
    await caughtUp(page, host);
    await select(page, 2, 3);
    await expect(inspector(page)).toContainText("Layout · row");
  });

  test("a side is pulled on the grid while the other one stays, and Escape gives up", async ({ page }) => {
    await select(page, -0.75, 0);
    await dragOver(page, [1, 0], [1.6, 0.2]);
    await expect.poll(() => line("desk")).toContain("box: [2.5, 1, 0.8], position: [0.25, 0, 0.4]");
    expect(line("screen")).toContain("position: [-0.25, 0], parent: desk"); // it stays where it is
    await caughtUp(page, host);
    await dragOver(page, [-1, -0.5], [-0.5, -1]); // a corner: both
    await expect.poll(() => line("desk")).toContain("box: [2, 1.5, 0.8], position: [0.5, -0.25, 0.4]");
    await caughtUp(page, host);
    const now = desks.yaml;
    const before = await picture(page);
    await page.mouse.move(...(await at(page, 1.5, -0.25)));
    await page.mouse.down();
    await page.mouse.move(...(await at(page, 3, 1)), { steps: 4 });
    expect(await picture(page)).not.toBe(before);
    await page.keyboard.press("Escape");
    await page.mouse.move(...(await at(page, 2, 0)));
    await page.mouse.up();
    await page.mouse.move(...(await at(page, -0.5, -1)));
    expect(await picture(page)).toBe(before);
    await page.keyboard.press("Escape");
    await expect(inspector(page)).toContainText("Select something");
    expect(desks.yaml).toBe(now);
  });

  test("a paused world shows all that goes along, and puts back what stays after all", async ({ page }, info) => {
    test.skip(mockProblem !== undefined, mockProblem);
    await desks.start(freePort(info.parallelIndex));
    await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
    const inWorld = async (name: string) => (await desks.ctl.request("status")).objects?.[name]?.position;
    const go = async (x: number, y: number) => page.mouse.move(...(await at(page, x, y)), { steps: 5 });
    await go(-0.75, 0);
    await page.mouse.down();
    await go(-0.75, 1);
    await expect.poll(() => inWorld("screen")).toEqual([0, 1, 1.05]);
    expect(await inWorld("desk")).toEqual([0, 1, 0.4]);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(() => inWorld("screen")).toEqual([0, 0, 1.05]);
    await expect.poll(() => inWorld("desk")).toEqual([0, 0, 0.4]);
    await go(-0.75, 0);
    await page.mouse.down();
    await go(-0.75, 1);
    await expect.poll(() => inWorld("screen")).toEqual([0, 1, 1.05]);
    await page.keyboard.down("Control");
    await page.mouse.up(); // before the world could have been shown that
    await page.keyboard.up("Control");
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, 1, 0.4]);
    await caughtUp(page, host);
    await expect.poll(() => inWorld("screen")).toEqual([0, 0, 1.05]);
    expect(await inWorld("desk")).toEqual([0, 1, 0.4]);
    await page.locator("#btnUndo").click();
    await expect.poll(() => inWorld("desk")).toEqual([0, 0, 0.4]);
    expect(await inWorld("screen")).toEqual([0, 0, 1.05]);
  });

  test("a row is moved and turned like all else, and put in another frame", async ({ page }) => {
    await dragOver(page, [2, 2], [1, 3]);
    await expect.poll(() => line("row")).toContain("step: [1, 0] }, position: [1, 3] }");
    await caughtUp(page, host);
    await field(page, "Yaw (°)").first().fill("90"); // the second is each one's
    await page.locator("#btnApply").click();
    await expect.poll(() => line("row")).toContain("position: [1, 3], yaw: 90 }");
    await caughtUp(page, host);
    await page.locator("#selParent").selectOption("desk");
    await expect.poll(() => line("row")).toContain("position: [1, 3], yaw: 90, parent: desk }");
    await caughtUp(page, host);
    await dragOver(page, [-0.75, 0], [-0.75, -1]);
    await expect.poll(() => desks.now.objects.desk.position).toEqual([0, -1, 0.4]);
    await caughtUp(page, host);
    await select(page, 1, 3); // the second of them, where the first was
    await expect(inspector(page)).toContainText("Layout · row");
  });
});

const HOUSE = `fw_world: 1
name: house
objects:
  wall:
    box: [4, 0.2, 2.5] # to the yard
    position: [0, 2, 1.25]
    openings: { door: { at: [-1, -0.2], size: [1, 2.1] }, window: { at: [1, 0.2], size: [1, 1] } } # two
  leaf: { box: [1, 0.1, 2], position: [0, 0, 0], parent: wall/door, joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 90] } }
  sign: { box: [0.4, 0.4, 0.2], position: [1.75, -0.5, 0], parent: wall }
  table: { position: [3, 0, 0], yaw: 90, group: { top: { box: [1, 1.5, 0.1], position: [0, 0, 0.7] }, leg: { box: [0.25, 0.25, 0.65], position: [0.25, 0, 0.325] } } }
layout:
  hall: { room: { size: [4, 3], doors: [{ wall: s, at: 0, width: 1 }] }, position: [-3, -2] }
  fence: { along: { object: { box: [1, 0.1, 1] }, path: [[0, 0], [3, 0], [3, 2]], stretch: true }, position: [1, -3] }
robots: {}
`;

test.describe("a house", () => {
  let houses: TestWorld;
  let host: PageServer;
  test.beforeEach(async ({ page, makeWorld, show }) => {
    houses = makeWorld(HOUSE);
    const other = houses.editor();
    host = await show(new PageServer(() => other.open()));
    await expect(page.locator("#hudCounts")).toHaveText("4 objects · 0 robots");
  });
  test.afterEach(() => expect(houses.told).toEqual([]));
  const wall = () => houses.now.objects.wall;
  const hall = () => (houses.now.layout!.hall as { room: RoomSpec }).room;
  const fence = () => (houses.now.layout!.fence as { along: AlongSpec }).along;
  const undo = async (page: Page) => {
    await caughtUp(page, host);
    await page.locator("#btnUndo").click();
    await expect.poll(() => houses.yaml).toBe(HOUSE);
    await caughtUp(page, host);
  };

  test("a door is pulled along its wall, and wider; what hangs in it goes with it, or stays", async ({ page }) => {
    await select(page, 0, 2);
    await page.mouse.move(...(await at(page, -1, 2)));
    await expect(page.locator("#plan")).toHaveAttribute("title", "Opening door: where it is");
    const before = await picture(page);
    await dragOver(page, [-1, 2], [-0.5, 2.6]);
    await expect.poll(() => wall().openings?.door).toEqual({ at: [-0.5, -0.2], size: [1, 2.1] });
    expect(houses.now.objects.leaf).toMatchObject({ position: [0, 0, 0], parent: "wall/door" });
    expect(houses.yaml).toContain("# to the yard\n");
    expect(houses.yaml).toContain("# two\n");
    await undo(page);
    await page.mouse.move(...(await at(page, -1, 2)));
    expect(await picture(page)).toBe(before);
    await dragOver(page, [-1, 2], [-0.5, 2], "Control");
    await expect.poll(() => houses.now.objects.leaf.position).toEqual([-0.5, 0, 0]); // where it was in the world
    await undo(page);
    await dragOver(page, [-0.5, 2], [-0.25, 2]); // its edge
    await expect.poll(() => wall().openings?.door).toEqual({ at: [-0.875, -0.2], size: [1.25, 2.1] });
    await undo(page);
    // the end of the wall: what is in it stays where it is, and what stands in the wall's own frame does too
    await dragOver(page, [2, 2], [3, 2]);
    await expect.poll(() => wall()).toMatchObject({ box: [5, 0.2, 2.5], position: [0.5, 2, 1.25] });
    expect(wall().openings).toEqual({ door: { at: [-1.5, -0.2], size: [1, 2.1] }, window: { at: [0.5, 0.2], size: [1, 1] } }); // prettier-ignore
    expect(houses.now.objects.sign.position).toEqual([1.25, -0.5, 0]);
    await undo(page);
  });

  test("the grips of a joint: where it starts, how far it goes, and what it turns about", async ({ page }) => {
    await select(page, -1.2, 2.02);
    await expect(inspector(page)).toContainText("Object · leaf");
    const joint = () => houses.now.objects.leaf.joint;
    // round (-1.5, 2), 16 px and 32 px beyond the leaf
    const [start, end] = [-0.5 + 16 / PPM, 1 + 32 / PPM];
    await page.mouse.move(...(await at(page, start, 2)));
    await expect(page.locator("#plan")).toHaveAttribute("title", "Where it starts");
    await dragOver(page, [start, 2], [-0.75, 3]); // 3 along and 4 up: 53.1 degrees
    await expect.poll(() => joint()?.start).toBe(53);
    await undo(page);
    await dragOver(page, [start, 2], [-2, 4], "Shift"); // 104 degrees: as far as it goes
    await expect.poll(() => joint()?.start).toBe(90);
    await undo(page);
    await dragOver(page, [-1.5, 2 + end], [-1.5 - 1.5, 3.5]); // the end of its range: half a right angle more
    await expect.poll(() => joint()?.range).toEqual([0, 135]);
    await undo(page);
    await dragOver(page, [-1.5, 2], [-0.52, 2]); // its pivot to the other side, which it is next to
    await expect.poll(() => joint()?.at).toEqual([0.5, 0, 0]);
    await undo(page);
  });

  test("a room is pulled larger and keeps its doors, gets one more and loses one", async ({ page }) => {
    await select(page, -3, -0.45);
    await expect(inspector(page)).toContainText("Layout · hall");
    await dragOver(page, [-1 + 0.1, -2], [0.1, -2]); // its east side
    await expect.poll(() => hall().size).toEqual([5, 3]);
    expect(houses.now.layout!.hall.position?.slice(0, 2)).toEqual([-2.5, -2]);
    expect(hall().doors).toMatchObject([{ wall: "s", at: -0.5, width: 1 }]);
    await undo(page);
    await inspector(page).getByRole("button", { name: "Add a door" }).click();
    await expect.poll(() => hall().doors.length).toBe(2);
    await caughtUp(page, host);
    const [, added] = hall().doors;
    expect(added).toEqual({ wall: "n", at: 0, width: 0.9, height: 2.1 });
    await expect(inspector(page).getByRole("group", { name: "Door 2" }).getByLabel("Width (m)")).toHaveValue("");
    await inspector(page).getByRole("group", { name: "Door 2" }).getByLabel("Width (m)").fill("1.5");
    await inspector(page).getByRole("button", { name: "Take away door 1" }).click(); // and what was typed is written
    await expect.poll(() => hall().doors).toEqual([{ wall: "n", at: 0, width: 1.5, height: 2.1 }]);
    await caughtUp(page, host);
    await expect(inspector(page).getByRole("group", { name: "Door 1" }).getByLabel("Width (m)")).toHaveValue("1.5");
    await page.locator("#btnUndo").click();
    await undo(page);
  });

  test("walls along a path: a point is pulled, one more made, and an opening cut", async ({ page }) => {
    await select(page, 1.5, -3);
    await expect(inspector(page)).toContainText("Layout · fence");
    await dragOver(page, [4, -1], [4, 0]);
    await expect.poll(() => fence().path).toEqual([[0, 0], [3, 0], [3, 3]]); // prettier-ignore
    await undo(page);
    await dragOver(page, [2.5, -3], [2.5, -2]); // between the first two: one more
    await expect.poll(() => fence().path).toEqual([[0, 0], [1.5, 1], [3, 0], [3, 2]]); // prettier-ignore
    await undo(page);
    await inspector(page).getByText("Openings (0)", { exact: true }).first().click();
    await inspector(page).getByRole("button", { name: "Add an opening" }).first().click();
    await expect.poll(() => Object.keys(fence().openings ?? {})).toEqual(["opening_1"]);
    await caughtUp(page, host);
    await page.locator("#btnUndo").click();
    await expect.poll(() => houses.yaml).toBe(HOUSE);
    await caughtUp(page, host);
    await field(page, "Closed: back to the first point").check();
    await field(page, "Closed: back to the first point").press("Enter"); // as Apply
    await expect.poll(() => fence().closed).toBe(true);
    await undo(page);
  });

  test("a value that is left out is grey: there to go on from, and left out again when it is emptied", async ({
    page,
  }) => {
    await select(page, 0, 2);
    const yaw = field(page, "Yaw (°)");
    await expect(yaw).toHaveValue("");
    await expect(yaw).toHaveAttribute("placeholder", "0");
    await yaw.focus();
    await expect(yaw).toHaveValue("0");
    await yaw.press("ArrowUp");
    await expect(yaw).toHaveValue("5");
    await yaw.press("Enter");
    await expect.poll(() => wall().yaw).toBe(5);
    await caughtUp(page, host);
    await field(page, "Yaw (°)").fill("");
    await field(page, "Yaw (°)").press("Tab");
    await page.locator("#btnApply").click();
    await expect.poll(() => houses.yaml).toBe(HOUSE);
    await caughtUp(page, host);
    await field(page, "Rotation X (°)").focus(); // looked at, and left as it was
    await field(page, "Rotation Y (°)").focus();
    await expect(field(page, "Rotation X (°)")).toHaveValue("");
    // a height that is emptied is worked out: the wall stands on the floor
    await field(page, "Position Z (m)").fill("");
    await page.locator("#btnApply").click();
    await expect.poll(() => houses.yaml).toContain("position: [0, 2]\n");
    await caughtUp(page, host);
    await expect(field(page, "Position Z (m)")).toHaveValue("");
    await expect(field(page, "Position Z (m)")).toHaveAttribute("placeholder", "1.25");
    await field(page, "Position Z (m)").focus(); // from what it is
    await page.keyboard.press("ArrowUp");
    await page.locator("#btnApply").click();
    await expect.poll(() => wall().position).toEqual([0, 2, 1.3]);
    await caughtUp(page, host);
    // half of what goes together is nothing
    await field(page, "Box size Y (m)").fill("");
    await page.locator("#btnApply").click();
    await expect
      .poll(() => houses.told.splice(0))
      .toEqual([expect.stringMatching(/^error: .*objects\.wall\.box must be/)]);
  });

  test("openings have names: called otherwise what hangs in them does so still, and no two are the same", async ({
    page,
  }) => {
    await select(page, 0, 2);
    const name = inspector(page).getByLabel("Name of opening door");
    await name.fill("window");
    await name.press("Enter");
    const wrong = () => name.evaluate((el: HTMLInputElement) => el.validationMessage);
    expect(await wrong()).toContain("another opening of this name");
    for (const none of ["Front door", ""]) {
      await name.fill(none);
      await name.press("Enter");
      expect(await wrong()).toContain("uses only a-z");
    }
    expect(houses.yaml).toBe(HOUSE);
    await name.fill("entrance");
    expect(await wrong()).toBe("");
    await name.press("Enter");
    await expect.poll(() => Object.keys(wall().openings ?? {})).toEqual(["entrance", "window"]);
    expect(houses.now.objects.leaf).toMatchObject({ position: [0, 0, 0], parent: "wall/entrance" });
    await undo(page);
    await inspector(page).getByRole("button", { name: "Take away opening door" }).click();
    await expect.poll(() => Object.keys(wall().openings ?? {})).toEqual(["window"]);
    expect(houses.now.objects.leaf).toMatchObject({ position: [-1, 0, -0.2], parent: "wall" });
    await undo(page);
    await inspector(page).getByText("Openings (2)").click(); // shut, and so it is for the next one with openings
    await expect(name).toBeHidden();
    await select(page, 0, 0);
    await select(page, 0, 2);
    await expect(inspector(page).getByText("Openings (2)")).toBeVisible();
    await expect(name).toBeHidden();
  });

  test("a part has its own numbers and grips", async ({ page }) => {
    const table = () => houses.now.objects.table;
    await select(page, 2.5, 0.25);
    await expect(inspector(page)).toContainText("Object · table");
    await inspector(page).getByRole("button", { name: "top" }).click();
    await expect(inspector(page)).toContainText("Part · top");
    await expect(page.locator("#selParent")).toHaveCount(0);
    await field(page, "Box size X (m)").fill("1.5");
    await page.locator("#btnApply").click();
    await expect.poll(() => table().group?.top.box).toEqual([1.5, 1.5, 0.1]);
    await expect(inspector(page)).toContainText("Part · top"); // still
    await undo(page);
    await dragOver(page, [3, 0.5], [3, 1]); // the side along its x, which is the world's y
    await expect.poll(() => table().group?.top).toMatchObject({ box: [1.5, 1.5, 0.1], position: [0.25, 0, 0.7] });
    expect(table()).toMatchObject({ position: [3, 0, 0], yaw: 90 });
    await undo(page);
    await inspector(page).getByRole("button", { name: "leg" }).click();
    await dragOver(page, [3, 0.25], [2.5, 0.25]); // its middle
    await expect.poll(() => table().group?.leg.position).toEqual([0.25, 0.5, 0.325]);
    await undo(page);
    await dragOver(page, [2.5, -0.25], [2.5, 0.75]); // beside its grips the whole thing goes
    await expect.poll(() => table().position).toEqual([3, 1, 0]);
    await undo(page);
  });

  test("one of the palette's rooms and walls is there with a click, and pulled", async ({ page }) => {
    await page.locator("#btnResetView").click();
    const palette = page.locator("#primPalette .palette-item");
    await palette.filter({ hasText: "Walls" }).click();
    await expect(inspector(page)).toContainText("Layout · walls");
    await palette.filter({ hasText: "Room" }).click();
    await expect(inspector(page)).toContainText("Layout · room");
    expect(Object.keys(houses.now.layout!)).toEqual(["hall", "fence", "walls", "room"]);
    await caughtUp(page, host);
    await dragOver(page, [2.1, 0], [3.1, 0]);
    await expect.poll(() => houses.now.layout!.room).toMatchObject({ room: { size: [5, 3] }, position: [0.5, 0, 0] });
  });
});

const STUDIO = `# the lab
fw_world: 1
name: lab
objects:
  cart: { box: [1, 1, 1], position: [3, 3, 0.5], static: false }
robots:
  r1: { robot: rover, position: [0, -2, 0], yaw: 90 }
views:
  front: { position: [-3, 0, 2], look_at: [0, 0, 0.5] } # the first one
  behind: { follow: r1, offset: [-2, 0, 1], look_at: [1, 0, 0] }
  top: { position: [3, 0, 5], look_at: [3, 0, 0] }
`;

test.describe("a studio with cameras", () => {
  let studio: TestWorld;
  let host: PageServer;
  test.beforeEach(async ({ page, makeWorld, show }) => {
    studio = makeWorld(STUDIO);
    const other = studio.editor();
    host = await show(new PageServer(() => other.open()));
    await expect(page.locator("#hudCounts")).toHaveText("1 object · 1 robot · 3 views");
  });
  test.afterEach(() => expect(studio.told).toEqual([]));
  const line = (name: string) => studio.yaml.split("\n").find((text) => text.startsWith(`  ${name}:`));
  const undo = async (page: Page) => {
    await caughtUp(page, host);
    await page.locator("#btnUndo").click();
    await expect.poll(() => studio.yaml).toBe(STUDIO);
    await caughtUp(page, host);
  };

  test("a view is pulled by where it is, by what it looks at, or whole, and is turned like all else", async ({
    page,
  }) => {
    await dragOver(page, [-3, 0], [-3, 1]); // not selected before
    await expect
      .poll(() => line("front"))
      .toBe("  front: { position: [-3, 1, 2], look_at: [0, 0, 0.5] } # the first one");
    await expect(inspector(page)).toContainText("View · front");
    await undo(page);
    await drawn(page);
    await page.mouse.move(...(await at(page, 0, 0)));
    await expect(page.locator("#plan")).toHaveAttribute("title", "What it looks at");
    await dragOver(page, [0, 0], [0.1, 0.9]);
    await expect.poll(() => line("front")).toContain("position: [-3, 0, 2], look_at: [0, 1, 0.5] }"); // on the grid
    await undo(page);
    await dragOver(page, [-1.5, 0], [-1, 1]); // between the two
    await expect.poll(() => line("front")).toContain("position: [-2.5, 1, 2], look_at: [0.5, 1, 0.5] }");
    await undo(page);
    await dragOver(page, [-3 + 0.75, 0], [-3, 1]); // 24 px beside its sign, which goes 12 px from its middle
    await expect.poll(() => line("front")).toContain("position: [-3, 0, 2], look_at: [-3, 3, 0.5] }");
    await undo(page);
    // straight down it stays so: its two points are one from above; and what it turns is its picture
    await dragOver(page, [3, 0], [3, 1]);
    await expect.poll(() => line("top")).toBe("  top: { position: [3, 1, 5], look_at: [3, 1, 0] }");
    await undo(page);
    await dragOver(page, [3.75, 0], [3, 1]);
    await expect.poll(() => line("top")).toBe("  top: { position: [3, 0, 5], look_at: [3, 0, 0], up: [0, 1, 0] }");
    await caughtUp(page, host);
    await expect(field(page, "Yaw (°)")).toHaveValue("90");
    await dragOver(page, [3, 0.75], [4, 0]);
    await expect.poll(() => studio.yaml).toBe(STUDIO); // up is as it is by itself
  });

  test("a view that follows a robot is in its frame: they go together, or not, and it stays where it is", async ({
    page,
  }) => {
    await dragOver(page, [0, -2], [1, -2]);
    await expect.poll(() => line("r1")).toContain("position: [1, -2, 0]");
    expect(line("behind")).toBe("  behind: { follow: r1, offset: [-2, 0, 1], look_at: [1, 0, 0] }");
    await caughtUp(page, host);
    await expect(inspector(page)).toContainText("In its frame: behind");
    await undo(page);
    await dragOver(page, [0, -2], [1, -2], "Control");
    await expect.poll(() => line("behind")).toContain("offset: [-2, 1, 1], look_at: [1, 1, 0]");
    await undo(page);
    await select(page, 0, -4);
    await expect(inspector(page)).toContainText("View · behind");
    const parent = page.getByLabel("Parent: what it goes with");
    expect(await parent.locator("option").allTextContents()).toEqual(["none (the world)", "cart", "robot r1"]);
    await expect(parent).toHaveValue("robot r1");
    await page.locator("#btnDetach").click();
    const alone = "  behind: { position: [0, -4, 1], look_at: [0, -1, 0] }";
    await expect.poll(() => line("behind")).toBe(alone);
    await caughtUp(page, host);
    await parent.selectOption("cart"); // which goes, and the view with it
    await expect
      .poll(() => line("behind"))
      .toBe("  behind: { position: [-3, -7, 0.5], look_at: [-3, -4, -0.5], parent: cart }");
    await caughtUp(page, host);
    await parent.selectOption("robot r1");
    await expect.poll(() => line("behind")).toContain("follow: r1, mode: yaw, offset: [-2, 0, 1], look_at: [1, 0, 0]");
    await caughtUp(page, host);
    // no other kind of thing goes with a robot, and what follows one that is taken away stays where it is
    await select(page, 3, 3);
    expect(await parent.locator("option").allTextContents()).toEqual(["none (the world)"]);
    await select(page, 0, -2);
    await page.keyboard.press("Delete");
    await expect.poll(() => line("behind")).toBe(alone);
    await expect(page.locator("#hudCounts")).toHaveText("1 object · 0 robots · 3 views");
  });

  test("its fields: what it looks at and its angles say the same, and a new one comes from the palette", async ({
    page,
  }) => {
    await select(page, -3, 0);
    await expect(field(page, "Up (°)")).toHaveValue("-26.57");
    await field(page, "Looks at Z (m)").fill("2");
    await expect(field(page, "Up (°)")).toHaveValue("0");
    await field(page, "Yaw (°)").fill("90");
    await expect(field(page, "Looks at X (m)")).toHaveValue("-3");
    await expect(field(page, "Looks at Y (m)")).toHaveValue("3");
    await field(page, "Roll (°)").fill("90"); // its left is up now
    await field(page, "Field of view (°)").fill("50");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => line("front"))
      .toBe("  front: { position: [-3, 0, 2], look_at: [-3, 3, 2], fov: 50, up: [1, 0, 0] } # the first one");
    await undo(page);
    await field(page, "Free: the mouse moves it in its panel").check();
    await page.locator("#btnApply").click();
    await expect.poll(() => line("front")).toContain("look_at: [0, 0, 0.5], free: true }");
    await caughtUp(page, host);
    await page.getByLabel("Locked").check();
    await expect.poll(() => line("front")).toContain("free: true, locked: true }");
    await caughtUp(page, host);
    await dragOver(page, [-3, 0], [-3, 1]); // it is locked: the view of the plan goes
    await page.locator("#btnResetView").click();
    expect(line("front")).toContain("position: [-3, 0, 2]");
    await page.locator("#primPalette .palette-item").filter({ hasText: "View" }).click();
    await expect(inspector(page)).toContainText("View · view");
    await expect.poll(() => line("view")).toBe("  view: { position: [0, 0, 1.6], look_at: [3, 0, 0.8], fov: 70 }");
    await expect(page.locator("#hudCounts")).toHaveText("1 object · 1 robot · 4 views");
    await page.keyboard.press("d");
    await expect(inspector(page)).toContainText("View · view_1");
    expect(studio.now.views.view_1).toMatchObject({ position: [0.5, 0.5, 1.6], look_at: [3.5, 0.5, 0.8] });
  });
});

test("a long list of assets scrolls and leaves the search above it its height", async ({ page, makeWorld, show }) => {
  const many = makeWorld(TWO_BOXES, true);
  const library = path.join(many.folder, "libraries", "fixlib", "assets");
  fs.writeFileSync(path.join(library, "crate", "thumbnail.png"), png([0, 0, 200]));
  for (let i = 0; i < 40; i++)
    fs.cpSync(path.join(library, "crate"), path.join(library, `crate${i}`), { recursive: true });
  const other = many.editor();
  const host = await show(new PageServer(() => other.open()));
  await expect(page.locator('#assetList [data-ref^="fixlib/crate"]')).toHaveCount(41);
  const pictures = page.locator("#assetList img");
  await expect.poll(() => pictures.count()).toBeGreaterThan(5);
  await caughtUp(page, host);
  expect(await pictures.count()).toBeLessThan(30); // those in sight, and a few more
  await page.locator('[data-ref="fixlib/crate9"]').scrollIntoViewIfNeeded();
  await expect(page.locator('[data-ref="fixlib/crate9"] img')).toBeVisible();
  expect((await page.locator("#assetSearch").boundingBox())!.height).toBeGreaterThanOrEqual(28);
  await page.locator("#btnImportFile").scrollIntoViewIfNeeded();
  await expect(page.locator("#btnImportFile")).toBeInViewport();
});

test("assets are listed with their pictures, of a linked library too, which stay while the world is edited", async ({
  page,
  makeWorld,
  show,
}) => {
  const shop = makeWorld(TWO_BOXES, true);
  const libraries = path.join(shop.folder, "libraries");
  fs.renameSync(path.join(libraries, "fixlib"), path.join(shop.folder, "elsewhere"));
  fs.symlinkSync("../elsewhere", path.join(libraries, "fixlib"));
  const pictureOf = (id: string) => path.join(shop.folder, "elsewhere", "assets", id, "thumbnail.png");
  fs.writeFileSync(pictureOf("desk"), png([200, 0, 0]));
  fs.writeFileSync(pictureOf("road"), "no picture");
  const other = shop.editor();
  const host = await show(new PageServer(() => other.open()));
  const tile = (id: string) => page.locator("#assetList .palette-item").filter({ hasText: id }).locator(".picture");
  /** What colour it has, or that there is none. */
  const colorOf = (id: string) =>
    tile(id).evaluate((it) => {
      if (!(it instanceof HTMLImageElement)) return it.tagName;
      const context = new OffscreenCanvas(1, 1).getContext("2d")!;
      context.drawImage(it, 0, 0);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    });
  await expect.poll(() => colorOf("desk")).toEqual([200, 0, 0]);
  expect(await colorOf("crate")).toBe("svg");
  await expect
    .poll(() => shop.log.join("\n"))
    .toMatch(/fixlib\/road is shown as a box, for its picture cannot be read: ./);
  expect(await colorOf("road")).toBe("svg");

  const [canvas, desk] = [page.locator("#canvasWrap"), await tile("desk").elementHandle()];
  await tile("desk").dragTo(canvas); // with the picture the asset is held
  await expect(inspector(page)).toContainText("asset (fixlib/desk)");
  await page.locator("#assetSearch").fill("nothing");
  await expect(tile("desk")).toHaveCount(0);
  await page.locator("#assetSearch").fill("desk");
  await caughtUp(page, host);
  expect(await desk.evaluate((it) => it.isConnected)).toBe(true); // the same one again
  expect(host.of("wantFile").filter(({ kind }) => kind === "picture")).toHaveLength(2);

  fs.writeFileSync(pictureOf("desk"), png([0, 200, 0]));
  fs.utimesSync(pictureOf("desk"), 1, 1);
  other.reload();
  await expect.poll(() => colorOf("desk")).toEqual([0, 200, 0]);
  fs.rmSync(pictureOf("desk"));
  other.reload();
  await expect.poll(() => colorOf("desk")).toBe("svg");
});

test("a size that cannot be is refused with the reason, and world.yaml stays", async ({ page }) => {
  await select(page, -2, 0);
  await field(page, "Box size X (m)").fill("0");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.told.splice(0)).toEqual([expect.stringMatching(/^error: .*objects\.a.*box/)]);
  expect(world.yaml).toBe(TWO_BOXES);
  await expect(field(page, "Box size X (m)")).toHaveValue("0"); // still there, to be put right
  await field(page, "Box size X (m)").fill("0.5");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.a.box).toEqual([0.5, 1, 1]);
});

test("things are lined up, spaced out, repeated and put against what is beside them", async ({ page }) => {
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
  await expect(inspector(page)).toContainText("Layout · b");
  await caughtUp(page, server);
  await select(page, -2, 0);
  await page.locator("#btnBack").click();
  await expect.poll(() => world.now.objects.a).toMatchObject({ position: [0.99, 0, 0.5], yaw: -90 }); // b's side
  await caughtUp(page, server);
  await page.locator("#btnUndo").click();
  await page.locator("#btnUndo").click();
  await expect.poll(() => Object.keys(world.now.objects)).toEqual(["a", "b"]);
  await caughtUp(page, server);
  await select(page, 2, 0);
  await page.keyboard.press("Delete");
  await expect.poll(() => Object.keys(world.now.objects)).toEqual(["a"]);
  await caughtUp(page, server);
  await select(page, -2, 0);
  await page.locator("#btnBack").click();
  await expect.poll(() => world.told.splice(0)).toEqual([expect.stringMatching(/^info: .*nothing beside it/)]);
  // Align X, Space X, Space Y with 3 objects (previously untested despite the test title)
  await page.locator("#primPalette .palette-item").filter({ hasText: "Box" }).click();
  await expect.poll(() => Object.keys(world.now.objects)).toContain("box");
  await caughtUp(page, server);
  await page.locator("#primPalette .palette-item").filter({ hasText: "Box" }).click();
  await expect.poll(() => Object.keys(world.now.objects)).toContain("box_1");
  await caughtUp(page, server);
  await field(page, "Position X (m)").fill("4");
  await field(page, "Position Y (m)").fill("3");
  await page.locator("#btnApply").click();
  await expect.poll(() => world.now.objects.box_1.position?.slice(0, 2)).toEqual([4, 3]);
  await caughtUp(page, server);
  await select(page, -2, 0);
  await page.keyboard.down("Shift");
  await select(page, 0, 0);
  await select(page, 4, 3);
  await page.keyboard.up("Shift");
  await expect(inspector(page)).toContainText("3 selected");
  await page.getByRole("button", { name: "Space X" }).click();
  await expect.poll(() => world.now.objects.box.position?.[0]).toBeCloseTo(1, 3);
  await caughtUp(page, server);
  await page.getByRole("button", { name: "Space Y" }).click();
  await expect.poll(() => world.now.objects.box.position?.[1]).toBeCloseTo(1.5, 3);
  await caughtUp(page, server);
  await page.getByRole("button", { name: "Align X" }).click();
  await expect
    .poll(() => [world.now.objects.box.position?.[0], world.now.objects.box_1.position?.[0]])
    .toEqual([-2, -2]);
});

test("what is being typed stays when something else in world.yaml changes", async ({ page }) => {
  await select(page, -2, 0);
  await field(page, "Position X (m)").fill("-3");
  fs.writeFileSync(
    world.file,
    world.yaml.replace("position: [2, 1, 0.5]", "position: [2, 3, 0.5]").replace("r1:", "r2:"),
  );
  editor.reload(); // as the watcher of world.yaml does
  await expect.poll(() => server.panel?.of("snapshot").length).toBe(2);
  await expect(field(page, "Position X (m)")).toHaveValue("-3");
  await select(page, 2, 3); // the page has it: b is there now
  await expect(inspector(page)).toContainText("Object · b");
  await select(page, 0, -2);
  await expect(inspector(page)).toContainText("Robot · r2");
});

test("the view: 3D and back, zoom about the pointer, pan, and back to the start", async ({ page }) => {
  const flat = await picture(page);
  await page.locator("#mode3d").click();
  const solid = await picture(page);
  expect(solid).not.toBe(flat);
  await page.locator("#solid").evaluate(async (canvas: HTMLCanvasElement) => {
    const graphics = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
    const comes = (what: string) => new Promise((r) => canvas.addEventListener(what, r, { once: true }));
    const [lost, back] = [comes("webglcontextlost"), comes("webglcontextrestored")];
    graphics.loseContext(); // as when a laptop wakes up, or the graphics driver starts again
    await lost;
    setTimeout(() => graphics.restoreContext());
    await back;
  });
  expect((await picture(page)) === solid).toBe(true);
  await drag(page, await at(page, 1, 0), await at(page, 3, 1));
  expect(await picture(page)).not.toBe(solid);
  await page.locator("#btnResetView").click();
  expect((await picture(page)) === solid).toBe(true);
  await page.locator("#mode2d").click();
  await page.mouse.move(...(await at(page, 2, 1)));
  const cursor = page.locator("#hudCursor");
  await expect(cursor).toHaveText("x 2.00  y 1.00");
  await page.mouse.wheel(0, -300);
  await page.mouse.move(...(await at(page, 2, 1)), { steps: 2 });
  await expect(cursor).toHaveText("x 2.00  y 1.00"); // what is under the pointer stays there
  await drag(page, await at(page, -3, 3), await at(page, -2, 3));
  await page.mouse.move(...(await at(page, 0, 0)));
  await expect(cursor).not.toHaveText(/^x -?0.00 {2}y -?0.00$/); // pan actually shifted the viewport
  await page.locator("#btnResetView").click();
  await page.mouse.move(...(await at(page, 0, 0)));
  await expect(cursor).toHaveText(/^x -?0.00 {2}y -?0.00$/);
  expect(world.yaml).toBe(TWO_BOXES);
});

test("beside open side bars nothing is squeezed, cut off or covered", async ({ page }) => {
  await page.locator("#btnPauseToggle").evaluate((el) => (el.style.display = "")); // as while a world runs
  const parts = page.locator(".toolbar button, .toolbar select, #rtPill, .hud > span");
  const boxes = () =>
    parts.evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).map((r) => [r.x, r.y, r.width, r.height]));
  const wide = await boxes();
  for (const width of [1000, 900, 800, 700, 500]) {
    await page.setViewportSize({ width, height: 800 });
    const now = await boxes();
    const buttons = now.length - 3; // the notes on the canvas may take more lines
    expect(now.slice(0, buttons).map((b) => b.slice(2))).toEqual(wide.slice(0, buttons).map((b) => b.slice(2)));
    expect(now.slice(0, buttons).filter(([x, , w]) => x < 0 || x + w > width)).toEqual([]);
    const across = now.flatMap(([x, y, w, h], i) =>
      now.slice(i + 1).filter(([x2, y2, w2, h2]) => x < x2 + w2 - 1 && x2 < x + w - 1 && y < y2 + h2 && y2 < y + h),
    );
    expect(across).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const beyond = await page.locator(".workspace").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(beyond > 0).toBe(width < 704); // the two panes and 200 px of canvas: narrower, it scrolls to the rest
  }
});

/** The names in the last drawing, and where: the middle of each one's foot, in pixels of the page. */
async function names(page: Page, redraw: () => Promise<unknown>): Promise<Record<string, [number, number]>> {
  await page.evaluate(() => {
    const own = window as unknown as { written: Record<string, [number, number]> };
    own.written = {};
    const pen = document.querySelector<HTMLCanvasElement>("#names")!.getContext("2d")!;
    pen.fillText = function (text, x, y) {
      const { left, top } = pen.canvas.getBoundingClientRect();
      own.written[text] = [left + x + pen.measureText(text).width / 2, top + y];
      CanvasRenderingContext2D.prototype.fillText.call(pen, text, x, y);
    };
  });
  await redraw();
  await picture(page); // it is drawn by then
  return page.evaluate(() => (window as unknown as { written: Record<string, [number, number]> }).written);
}

const ROOM = (x: number, floor = "[0, 1, 0]") => `fw_world: 1
objects:
  floor: { box: [30, 30, 0.1], position: [0, 0, -0.05], color: ${floor} }
  wall_n: { box: [10, 0.1, 2.5], position: [0, 5, 1.25] }
  wall_s: { box: [10, 0.1, 2.5], position: [0, -5, 1.25] }
  wall_e: { box: [0.1, 10, 2.5], position: [5, 0, 1.25] }
  wall_w: { box: [0.1, 10, 2.5], position: [-5, 0, 1.25] }
  inside: { box: [1, 1, 1], position: [${x}, 4, 0.5], color: [1, 0, 0] }
robots: {}
`;

test("the plan has every name right above what it names", async ({ page, makeWorld, show }) => {
  const room = makeWorld(ROOM(4)).editor();
  await show(new PageServer(() => room.open()));
  await expect(page.locator("#hudCounts")).toHaveText("6 objects · 0 robots");
  const written = await names(page, () => page.locator("#btnResetView").click());
  for (const [name, x, y] of [
    ["wall_n", 0, 5.05],
    ["wall_s", 0, -4.95],
    ["wall_e", 5, 5],
    ["inside", 4, 4.5],
  ] as const) {
    const [left, top] = await at(page, x, y);
    expect(Math.abs(written[name][0] - left)).toBeLessThan(1);
    expect(written[name][1]).toBeGreaterThan(top - 7);
    expect(written[name][1]).toBeLessThan(top - 3);
  }
});

test("in 3D a wall hides what is behind it, from every side, and what reaches behind the eye is drawn", async ({
  page,
  makeWorld,
  show,
}) => {
  const room = makeWorld(ROOM(4));
  const panel = room.editor();
  const host = await show(new PageServer(() => panel.open()));
  const change = async (yaml: string) => {
    fs.writeFileSync(room.file, yaml);
    panel.reload();
    await expect.poll(() => host.panel?.posted.length).toBe(host.sent);
    await caughtUp(page, host);
  };
  await page.locator("#mode3d").click();
  const over = await picture(page);
  await change(ROOM(-4));
  expect((await picture(page)) === over).toBe(false); // over the walls it is seen
  const [x, y] = await at(page, 0, 0);
  await drag(page, [x, y], [x, y - 300]); // the eye down to the ground
  for (let side = 0; side < 8; side++) {
    await drag(page, [x, y], [x + 95, y]);
    const before = await picture(page);
    await change(ROOM(side % 2 ? -4 : 4));
    expect((await picture(page)) === before, `from side ${side}`).toBe(true); // nor is its name
  }
  expect(Object.keys(await names(page, () => change(ROOM(2))))).not.toContain("inside");
  await page.mouse.move(x, y);
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -100);
  const near = await picture(page);
  await change(ROOM(2, "[0, 0, 1]"));
  expect((await picture(page)) === near).toBe(false); // the floor is there, though it goes on behind the eye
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
    expect(world.told.splice(0)).toEqual([expect.stringMatching(/^warn: .*automatically paused to place sphere/)]);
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
