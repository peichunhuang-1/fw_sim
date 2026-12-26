// The World Editor's 3D preview as a user has it: what a click selects there, what the arrows, the rings and the grips do
// to world.yaml, and that every other drag only moves the eye.

import type { Page } from "@playwright/test";
import type { WorldEditor } from "../../src/editor/world_editor";
import type { Vec3 } from "../../src/shared/types";
import { caughtUp, drag, expect, test } from "./fixtures";
import { freePort, mockProblem, PageServer, type TestWorld } from "./host";

type Spot = [number, number];

const LOFT = `fw_world: 1
name: loft
objects:
  crate: { box: [1, 1, 1], position: [1, 0], yaw: 30 } # its height is worked out
  lamp: { box: [0.2, 0.2, 0.4], position: [0, 0, 0.7], parent: crate }
  desk: { position: [4, -1, 0], group: { top: { box: [1.2, 0.8, 0.1], position: [0, 0, 0.7] }, leg: { box: [0.2, 0.6, 0.65], position: [-0.4, 0, 0.325] } } }
  wall: { box: [4, 0.2, 2.5], position: [0, 3, 1.25], openings: { window: { at: [0, 0], size: [1.5, 1] } } } # south
  screen: { box: [2, 0.1, 2], position: [-3, -2, 1], locked: true }
robots:
  r1: { robot: rover, position: [0, -3, 0], yaw: 0 }
views:
  front: { position: [-4, 1, 3], look_at: [0, 1, 1] }
`;

const EYE: Vec3 = [-7.3, -8.8, 8.6]; // as the preview opens
const TARGET: Vec3 = [0, 0, 0.5];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => a.map((v) => v / Math.hypot(...a)) as Vec3;

const add = (a: Vec3, b: Vec3, times = 1): Vec3 => a.map((v, i) => v + times * b[i]) as Vec3;

/** Where a point of the world is on the page, the preview as it opens, and how many pixels a metre is there. */
async function seen(page: Page, p: Vec3): Promise<{ spot: Spot; scale: number }> {
  const box = (await page.locator("#canvasWrap").boundingBox())!;
  const ahead = unit(minus(TARGET, EYE));
  const right = unit([ahead[1], -ahead[0], 0]);
  const up: Vec3 = [-right[1] * -ahead[2], right[0] * -ahead[2], right[0] * ahead[1] - right[1] * ahead[0]];
  const to = minus(p, EYE);
  const scale = (0.95 * Math.min(box.width, box.height)) / dot(to, ahead);
  const spot: Spot = [box.x + box.width / 2 + dot(to, right) * scale, box.y + box.height / 2 - dot(to, up) * scale];
  return { spot, scale };
}
const at = async (page: Page, ...p: Vec3) => (await seen(page, p)).spot;
const inspector = (page: Page) => page.locator("#inspector");
const field = (page: Page, name: string) => inspector(page).getByLabel(name, { exact: true });
const click = async (page: Page, ...p: Vec3) => page.mouse.click(...(await at(page, ...p)));

/** The handles that are there, each by its id with a place on the page where a press takes it. */
const handles = (page: Page) =>
  page.evaluate(() => {
    interface Node {
      id(): string;
      getAbsolutePosition(): { x: number; y: number };
      points?(): number[];
      closed?(): boolean;
    }
    interface Stage {
      find(name: string): Node[];
      container(): HTMLElement;
    }
    const { stages } = (window as unknown as { Konva: { stages: Stage[] } }).Konva;
    return Object.fromEntries(
      stages.flatMap((stage) => {
        const { left, top } = stage.container().getBoundingClientRect();
        return stage.find(".grip").map((node): [string, [number, number]] => {
          const { x, y } = node.getAbsolutePosition();
          const points = node.points?.() ?? [0, 0];
          const spots = points.flatMap((v, i) => (i % 2 ? [] : [[v, points[i + 1]]]));
          // a line in the middle of one stretch of it, what is closed in its own middle
          const ends = node.closed?.()
            ? spots
            : spots.length > 1
              ? spots.slice(spots.length / 2 - 1).slice(0, 2)
              : spots;
          const [dx, dy] = [0, 1].map((i) => ends.reduce((sum, end) => sum + end[i], 0) / ends.length);
          return [node.id(), [left + x + dx, top + y + dy]];
        });
      }),
    );
  });
