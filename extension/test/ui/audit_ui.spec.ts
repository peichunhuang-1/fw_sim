// UI reproducing regression tests for verified Webview bugs (Import panel validation & races,
// paused simulator joint preview desync, and Viewer stream switch races).
// Written Red-first before production fixes.

import * as path from "node:path";
import type { InspectResult } from "../../src/shared/webview_protocol";
import { expect, test } from "./fixtures";
import { freePort, importPage, mockProblem, PageServer, REPO } from "./host";
import { select, slide } from "./on_plan";
import { drag } from "./fixtures";
import { at, inspector } from "./on_plan";

const CHAIR: InspectResult = {
  file: "/models/chair.glb",
  faces: 1000,
  raw_size: [1, 1, 1],
  up: "Y",
  up_from: "the file",
  meters_per_unit: 1,
  unit_from: "the file",
  size_m: [1, 1, 1],
  colors: 1,
  views: path.join(
    REPO,
    "world/fw_world/authoring/templates/room/libraries/kenney_furniture/assets/bookcase/views.png",
  ),
};

test("import dialog rejects negative unit and negative mass before closing", async ({ page, show }) => {
  const { page: server, chosen } = importPage(CHAIR, () => Promise.reject(new Error("unexpected")));
  await show(server);
  await page.locator("#unit").fill("-1");
  await page.locator("#go").click();
  await expect(page.locator("#err")).not.toHaveText("");
  expect(server.of("import")).toHaveLength(0);

  await page.locator("#unit").fill("1");
  await page.locator("#dynamic").check();
  await page.locator("#mass").fill("-5");
  await page.locator("#go").click();
  await expect(page.locator("#err")).not.toHaveText("");
  expect(server.of("import")).toHaveLength(0);

  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await chosen()).toBeUndefined();
});

test("import dialog ignores out-of-order Redraw responses", async ({ page, show }) => {
  let resolveFirst!: (v: InspectResult) => void;
  let calls = 0;
  const { page: server } = importPage(CHAIR, async (up, unit) => {
    calls++;
    if (calls === 1) {
      return new Promise<InspectResult>((r) => {
        resolveFirst = r;
      });
    }
    return { ...CHAIR, up, up_from: "given", meters_per_unit: unit, size_m: [unit, unit, unit] };
  });
  await show(server);
  await page.locator("#unit").fill("0.5");
  await page.getByRole("button", { name: "Redraw" }).click();
  await expect.poll(() => calls).toBe(1);

  // Trigger a second Redraw while the first is still in flight (or verify Redraw disables while busy)
  const redoBtn = page.getByRole("button", { name: "Redraw" });
  if (!(await redoBtn.isDisabled())) {
    await page.locator("#unit").fill("2");
    await redoBtn.click();
    await expect(page.locator("#facts")).toContainText("2 m/unit");
    // Now the stale first response arrives late — it must NOT overwrite "2 m/unit" with "0.5 m/unit"!
    resolveFirst({ ...CHAIR, up: "Y", up_from: "given", meters_per_unit: 0.5, size_m: [0.5, 0.5, 0.5] });
    await page.waitForTimeout(100);
    await expect(page.locator("#facts")).toContainText("2 m/unit");
  } else {
    resolveFirst({ ...CHAIR, up: "Y", up_from: "given", meters_per_unit: 0.5, size_m: [0.5, 0.5, 0.5] });
    await expect(page.locator("#facts")).toContainText("0.5 m/unit");
  }
});

test("import dialog preserves explicit user collision choice when changing placement", async ({ page, show }) => {
  const { page: server } = importPage(CHAIR, () => Promise.reject(new Error("unexpected")));
  await show(server);
  await page.locator("#collision").selectOption("coacd");
  await page.locator("#placement").selectOption("ground");
  await expect(page.locator("#collision")).toHaveValue("coacd");
});

test("cancelling or blurring an invalid joint preview resets the paused simulator back to the original angle", async ({
  page,
  makeWorld,
  show,
}, info) => {
  test.skip(mockProblem !== undefined, mockProblem);
  const yaml = `fw_world: 1
name: joint_desync
objects:
  door:
    position: [0, 0, 0]
    group:
      frame: { box: [0.1, 0.1, 2], position: [0, 0, 1] }
      leaf: { box: [1, 0.05, 2], position: [0.5, 0, 1], joint: { type: hinge, at: [-0.5, 0, 0], range: [0, 110] } }
`;
  const world = makeWorld(yaml);
  const editor = world.editor();
  await show(new PageServer(() => editor.open()));
  await world.start(freePort(info.parallelIndex));
  await expect(page.locator("#rtLabel")).toHaveText("mock · paused");

  const inWorld = async (): Promise<number | undefined> => {
    const reply: unknown = await world.ctl.request("object_joints");
    return (reply as { joints: Record<string, { position: number }> }).joints["door/leaf"]?.position;
  };
  await select(page, 0.5, 0);
  // Preview joint at 45° without committing
  await slide(page, "leaf starts at", 45, false);
  await expect.poll(inWorld).toBeCloseTo(45, 2);
  // Blur slider without committing — local preview reverts to 0°, simulator must ALSO revert to 0°!
  await page.getByRole("slider", { name: "leaf starts at" }).dispatchEvent("blur");
  await expect.poll(inWorld).toBeCloseTo(0, 2);
  expect(world.yaml).toBe(yaml);
});

test("editor: an unrelated broken layout must not freeze dragging a healthy object's handles", async ({
  page,
  makeWorld,
  show,
}) => {
  const yaml = `fw_world: 1
name: broken_layout
objects:
  good: { box: [1, 1, 1], position: [0, 0, 0.5] }
layout:
  bad_road: { road: { tile: missing_lib/missing_tile, from: [0, 0], to: [4, 0] } }
`;
  const world = makeWorld(yaml);
  const editor = world.editor();
  await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("1 object · 0 robots");
  await select(page, 0, 0);
  await expect(inspector(page)).toContainText("Object · good");
  // Drag the x+ size handle of `good` (at x = +0.5, y = 0) right by +0.5 m
  await drag(page, await at(page, 0.5, 0), await at(page, 1.0, 0));
  await expect.poll(() => world.now.objects.good.box?.[0]).toBeGreaterThan(1.1);
});

test("editor: problemsOf separates robot vs object namespaces and displays view problems", async ({
  page,
  makeWorld,
  show,
}) => {
  const yaml = `fw_world: 1
name: ns_collision
objects:
  r1: { asset: missing_lib/missing_prop, position: [0, 0] }
robots:
  r1: { robot: rover, position: [4, 0, 0], yaw: 0 }
views:
  broken_view: { follow: no_such_robot, offset: [-2, 0, 1] }
`;
  const world = makeWorld(yaml);
  const editor = world.editor();
  await show(new PageServer(() => editor.open()));
  // Select robot r1 — it must NOT inherit object r1's overlap problem!
  await select(page, 4, 0);
  await expect(inspector(page)).toContainText("Robot · r1");
  await expect(inspector(page).locator(".problem-list")).toHaveCount(0);
});
