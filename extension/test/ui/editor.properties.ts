// What must hold in the World Editor's page whatever a user does, and how they use it (Bombadil's specification:
// explore.ts runs it).

import { always, eventually } from "@antithesishq/bombadil";
import { isAction, type Range } from "@antithesishq/bombadil/actions";
import { actions, extract, type Point, registerCustomAction } from "@antithesishq/bombadil/browser";
import { clicks, inputs, scroll } from "@antithesishq/bombadil/browser/defaults/actions";

export {
  noConsoleErrors,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

interface Host {
  broken: string[];
  edits: number;
  objects: string[];
  robots: string[];
}

const host = extract((state) => ((state.window as unknown as { test?: Host }).test ?? null) as never) as {
  current: Host | null;
};
const counts = extract((state) => state.document.querySelector("#hudCounts")?.textContent ?? "");
const inspected = extract((state) => state.document.querySelector("#inspector h3")?.textContent ?? "");
const canvas = extract((state) => {
  const r = state.document.querySelector("#canvas")?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
});

/** world.yaml stays a world, undo and redo bring back what was there, no edit fails without a reason (explore.ts). */
export const theWorldIsSound = always(() => !host.current?.broken.length);

/** The page comes to show what world.yaml says, and nothing that is no longer there is left in the inspector. */
export const thePageShowsTheWorld = always(
  eventually(() => {
    const h = host.current;
    if (!h) return true;
    const [objects, robots] = [h.objects.length, h.robots.length];
    const [, kind, name] = /^(Object|Robot) · (.*)$/.exec(inspected.current) ?? [];
    return (
      counts.current === `${objects} object${objects === 1 ? "" : "s"} · ${robots} robot${robots === 1 ? "" : "s"}` &&
      (!kind || (kind === "Object" ? h.objects : h.robots).includes(name))
    );
  }).within(3, "seconds"),
);

/** Places on the floor: the corners of a grid the objects are likely to be on. */
const places = (): Point[] => {
  const c = canvas.current;
  if (!c) return [];
  const at = (x: number, y: number) => ({ x: c.x + c.width / 2 + x * 48, y: c.y + c.height / 2 - y * 48 });
  return [at(-2, 0), at(2, 1), at(0, 2), at(0, -2), at(0, 0), at(1, 1), at(-3, 2), at(-1.05, 0)];
};

/** Where a click would open a list of the browser's own (a <select>), which a headless browser does not get out of. */
const lists = extract((state) =>
  [...state.document.querySelectorAll("select, label[for]")].map((el) => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    return { left, top, right, bottom };
  }),
);
export const click = clicks.filter((action) => {
  if (!isAction(action, "Click")) return true;
  const { x, y } = action.Click.point;
  const inside = (v: Range, low: number, high: number) => typeof v === "number" && v >= low && v <= high;
  return !lists.current.some((l) => inside(x, l.left, l.right) && inside(y, l.top, l.bottom));
});
/** What a list would do: another choice, and the page told of it. */
const choose = registerCustomAction("choose", async (document, _window, id: string, value: string) => {
  const list = document.querySelector<HTMLSelectElement>(id);
  if (!list) return;
  list.value = value;
  list.dispatchEvent(new Event("change", { bubbles: true }));
});
const hasCollision = extract((state) => state.document.querySelector("#inpCollision") !== null);
export const choices = actions(() => [
  ...["0", "0.1", "0.5", "1"].map((step) => choose("#gridSnap", step)),
  ...(hasCollision.current ? ["", "box", "coacd", "none"].map((mode) => choose("#inpCollision", mode)) : []),
]);
/** A joint's slider moved in one go, to `part` of its way, and let go or not yet. */
const slide = registerCustomAction("slide", async (document, _window, id: string, part: number, letGo: boolean) => {
  const slider = document.querySelector<HTMLInputElement>(id);
  if (!slider) return;
  slider.value = String(Number(slider.min) + part * (Number(slider.max) - Number(slider.min)));
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  if (letGo) slider.dispatchEvent(new Event("change", { bubbles: true }));
});
const sliders = extract((state) => state.document.querySelectorAll("#inspector input[type=range]").length);
export const joints = actions(() =>
  Array.from({ length: sliders.current }, (_, i) => [
    ...[0, 0.37, 1].map((part) => slide(`#slider${i}`, part, true)),
    slide(`#slider${i}`, 0.7, false),
  ]).flat(),
);
export const type = inputs;
export const wheel = scroll;
export const selectAndDrag = actions(() =>
  places().flatMap((from, i, all) => [
    { MouseDrag: { from, to: all[(i + 3) % all.length], steps: 6, delayMillis: 5 } },
    { MouseDrag: { from, to: { x: from.x + 1, y: from.y }, steps: 1, delayMillis: 0 } },
    { MouseDrag: { from, to: from, steps: 1, delayMillis: 0 } }, // a click, which goes on to a group's parts
  ]),
);
export const keys = actions(() => [
  { PressKey: { code: 68 } }, // D
  { PressKey: { code: 46 } }, // Delete
  { PressKey: { code: 90, ctrl: true } },
  { PressKey: { code: 90, ctrl: true, shift: true } },
]);