async function handle(page: Page, id: string): Promise<Spot> {
  const there = (await handles(page))[id];
  if (!there) throw new Error(`no handle ${id}: ${Object.keys(await handles(page)).join()}`);
  return there;
}
/** Takes a handle that is at a point of the world, and pulls it so far. */
async function pull(page: Page, id: string, from: Vec3, by: Vec3, key?: string): Promise<void> {
  const [[x, y], there, to] = [await handle(page, id), await at(page, ...from), await at(page, ...add(from, by))];
  expect(Math.hypot(x - there[0], y - there[1]), `${id} is there`).toBeLessThan(2);
  if (key) await page.keyboard.down(key);
  await drag(page, there, to);
  if (key) await page.keyboard.up(key);
}
/** Halfway along an arrow of a thing whose middle is there, or in the middle of the piece between two of them. */
async function arrow(page: Page, middle: Vec3, ...ways: Vec3[]): Promise<Vec3> {
  const long = 90 / (await seen(page, middle)).scale;
  return ways.reduce((p, way) => add(p, way, long * (ways.length > 1 ? 0.32 : 0.5)), middle);
}
const [X, Y, Z]: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const picture = async (page: Page) => (await page.locator("#canvasWrap").screenshot()).toString("base64");

let loft: TestWorld;
let editor: WorldEditor;
let host: PageServer;
test.beforeEach(async ({ page, makeWorld, show }) => {
  loft = makeWorld(LOFT);
  editor = loft.editor();
  host = await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("5 objects · 1 robot · 1 view");
  await page.locator("#mode3d").click();
});
const line = (name: string) => loft.yaml.split("\n").find((text) => text.startsWith(`  ${name}:`));
const undo = async (page: Page) => {
  await caughtUp(page, host);
  await page.locator("#btnUndo").click();
  await expect.poll(() => loft.yaml).toBe(LOFT);
  await caughtUp(page, host);
};

test("a click selects a thing, one more what of it is there; a drag from it moves the eye and nothing else", async ({
  page,
}) => {
  await click(page, 4, -1, 0.75);
  await expect(inspector(page)).toContainText("Object · desk");
  await click(page, 4, -1, 0.75);
  await expect(page.locator('[data-part="desk/top"]')).toHaveAttribute("aria-pressed", "true");
  await click(page, 4, -1, 0.75);
  await expect(page.locator('.part[aria-pressed="true"]')).toHaveCount(0);
  await click(page, 0, -3, 0.2);
  await expect(inspector(page)).toContainText("Robot · r1");
  await click(page, -4, 1, 3);
  await expect(inspector(page)).toContainText("View · front");
  await page.keyboard.down("Shift");
  await click(page, 1, 0, 1);
  await click(page, 0, -3, 0.2);
  await expect(inspector(page)).toContainText("3 selected");
  await click(page, -4, 1, 3);
  await expect(inspector(page)).toContainText("2 selected");
  await page.keyboard.up("Shift");
  // the window in the wall is a hole: through it there is nothing
  await click(page, 0, 3, 1.25);
  await expect(inspector(page)).toContainText("Select something");
  await click(page, 1.5, 2.9, 1);
  await expect(inspector(page)).toContainText("Object · wall");
  // what is locked is not in the way of what is behind it
  await click(page, -3, -2, 1.9);
  await expect(inspector(page)).toContainText("Select something");
  const before = await picture(page);
  const from = await at(page, 1, 0, 1);
  await drag(page, from, [from[0] + 150, from[1] + 40]);
  expect((await picture(page)) === before).toBe(false);
  await expect(inspector(page)).toContainText("Select something"); // it was no click
  expect(loft.yaml).toBe(LOFT);
});

