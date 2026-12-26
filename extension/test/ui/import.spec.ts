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
  await expect(page.locator("#meters")).toHaveValue("0.600");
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
    joints: true,
    category: "seating",
    surfaceAuto: true,
    dynamic: true,
    mass: 4.5,
  });
});

test("it is as large as the file says, to the last digit, unless a size is typed", async ({ page, show }) => {
  const meters = page.locator("#meters");
  const size = page.locator("#result");
  const redraw = async (unit: string) => {
    await page.locator("#unit").fill(unit);
    await page.getByRole("button", { name: "Redraw" }).click();
    await expect(page.locator("#facts")).toContainText(` · ${unit} m/unit`);
  };
  const nut: InspectResult = { ...CHAIR, size_m: [0.0236, 0.0274, 0.0133] };
  const open = async () => {
    const { page: server, chosen } = importPage(nut, async (_up, unit) => {
      return { ...nut, meters_per_unit: unit, size_m: nut.size_m.map((v) => (v * unit) / 0.01) };
    });
    await show(server);
    return chosen;
  };
  let chosen = await open();
  await expect(meters).toHaveValue("0.013");
  await page.locator("#side").selectOption("max");
  await expect(meters).toHaveValue("0.027");
  await redraw("1"); // the file has said the wrong one
  await expect(meters).toHaveValue("2.740");
  await expect(size).toHaveText("2.36 × 2.74 × 1.33 m");
  await page.locator("#go").click();
  const choice = await chosen();
  expect([choice?.unit, choice?.scaleTo, choice?.scale]).toEqual([1, undefined, undefined]);

  chosen = await open();
  await meters.fill("0.5");
  await redraw("1");
  await expect(size).toHaveText("0.89 × 1.03 × 0.50 m"); // typed: it stays
  await meters.fill("");
  await expect(page.locator("#sizewarn")).toHaveText("Give a size");
  await meters.blur();
  await expect(meters).toHaveValue("1.330"); // the file's again
  await meters.fill("0.4");
  await page.locator("#go").click();
  expect(await chosen()).toMatchObject({ scaleTo: "height=0.4" });
});

test("what is on joints in the file moves unless it is told not to, and weighs what the file says", async ({
  page,
  show,
}) => {
  const moves: InspectResult["moves"] = [
    { name: "door", type: "hinge", range: [0, 110] },
    { name: "door/handle", type: "hinge" },
    { name: "drawer", type: "slide", range: [0, 0.4] },
  ];
  const open = async () => {
    const { page: server, chosen } = importPage({ ...CHAIR, moves, mass: 38.227 }, never);
    await show(server);
    return chosen;
  };
  const collision = page.locator("#collision");
  const chosen = await open();
  await expect(page.locator("#facts")).toHaveText(/ · 38\.23 kg$/);
  await expect(page.locator("#moves")).toHaveText("door (hinge), door/handle (hinge), drawer (slide)");
  await expect(collision).toHaveValue("pieces"); // so that things fit into the drawer
  await page.locator("#dynamic").check();
  await expect(page.locator("#mass")).toHaveValue("38.227");
  await page.locator("#go").click();
  const choice = await chosen();
  expect(choice).toMatchObject({ joints: true, collision: "pieces", dynamic: true });
  expect(choice?.mass).toBeUndefined(); // as the file says

  const still = await open();
  await page.getByLabel("Keep its joints").uncheck();
  await expect(collision).toHaveValue("box");
  await page.getByLabel("Keep its joints").check();
  await expect(collision).toHaveValue("pieces");
  await collision.selectOption("coacd");
  await page.getByLabel("Keep its joints").uncheck();
  await expect(collision).toHaveValue("coacd"); // chosen by hand
  await page.locator("#go").click();
  expect(await still()).toMatchObject({ joints: false, collision: "coacd" });
});

test("a file that says itself what collides is believed, joints or not", async ({ page, show }) => {
  const collision = page.locator("#collision");
  await show(importPage({ ...CHAIR, colliders: 9, mass: 0.56 }, never).page);
  await expect(page.locator("#facts")).toHaveText(/ · 0\.56 kg · 9 colliders of its own$/);
  await expect(collision).toHaveValue("pieces"); // a bin stays hollow
  await page.locator("#placement").selectOption("ground");
  await expect(collision).toHaveValue("none");
  await page.locator("#placement").selectOption("floor");
  await expect(collision).toHaveValue("pieces");
  await show(importPage({ ...CHAIR, colliders: 1, moves: [{ name: "door", type: "hinge" }] }, never).page);
  await expect(page.locator("#facts")).toHaveText(/ · 1 collider of its own$/);
  await page.getByLabel("Keep its joints").uncheck();
  await expect(collision).toHaveValue("pieces");
});

test("a file without joints does not speak of any", async ({ page, show }) => {
  await show(importPage({ ...CHAIR, moves: [], mass: null, colliders: 0 }, never).page);
  await expect(page.locator("#facts")).toHaveText(/\(guessed\)$/);
  await expect(page.locator("#joints")).toBeHidden();
  await expect(page.locator("#collision")).toHaveValue("box");
  await page.locator("#placement").selectOption("ground");
  await page.locator("#placement").selectOption("floor");
  await expect(page.locator("#collision")).toHaveValue("box");
});

test("what an import would leave out is said before it is done", async ({ page, show }) => {
  const warnings = ["lid is on a ball joint: what it holds does not move", "another <thing>"];
  await show(importPage({ ...CHAIR, warnings }, never).page);
  await expect(page.getByRole("status")).toHaveText(
    "lid is on a ball joint: what it holds does not move another <thing>",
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
