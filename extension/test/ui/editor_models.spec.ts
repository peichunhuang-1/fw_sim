// What has a model is drawn as that in the World Editor's 3D preview, and taken hold of by what is seen of it.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "@playwright/test";
import type { WorldEditor } from "../../src/editor/world_editor";
import type { Vec3 } from "../../src/shared/types";
import { type Block, glb, obj, png } from "../model_files";
import { caughtUp, expect, test } from "./fixtures";
import { PageServer, type TestWorld } from "./host";
import { click, colorAt } from "./in_3d";

const SHOP = `fw_world: 1
name: shop
objects:
  table: { file: table.glb, position: [2, -2, 0] }
  mat: { box: [0.3, 0.3, 0.1], position: [2.75, -2.15, 0.05], color: [1, 1, 0] } # between the table's wall and its foot
  big_table: { file: table.glb, position: [-2, 3, 0], scale: [2, 2, 1.5], yaw: 90 }
  block: { file: block.obj, position: [-3, -2, 0], color: [0, 1, 0] }
  desk: { asset: fixlib/desk, position: [3, 3] }
`;
/** A top with a picture on it, upon a wall at one end, and a foot beyond the other, which is mirrored. y is up here. */
const TABLE = (picture: Vec3): Block[] => [
  { from: [-0.6, 0.9, -0.4], to: [0.6, 1, 0.4], look: png(picture) },
  { from: [-0.6, 0, -0.4], to: [-0.5, 0.9, 0.4], look: [0, 0, 1] },
  { from: [-1.6, 0, -0.2], to: [-1.2, 0.5, 0.2], look: [0, 0, 1], scale: [-1, 1, 1] },
];
const [MAGENTA, CYAN]: Vec3[] = [
  [255, 0, 255],
  [0, 255, 255],
];

let shop: TestWorld;
let editor: WorldEditor;
let host: PageServer;
test.beforeEach(async ({ page, makeWorld, show }) => {
  shop = makeWorld(SHOP, true);
  fs.writeFileSync(path.join(shop.folder, "table.glb"), glb(TABLE(MAGENTA)));
  fs.writeFileSync(path.join(shop.folder, "block.obj"), obj([{ from: [-0.5, -0.5, 0], to: [0.5, 0.5, 0.5] }]));
  editor = shop.editor();
  host = await show(new PageServer(() => editor.open()));
  await expect(page.locator("#hudCounts")).toHaveText("5 objects · 0 robots");
});
const inspector = (page: Page) => page.locator("#inspector");
const wanted = (): unknown[] => host.of("wantFile").flatMap(({ kind, ref }) => (kind === "model" ? [ref] : []));
/** What is there is lit from above: how bright it is depends on its side, which colours it has does not. */
const hues = async (page: Page, ...p: Vec3): Promise<string> => {
  const color = await colorAt(page, ...p);
  const most = Math.max(...color);
  if (most < 60) return "nothing";
  return ["r", "g", "b"].filter((_, i) => color[i] > 0.6 * most).join("");
};

test("a model is drawn as its file has it, once the page has that: turned upright, with its pictures and colours", async ({
  page,
}) => {
  expect(wanted()).toEqual([]); // on the plan nothing is drawn of them
  await page.locator("#mode3d").click();
  await expect.poll(() => hues(page, 2, -2, 1)).toBe("rb");
  expect(wanted()).toEqual(["table.glb", "block.obj", "fixlib/desk"]);
  expect(await hues(page, 1.4, -2, 0.5)).toBe("b"); // the wall below it
  // where its box would have a side there is what is behind that: the ground, and the mat
  expect(await hues(page, 2.9, -2.4, 0.2)).toBe("nothing");
  expect(await hues(page, 2.4, -2.4, 0.4)).toBe("rg");
  // twice as wide, and turned: its wall is to the front
  expect(await hues(page, -2, 3, 1.5)).toBe("rb");
  expect(await hues(page, -2, 1.8, 0.7)).toBe("b");
  // a plain shape is taken as it is, in the colour that world.yaml gives it
  expect(await hues(page, -3, -2.5, 0.25)).toBe("g");
  // the mirrored foot has its outer sides outside: from above it is as bright as the same colour is elsewhere
  expect(await hues(page, 3.4, -2, 0.5)).toBe("b");
  const [[, , foot], [, , wall]] = [await colorAt(page, 3.4, -2.2, 0.25), await colorAt(page, 1.45, -2.4, 0.5)];
  expect(Math.abs(foot - wall)).toBeLessThan(3); // both are fronts
  // of what cannot be read there is the box, a pale blue one, and the log says why
  expect(await hues(page, 3, 3, 0.75)).toBe("gb");
  await expect
    .poll(() => shop.log.join("\n"))
    .toMatch(/fixlib\/desk is shown as a box, for its model cannot be read: ./);
  expect(shop.told).toEqual([]);
});

test("a click takes what is seen of a model, and what is seen through it, or else what is just missed", async ({
  page,
}) => {
  await page.locator("#mode3d").click();
  await expect.poll(() => hues(page, 2, -2, 1)).toBe("rb");
  await click(page, 1.4, -2, 0.5);
  await expect(inspector(page)).toContainText("Object · table");
  await click(page, 2.4, -2.4, 0.4);
  await expect(inspector(page)).toContainText("Object · mat");
  await click(page, 0, -6, 0);
  await expect(inspector(page)).toContainText("Select something");
  await click(page, 2.9, -2.4, 0.2); // there is only the ground
  await expect(inspector(page)).toContainText("Object · table");
  expect(shop.yaml).toBe(SHOP);
});

test("a file that is written anew is drawn anew, and one that is of nothing any more is not", async ({ page }) => {
  await page.locator("#mode3d").click();
  await expect.poll(() => hues(page, 2, -2, 1)).toBe("rb");
  fs.writeFileSync(path.join(shop.folder, "table.glb"), glb(TABLE(CYAN)));
  editor.reload();
  await expect.poll(() => hues(page, 2, -2, 1)).toBe("gb");
  expect(wanted()).toHaveLength(4);
  await click(page, 2, -2, 1);
  await page.keyboard.press("Delete");
  await expect.poll(() => shop.now.objects.table).toBeUndefined();
  await caughtUp(page, host);
  expect(await hues(page, 1.4, -2, 0.5)).toBe("nothing");
  expect(await hues(page, -2, 3, 1.5)).toBe("gb"); // the other one of that file
});