test("an arrow moves a thing along an axis of its frame, on the grid, with what is in its own or alone", async ({
  page,
}) => {
  await click(page, 1.2, -0.3, 0.4);
  await expect(inspector(page)).toContainText("Object · crate");
  expect(Object.keys(await handles(page)).sort()).toEqual(
    ["move X", "move XY", "move XYZ", "move XZ", "move Y", "move YZ", "move Z"].sort(),
  );
  const middle: Vec3 = [1, 0, 0.5];
  await pull(page, "move X", await arrow(page, middle, X), [1.1, 0, 0]);
  await expect.poll(() => line("crate")).toContain("position: [2, 0], yaw: 30 } # its height is worked out");
  expect(line("lamp")).toContain("position: [0, 0, 0.7], parent: crate");
  await undo(page);
  await pull(page, "move Z", await arrow(page, middle, Z), [0, 0, 0.7]); // a height that is meant now: no other is worked out
  await expect.poll(() => line("crate")).toContain("position: [1, 0, 1.25], yaw: 30 }");
  await undo(page);
  await pull(page, "move XY", await arrow(page, middle, X, Y), [-0.9, 1.1, 0]);
  await expect.poll(() => line("crate")).toContain("position: [0, 1], yaw: 30 }");
  await undo(page);
  await pull(page, "move X", await arrow(page, middle, X), [1, 0, 0], "Control");
  await expect.poll(() => line("crate")).toContain("position: [2, 0], yaw: 30 }");
  expect(loft.now.objects.lamp.position).toEqual([-0.866, 0.5, 0.7]); // where it was in the world
  await undo(page);
  // given up, and nothing was
  await page.mouse.move(5, 5);
  const before = await picture(page);
  const [x, y] = await handle(page, "move Z");
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 60, { steps: 4 });
  await expect(field(page, "Position Z (m)")).toHaveValue(/^1/);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.mouse.move(5, 5);
  expect((await picture(page)) === before).toBe(true);
  // a click on a handle that is on nothing leaves all as it is; one that is on a thing selects that
  await page.mouse.click(...(await handle(page, "move X")));
  await expect(inspector(page)).toContainText("Object · crate");
  await click(page, 1, 0, 1.4);
  await expect(inspector(page)).toContainText("Object · lamp");
  const own: Vec3 = [-Math.sin(Math.PI / 6), Math.cos(Math.PI / 6), 0]; // its frame is turned by 30 degrees
  await pull(page, "move Y", await arrow(page, [1, 0, 1.2], own), add([0, 0, 0], own, 0.5));
  await expect.poll(() => line("lamp")).toContain("position: [0, 0.5, 0.7], parent: crate");
  expect(line("crate")).toContain("position: [1, 0], yaw: 30 }");
});

test("a ring turns a thing about one axis: a whole number of degrees, with Shift one in 15", async ({ page }) => {
  await click(page, 1.2, -0.3, 0.4);
  await page.keyboard.press("e");
  await expect(page.locator("#toolTurn")).toHaveClass(/active/);
  expect(Object.keys(await handles(page)).sort()).toEqual(["turn X", "turn Y", "turn Z"]);
  const middle = await at(page, 1, 0, 0.5);
  /** Goes round the middle of the crate, as it is seen, from where the ring is taken. */
  const round = async (id: string, by: number) => {
    const [x, y] = await handle(page, id);
    const [dx, dy] = [x - middle[0], y - middle[1]];
    const [c, s] = [Math.cos(by), Math.sin(by)];
    await drag(page, [x, y], [middle[0] + dx * c - dy * s, middle[1] + dx * s + dy * c]);
  };
  await round("turn Z", -0.8); // counterclockwise on the page, and so from above
  await expect.poll(() => loft.now.objects.crate.yaw).toBeGreaterThan(50);
  const { crate } = loft.now.objects;
  expect(crate.yaw! % 1).toBe(0);
  expect(line("crate")).toContain("position: [1, 0], yaw: "); // where it was, at a height that is worked out
  await undo(page);
  await page.keyboard.down("Shift");
  await round("turn Z", -0.8);
  await page.keyboard.up("Shift");
  await expect.poll(() => loft.now.objects.crate.yaw).not.toBe(30);
  expect(loft.now.objects.crate.yaw! % 15).toBe(0);
  await undo(page);
  await round("turn X", 0.5);
  await expect.poll(() => loft.now.objects.crate.rotation).toBeDefined();
  const { rotation } = loft.now.objects.crate;
  expect(rotation!.slice(1)).toEqual([0, 30]); // about x alone
  await undo(page);
  // a robot stands upright whatever it is on
  await click(page, 0, -3, 0.2);
  await expect(inspector(page)).toContainText("Robot · r1");
  expect(Object.keys(await handles(page))).toEqual(["turn Z"]);
});

