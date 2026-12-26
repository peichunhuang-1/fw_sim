// What a view of world.yaml sees, as the World Editor shows it in a corner while that view is selected.

import type { Page } from "@playwright/test";
import type { WorldEditor } from "../../src/editor/world_editor";
import { drag, expect, test } from "./fixtures";
import { PageServer, type TestWorld } from "./host";
import { colorAt } from "./in_3d";

// red is 4.9 m before the views, green 2 m to the left of it, blue right above; what they see is as wide as it is far
const WORLD = `fw_world: 1
name: look
objects:
  red: { box: [0.2, 1, 1], position: [5, 0, 1], color: [1, 0, 0] }
  green: { box: [0.2, 1, 1], position: [5, 2, 1], color: [0, 1, 0] }
  blue: { box: [0.2, 1, 0.4], position: [5, 0, 1.9], color: [0, 0, 1] }
  post: { box: [0.1, 0.1, 0.1], position: [0, -1, 1], yaw: 90 }
robots:
  r1: { robot: rover, position: [0, 1, 0], yaw: 90 }
views:
  straight: { position: [0, 0, 1], look_at: [5, 0, 1], fov: 90 }
  between: { position: [2, 0, 1], look_at: [2, 0, 5] } # in the way of the first, but nothing that is there
  lying: { position: [0, 0, 1], look_at: [5, 0, 1], up: [0, 1, 0], fov: 90 }
  on_post: { position: [1, 0, 0], look_at: [1, -5, 0], parent: post, fov: 90 }
  after: { follow: r1, offset: [-1, 0, 1], look_at: [-1, -5, 1], fov: 90 }
`;

let world: TestWorld;
let editor: WorldEditor;
test.beforeEach(async ({ page, makeWorld, show }) => {
  world = makeWorld(WORLD);
  editor = world.editor();
  await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("4 objects · 1 robot · 5 views");
});
const look = (page: Page) => page.locator("#look");
const field = (page: Page, id: string) => page.locator(`#f-${id}`);

/** Which colour is at a place of the picture, from -1 at its left and lower edges to 1 at the others. */
const seen = (page: Page, right: number, up: number): Promise<string> =>
  page.locator("#lookPicture").evaluate(
    (canvas: HTMLCanvasElement, [right, up]) => {
      const [x, y] = [((1 + right) * canvas.width) / 2, ((1 - up) * canvas.height) / 2];
      const { data } = canvas.getContext("2d")!.getImageData(Math.floor(x), Math.floor(y), 1, 1);
      const most = Math.max(...data.slice(0, 3));
      return most < 60 ? "nothing" : ["red", "green", "blue"].filter((_, i) => data[i] > 0.6 * most).join(" ");
    },
    [right, up] as const,
  );
const [LEFT, ABOVE] = [-2 / 4.9, 0.9 / (4.9 / (16 / 9))];

for (const mode of ["2d", "3d"] as const) {
  test(`on the ${mode} view: as wide as it says, upright or as it lies, in whatever frame it is`, async ({ page }) => {
    await page.locator(`#mode${mode}`).click();
    await expect(look(page)).toBeHidden();
    for (const name of ["straight", "on_post", "after"]) {
      editor.open({ kind: "view", name });
      await expect(page.locator("#lookName")).toHaveText(name);
      await expect.poll(() => seen(page, 0, 0), name).toBe("red");
      expect([await seen(page, LEFT, 0), await seen(page, 0, ABOVE)], name).toEqual(["green", "blue"]);
      for (const side of [-1, 1]) {
        const [edge, beyond] = [0.45 / 4.9, 0.55 / 4.9];
        expect([await seen(page, side * edge, 0), await seen(page, side * beyond, 0)]).toEqual(["red", "nothing"]);
      }
    }
    editor.open({ kind: "view", name: "lying" }); // y is up in its picture, so z is to the right
    await expect.poll(() => seen(page, 0, 2 / (4.9 / (16 / 9)))).toBe("green");
    expect([await seen(page, 0, 0), await seen(page, 0.9 / 4.9, 0)]).toEqual(["red", "blue"]);
  });
}

test("it changes with what is typed and dragged, and goes with the selection", async ({ page }) => {
  editor.open({ kind: "view", name: "straight" });
  await expect.poll(() => seen(page, 0, 0)).toBe("red");
  await field(page, "look_at-1").fill("2");
  await page.locator("#btnApply").click();
  await expect.poll(() => seen(page, 0, 0)).toBe("green");

  // the point it looks at, taken with the mouse from the green box back to the red one: 48 pixels are 1 m
  await page.locator("#btnResetView").click();
  const box = (await page.locator("#canvasWrap").boundingBox())!;
  const at = (x: number, y: number): [number, number] => [
    box.x + box.width / 2 + 48 * x,
    box.y + box.height / 2 - 48 * y,
  ];
  await page.mouse.move(...at(5, 2));
  await page.mouse.down();
  await page.mouse.move(...at(5, 1), { steps: 4 });
  await page.mouse.move(...at(5, 0), { steps: 4 });
  await expect.poll(() => seen(page, 0, 0)).toBe("red"); // it is held still
  await page.mouse.up();
  await expect.poll(() => world.now.views.straight.look_at).toEqual([5, 0, 1]);

  await page.keyboard.press("Escape");
  await expect(look(page)).toBeHidden();
  editor.open({ kind: "object", name: "red" });
  await expect(page.locator("#inspector")).toContainText("Object · red");
  await expect(look(page)).toBeHidden();
});

test("the preview below is as it was, and what is under the picture can be reached", async ({ page }) => {
  await page.locator("#mode3d").click();
  await expect.poll(async () => (await colorAt(page, 4.9, 0, 1))[0]).toBeGreaterThan(100);
  const corner = (await page.locator("#solid").boundingBox())!;
  const below = { x: corner.x, y: corner.y + corner.height - 220, width: 320, height: 160 }; // where it is drawn first
  const was = await page.screenshot({ clip: below });
  editor.open({ kind: "view", name: "straight" });
  await expect.poll(() => seen(page, 0, 0)).toBe("red");
  await page.locator("#btnResetView").click();
  expect((await page.screenshot({ clip: below })).equals(was)).toBe(true);
  expect((await colorAt(page, 4.9, 0, 1))[0]).toBeGreaterThan(100);

  const { x, y, width } = (await look(page).boundingBox())!;
  expect(x + width).toBeGreaterThan(corner.x + corner.width - 20);
  await page.mouse.move(x + 50, y + 50);
  await expect.poll(async () => (await look(page).boundingBox())!.x).toBeLessThan(corner.x + 20);
  await drag(page, [corner.x + 60, corner.y + 60], [corner.x + 90, corner.y + 60]); // that turns the preview
  await expect.poll(async () => (await look(page).boundingBox())!.x).toBe(x);
});
