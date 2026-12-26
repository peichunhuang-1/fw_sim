// Where things are on the page while the 3D preview looks at the world as it opens.

import type { Page } from "@playwright/test";
import type { Vec3 } from "../../src/shared/types";

export type Spot = [number, number];

const EYE: Vec3 = [-7.3, -8.8, 8.6];
const TARGET: Vec3 = [0, 0, 0.5];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => a.map((v) => v / Math.hypot(...a)) as Vec3;

/** Where a point of the world is on the page, and how many pixels a metre is there. */
export async function seen(page: Page, p: Vec3): Promise<{ spot: Spot; scale: number }> {
  const box = (await page.locator("#canvasWrap").boundingBox())!;
  const ahead = unit(minus(TARGET, EYE));
  const right = unit([ahead[1], -ahead[0], 0]);
  const up: Vec3 = [-right[1] * -ahead[2], right[0] * -ahead[2], right[0] * ahead[1] - right[1] * ahead[0]];
  const to = minus(p, EYE);
  const scale = (0.95 * Math.min(box.width, box.height)) / dot(to, ahead);
  const spot: Spot = [box.x + box.width / 2 + dot(to, right) * scale, box.y + box.height / 2 - dot(to, up) * scale];
  return { spot, scale };
}
export const at = async (page: Page, ...p: Vec3): Promise<Spot> => (await seen(page, p)).spot;
export const click = async (page: Page, ...p: Vec3): Promise<void> => page.mouse.click(...(await at(page, ...p)));

/** The colour of a point of the world as it is seen: red, green and blue, 0 to 255. */
export async function colorAt(page: Page, ...p: Vec3): Promise<Vec3> {
  const [x, y] = await at(page, ...p);
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  return page.evaluate(async (data): Promise<[number, number, number]> => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const context = new OffscreenCanvas(1, 1).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  }, png.toString("base64"));
}
