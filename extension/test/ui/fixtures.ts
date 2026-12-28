// What every test of a page has: the page itself, watched for errors, and helpers that end with the test.

import { expect, type Page, test as base } from "@playwright/test";
import { type PageServer, TestWorld } from "./host";

export { expect };

interface Fixtures {
  /** A world.yaml of this text; `assets`: with the library of tests/fixtures. Whatever a test does with it, its server
   * is asked nothing that it refuses. */
  makeWorld: (yaml: string, assets?: boolean) => TestWorld;
  /** Opens a panel's page. */
  show: (server: PageServer) => Promise<PageServer>;
}

export const test = base.extend<Fixtures>({
  // whatever a test does, the page throws nothing, logs no error and keeps to its Content-Security-Policy
  page: async ({ page }, use) => {
    const wrong: string[] = [];
    page.on("pageerror", (e) => wrong.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") wrong.push(m.text());
    });
    await use(page);
    if (wrong.length) throw new Error(`the page said:\n${wrong.join("\n")}`);
  },
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern
  makeWorld: async ({}, use) => {
    const worlds: TestWorld[] = [];
    await use((yaml, assets) => {
      worlds.push(new TestWorld(yaml, assets));
      return worlds[worlds.length - 1];
    });
    for (const w of worlds.reverse()) await w.close();
    expect(worlds.flatMap((w) => w.refused)).toEqual([]);
    expect(worlds.flatMap((w) => w.told)).toEqual([]);
  },
  show: async ({ page, makeWorld: _worldsLast }, use) => {
    const servers: PageServer[] = [];
    await use(async (server) => {
      servers.push(await server.listen());
      await page.goto(server.url);
      return server;
    });
    await page.goto("about:blank"); // or the page would complain that its channel ends
    for (const s of servers) s.close();
  },
});

/** Waits until the page has dealt with all that its panel posted. */
export async function caughtUp(page: Page, server: PageServer): Promise<void> {
  await expect.poll(() => page.evaluate("window.handled")).toBe(server.sent);
}

/** Presses at one place, goes to another in a few steps, and lets go. */
export async function drag(page: Page, from: [number, number], to: [number, number], button?: "right"): Promise<void> {
  await page.mouse.move(...from);
  await page.mouse.down({ button });
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up({ button });
}
