// The World Editor's plan and what is beside it, as the page opens: where things are on it, and what is typed and chosen.

import type { Page } from "@playwright/test";
import { drag } from "./fixtures";

export const PPM = 48; // pixels per metre, before any zoom

/** Where the point (x, y) of the world is on the page, the view as it opens: (0, 0) in the canvas's middle, y up. */
export async function at(page: Page, x: number, y: number): Promise<[number, number]> {
  const box = (await page.locator("#canvasWrap").boundingBox())!;
  return [box.x + box.width / 2 + x * PPM, box.y + box.height / 2 - y * PPM];
}
export const inspector = (page: Page) => page.locator("#inspector");
/** An input of the inspector by its name. */
export const field = (page: Page, name: string) => inspector(page).getByLabel(name, { exact: true });
export const select = async (page: Page, x: number, y: number) => page.mouse.click(...(await at(page, x, y)));
/** Drags from one point of the world to another, with a key held. */
export async function dragOver(page: Page, from: [number, number], to: [number, number], key?: string): Promise<void> {
  if (key) await page.keyboard.down(key);
  await drag(page, await at(page, ...from), await at(page, ...to));
  if (key) await page.keyboard.up(key);
}
/** Waits until all that is to be drawn is: the pointer finds only that. */
export const drawn = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
/** What the canvas looks like. */
export async function picture(page: Page): Promise<string> {
  await drawn(page);
  return (await page.locator("#canvasWrap").screenshot()).toString("base64");
}

/** The slider of a joint, set to a value and let go, or only moved there. */
export const slide = (page: Page, name: string, value: number, letGo = true) =>
  page.getByRole("slider", { name }).evaluate(
    (el: HTMLInputElement, [v, done]) => {
      el.value = String(v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      if (done) el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [value, letGo] as const,
  );
