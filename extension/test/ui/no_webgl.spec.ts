// The World Editor in a VS Code without WebGL: its hardware acceleration is off, or there is no graphics card.

import { expect, test } from "./fixtures";
import { PageServer } from "./host";

test.use({ launchOptions: { args: ["--disable-gpu", "--disable-software-rasterizer"] } });

test("the plan is as ever, and the 3D preview says what it needs", async ({ page, makeWorld, show }) => {
  const objects = "objects: { a: { box: [1, 1, 1], position: [0, 0, 0.5] } }";
  const editor = makeWorld(`fw_world: 1\n${objects}\nviews: { v: { position: [3, 2, 1] } }\n`).editor();
  await show(new PageServer(() => editor.open()));
  const note = page.getByText("3D Preview needs WebGL 2");
  await expect(page.locator("#hudCounts")).toHaveText("1 object · 0 robots · 1 view");
  const picture = async () => {
    await page.mouse.move(600, 300); // its place is in the picture
    return (await page.locator("#canvasWrap").screenshot()).toString("base64");
  };
  const plan = await picture();
  await page.locator("#mode3d").click();
  await expect(note).toBeVisible();
  await expect(page.locator("#hudHint")).toBeHidden(); // there is nothing to orbit
  await expect(page.locator("#tools")).toBeHidden(); // 3D gizmo tools must not show without WebGL
  await expect(page.locator("#inspector")).not.toContainText("Arrows, to move it");
  await page.locator("#btnResetView").click();
  await page.locator("#mode2d").click();
  await expect(note).toBeHidden();
  expect((await picture()) === plan).toBe(true);
  editor.open({ kind: "view", name: "v" });
  await expect(page.locator("#inspector")).toContainText("View · v");
  await expect(page.locator("#look")).toBeHidden(); // nor is there what a view sees
});