test("with Shape there are the grips of the plan, and what goes up can be pulled there too", async ({ page }) => {
  await click(page, 1.5, 2.9, 1);
  await page.locator("#toolShape").click();
  await expect(inspector(page)).toContainText("Object · wall");
  await pull(page, "opening window high", [0, 3, 1.75], [0, 0, 0.3]);
  await expect.poll(() => line("wall")).toContain("window: { at: [0, 0.125], size: [1.5, 1.25] }");
  expect(line("wall")).toMatch(/# south$/);
  await undo(page);
  await pull(page, "opening window middle", [0, 3, 1.25], [0.5, 0, 0.25]);
  await expect.poll(() => line("wall")).toContain("window: { at: [0.5, 0.25], size: [1.5, 1] }");
  await undo(page);
  await pull(page, "size z+", [0, 3, 2.5], [0, 0, 0.5]);
  await expect.poll(() => line("wall")).toContain("box: [4, 0.2, 3], position: [0, 3, 1.5]");
  await undo(page);
  // a view: where it is, and what it looks at, up and down as well
  await click(page, -4, 1, 3);
  await expect(inspector(page)).toContainText("View · front");
  expect(Object.keys(await handles(page)).sort()).toEqual(["both", "eye", "look_at"]);
  await page.mouse.move(...(await handle(page, "look_at")));
  await expect(page.locator("#solid")).toHaveAttribute("title", "What it looks at");
  await page.keyboard.press("w");
  await pull(page, "move Z", await arrow(page, [-4, 1, 3], Z), [0, 0, 0.5]);
  await expect.poll(() => line("front")).toContain("position: [-4, 1, 3.5], look_at: [0, 1, 1.5] }");
  await undo(page);
});

test("a part has arrows and rings of its own, several things have them together", async ({ page }) => {
  await click(page, 4, -1, 0.75);
  await click(page, 4, -1, 0.75);
  await expect(page.locator('[data-part="desk/top"]')).toHaveAttribute("aria-pressed", "true");
  await pull(page, "move Z", await arrow(page, [4, -1, 0.7], Z), [0, 0, 0.55]);
  await expect.poll(() => loft.now.objects.desk.group!.top.position).toEqual([0, 0, 1.25]); // on the grid
  expect(loft.now.objects.desk).toMatchObject({ position: [4, -1, 0], group: { leg: { position: [-0.4, 0, 0.325] } } });
  await undo(page);
  await click(page, 1.2, -0.3, 0.4);
  await page.keyboard.down("Shift");
  await click(page, 0, -3, 0.2);
  await page.keyboard.up("Shift");
  await expect(inspector(page)).toContainText("2 selected");
  const [x, y] = await handle(page, "move Y");
  await drag(page, [x, y], [x - 60, y - 40]); // along the world's y, as it is seen
  await expect.poll(() => loft.now.robots.r1.position[1]).toBeGreaterThan(-3);
  const by = loft.now.robots.r1.position[1] + 3;
  expect(loft.now.robots.r1.position).toEqual([0, by - 3, 0]);
  expect(line("crate")).toContain(`position: [1, ${by}], yaw: 30 }`);
  await undo(page);
});

test("Lock takes the handles away; the tools have keys and are for 3D alone; a thing is dropped on what is there", async ({
  page,
}) => {
  await click(page, 1.2, -0.3, 0.4);
  expect(Object.keys(await handles(page))).toContain("move X");
  await page.keyboard.press("l");
  expect(await handles(page)).toEqual({});
  await page.keyboard.press("l");
  for (const [key, id] of [
    ["r", "size z+"],
    ["e", "turn Z"],
    ["w", "move Z"],
  ]) {
    await page.keyboard.press(key);
    expect(Object.keys(await handles(page))).toContain(id);
  }
  await page.locator("#mode2d").click();
  await expect(page.locator("#tools")).toBeHidden();
  expect(Object.keys(await handles(page))).not.toContain("move Z");
  await page.locator("#mode3d").click();
  await expect(page.locator("#tools")).toBeVisible();
  await expect(inspector(page)).toContainText("Object · crate"); // selected still
  await page.getByLabel("Locked").check();
  await expect.poll(() => line("crate")).toContain("locked: true");
  await caughtUp(page, host);
  expect(await handles(page)).toEqual({});
  await undo(page);
  // from the palette onto the desk, as seen from here: where it is on the plan, its height is worked out
  const canvas = (await page.locator("#canvasWrap").boundingBox())!;
  const [x, y] = await at(page, 4.05, -0.95, 0.75);
  await page
    .locator("#primPalette .palette-item")
    .filter({ hasText: "Sphere" })
    .dragTo(page.locator("#canvasWrap"), { targetPosition: { x: x - canvas.x, y: y - canvas.y } });
  await expect(inspector(page)).toContainText("Object · sphere");
  expect(loft.now.objects.sphere.position.slice(0, 2)).toEqual([4, -1]);
});

test("the pointer shows which handle a press takes, and the keys are those of 3D", async ({ page }) => {
  await expect(inspector(page)).toContainText("Arrows, to move it");
  await page.locator("#mode2d").click();
  await expect(inspector(page)).not.toContainText("Arrows, to move it");
  await page.locator("#mode3d").click();
  await click(page, 1.2, -0.3, 0.4);
  await page.mouse.move(5, 5);
  const before = await picture(page);
  const solid = page.locator("#solid");
  await page.mouse.move(...(await handle(page, "move X")));
  await expect(solid).toHaveAttribute("title", "Move along x");
  expect((await picture(page)) === before).toBe(false);
  await page.mouse.move(...(await at(page, -2, -4, 0)));
  await expect(solid).toHaveAttribute("title", "");
  expect((await picture(page)) === before).toBe(true);
});

test("what the sidebar asks for is selected, and in the middle", async ({ page }) => {
  editor.open({ kind: "object", name: "desk" });
  await expect(inspector(page)).toContainText("Object · desk");
  const box = (await page.locator("#canvasWrap").boundingBox())!;
  const [x, y] = await handle(page, "move XYZ");
  expect(Math.hypot(x - box.x - box.width / 2, y - box.y - box.height / 2)).toBeLessThan(1);
});

test.describe("while the world is paused", () => {
  test.skip(mockProblem !== undefined, mockProblem);
  test("it shows what an arrow and a ring do before they are let go", async ({ page }, info) => {
    await loft.start(freePort(info.parallelIndex));
    await expect(page.locator("#rtLabel")).toHaveText("mock · paused");
    const inWorld = async (name: string) => (await loft.ctl.request("status")).objects?.[name]?.position;
    await click(page, 1.2, -0.3, 0.4);
    const [x, y] = await handle(page, "move Z");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 60, { steps: 5 });
    await expect.poll(async () => (await inWorld("crate"))?.[2]).toBeGreaterThan(1);
    await page.keyboard.press("Escape");
    await expect.poll(() => inWorld("crate")).toEqual([1, 0, 0.5]);
    await page.mouse.up();
    expect(loft.yaml).toBe(LOFT);
  });
});
