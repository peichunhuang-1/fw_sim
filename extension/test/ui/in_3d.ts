// Where things are on the page while the 3D preview looks at the world as it opens.

import type { Page } from "@playwright/test";
import type { Vec3 } from "../../src/shared/types";
import { drag, expect } from "./fixtures";

export type Spot = [number, number];

const EYE: Vec3 = [-7.3, -8.8, 8.6];
const TARGET: Vec3 = [0, 0, 0.5];
export const add = (a: Vec3, b: Vec3, times = 1): Vec3 => a.map((v, i) => v + times * b[i]) as Vec3;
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

/** The handles that are there, each by its id with a place on the page where a press takes it. */
export const handles = (page: Page) =>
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
export async function handle(page: Page, id: string): Promise<Spot> {
  const there = (await handles(page))[id];
  if (!there) throw new Error(`no handle ${id}: ${Object.keys(await handles(page)).join()}`);
  return there;
}
/** Takes a handle that is at a point of the world, and pulls it so far. */
export async function pull(page: Page, id: string, from: Vec3, by: Vec3, key?: string): Promise<void> {
  const [[x, y], there, to] = [await handle(page, id), await at(page, ...from), await at(page, ...add(from, by))];
  expect(Math.hypot(x - there[0], y - there[1]), `${id} is there`).toBeLessThan(2);
  if (key) await page.keyboard.down(key);
  await drag(page, there, to);
  if (key) await page.keyboard.up(key);
}
/** Halfway along an arrow of a thing whose middle is there, or in the middle of the piece between two of them. */
export async function arrow(page: Page, middle: Vec3, ...ways: Vec3[]): Promise<Vec3> {
  const long = 90 / (await seen(page, middle)).scale;
  return ways.reduce((p, way) => add(p, way, long * (ways.length > 1 ? 0.32 : 0.5)), middle);
}
export const [X, Y, Z]: Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
