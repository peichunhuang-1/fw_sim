// The import dialog as a user has it: which side is the front, how large it is, and what the dialog answers.

import * as path from "node:path";
import type { InspectResult } from "../../src/shared/webview_protocol";
import { expect, test } from "./fixtures";
import { importPage, REPO } from "./host";

const CHAIR: InspectResult = {
  file: "/models/office <chair>.glb",
  faces: 12_345,
  raw_size: [40, 100, 60],
  up: "Y",
  up_from: "the file",
  meters_per_unit: 0.01,
  unit_from: "guessed",
  size_m: [0.4, 0.6, 1],
  colors: 3,
  views: path.join(
    REPO,
    "world/fw_world/authoring/templates/room/libraries/kenney_furniture/assets/bookcase/views.png",
  ),
};
const never = () => Promise.reject(new Error("not asked for"));

test("a front, a size and a placement become the import's choices", async ({ page, show }) => {
  const { page: server, chosen } = importPage(CHAIR, never);
  await show(server);
  await expect(page.locator("h2")).toHaveText("office <chair>.glb");
  await expect(page.locator("#facts")).toHaveText("12,345 faces · 3 colors · up Y (the file) · 0.01 m/unit (guessed)");
  const size = page.locator("#result");
  await expect(size).toHaveText("0.40 × 0.60 × 1.00 m");
  await page.getByRole("button", { name: "+X (2nd)" }).click();
  await expect(size).toHaveText("0.60 × 0.40 × 1.00 m"); // turned
  await page.locator("#side").selectOption("width");
  await page.locator("#meters").fill("1.2");
  await expect(size).toHaveText("1.20 × 0.80 × 2.00 m");
  await page.locator("#placement").selectOption("on_top");
  await page.locator("#collision").selectOption("coacd");
  await page.locator("#category").fill(" seating ");
  await page.getByLabel("Detect top support surface").check();
  await expect(page.locator("#mass")).toBeDisabled();
  await page.locator("#dynamic").check();
  await page.locator("#mass").fill("4.5");
  await page.locator("#go").click();
  expect(await chosen()).toEqual({
    front: "+X",
    up: "Y",
    unit: 0.01,
    scaleTo: "width=1.2",
    placement: "on_top",
    collision: "coacd",
    category: "seating",
    surfaceAuto: true,
    dynamic: true,
    mass: 4.5,
  });
});

test("what an import would leave out is said before it is done", async ({ page, show }) => {
  const warnings = ["1 joint in it (lid_hinge), which an import leaves out", "another <thing>"];
  await show(importPage({ ...CHAIR, warnings }, never).page);
  await expect(page.getByRole("status")).toHaveText(
    "1 joint in it (lid_hinge), which an import leaves out another <thing>",
  );
  await expect(page.getByRole("status")).toBeInViewport();
});

test("a factor instead of a size, and sizes that make no sense", async ({ page, show }) => {
  const { page: server, chosen } = importPage(CHAIR, never);
  await show(server);
  const warning = page.locator("#sizewarn");
  await page.locator("#factor").fill("100");
  await expect(page.locator("input[value=factor]")).toBeChecked();
  await expect(warning).toHaveText("Very large: check unit");
  await page.locator("#factor").fill("0.01");
  await expect(warning).toHaveText("Very small: check unit");
  await page.locator("#factor").fill("");
  await expect(warning).toHaveText("Give a size");
  await page.locator("#go").click();
  await expect(page.locator("#err")).toHaveText("Give it a size first");
  await page.locator("#factor").fill("2");
  await expect(warning).toHaveText("");
  await page.locator("#placement").selectOption("ground");
  await expect(page.locator("#collision")).toHaveValue("none"); // a rug is driven over
  await page.locator("#go").click();
  expect(await chosen()).toMatchObject({ scale: 2, placement: "ground", collision: "none" });
});

test("Redraw looks at the file again with another axis and unit, and says what went wrong", async ({ page, show }) => {
  const asked: unknown[][] = [];
  const { page: server, chosen } = importPage(CHAIR, async (up, unit) => {
    asked.push([up, unit]);
    if (unit === 7) throw new Error("no triangles in it");
    return { ...CHAIR, up, up_from: "given", meters_per_unit: unit, size_m: [0.4, 1, 0.6] };
  });
  await show(server);
  await expect(page.locator("#views")).not.toHaveJSProperty("naturalWidth", 0); // its four sides are there
  await page.locator("#up").selectOption("Z");
  await page.locator("#unit").fill("7");
  await page.getByRole("button", { name: "Redraw" }).click();
  await expect(page.locator("#err")).toHaveText("no triangles in it");
  await page.locator("#unit").fill("0.02");
  await page.getByRole("button", { name: "Redraw" }).click();
  await expect(page.locator("#facts")).toContainText("up Z (given) · 0.02 m/unit");
  await expect(page.locator("#err")).toHaveText("");
  expect(asked).toEqual([
    ["Z", 7],
    ["Z", 0.02],
  ]);
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await chosen()).toBeUndefined();
});

test("a dialog that is closed answers nothing", async ({ show }) => {
  const { page: server, chosen } = importPage(CHAIR, never);
  await show(server);
  server.panel!.dispose();
  expect(await chosen()).toBeUndefined();
});
