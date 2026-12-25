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
  layout: string[];
  robots: string[];
}

const host = extract((state) => ((state.window as unknown as { test?: Host }).test ?? null) as never) as {
  current: Host | null;
};
const counts = extract((state) => state.document.querySelector("#hudCounts")?.textContent ?? "");
const inspected = extract((state) => state.document.querySelector("#inspector h3")?.textContent ?? "");
const canvas = extract((state) => {
  const r = state.document.querySelector("#canvasWrap")?.getBoundingClientRect();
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
    const [, kind, name] = /^(Object|Layout|Robot) · (.*)$/.exec(inspected.current) ?? [];
    return (
      counts.current === `${objects} object${objects === 1 ? "" : "s"} · ${robots} robot${robots === 1 ? "" : "s"}` &&
      (!kind || !!{ Object: h.objects, Layout: h.layout, Robot: h.robots }[kind]?.includes(name))
    );
  }).within(3, "seconds"),
);

/** Places on the floor: the corners of a grid the objects are likely to be on. */
const places = (): Point[] => {
  const c = canvas.current;
  if (!c) return [];
  const at = (x: number, y: number) => ({ x: c.x + c.width / 2 + x * 48, y: c.y + c.height / 2 - y * 48 });
  return [
    ...[at(-2, 0), at(2, 1), at(0, 2), at(0, -2), at(0, 0), at(1, 1), at(-3, 2), at(-1.05, 0)],
    ...[at(0.5, 2.1), at(1, -3.5), at(3, -1.5), at(0, -3.5)], // a lamp on the desk, a wall, a row, a plank on the wall
    ...[at(-1.5, 0.5), at(-2, 0.5), at(2.5, 1.5)], // where the handles of what is selected may be
  ];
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
const offered = extract((state) =>
  ["#gridSnap", "#inpCollision", "#selParent"].map((id) => ({
    id,
    values: [...(state.document.querySelector<HTMLSelectElement>(id)?.options ?? [])]
      .filter((o) => !o.disabled)
      .map((o) => o.value),
  })),
);
export const choices = actions(() =>
  offered.current.flatMap(({ id, values }) => values.map((value) => choose(id, value))),
);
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
/** The mouse as Bombadil's own does not have it: with a key held or another button, given up on the way, or pressed
 * first at `select`, so that handles are there. */
const mouse = registerCustomAction("mouse", async (document, _window, from: At, to: At, how: How) => {
  const { select, escape, ...held } = how;
  const drag = (start: At, end: At, given: boolean): void => {
    const pressed = document.elementFromPoint(...start); // as the mouse: what is on top there
    const say = (type: string, part: number, buttons: number) => {
      const [clientX, clientY] = start.map((v, i) => v + part * (end[i] - v));
      const event = { bubbles: true, cancelable: true, clientX, clientY, buttons, ...held };
      pressed?.dispatchEvent(new MouseEvent(type, event));
    };
    say("mousedown", 0, 1);
    for (const part of [0.3, 0.7, 1]) say("mousemove", part, 1);
    if (given) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    say("mouseup", 1, 0);
  };
  if (select) drag(select, select, false);
  drag(from, to, !!escape);
});
type At = [x: number, y: number];
type How = { ctrlKey?: true; shiftKey?: true; button?: 2; escape?: true; select?: At };
const pairs = (): { from: At; to: At }[] =>
  places().map((place, i, all) => {
    const [from, to] = [place, all[(i + 5) % all.length]].map(({ x, y }): At => [x, y]);
    return { from, to };
  });
export const dragOtherwise = actions(() =>
  pairs().flatMap(({ from, to }) => [
    mouse(from, to, { ctrlKey: true }),
    mouse(from, to, { shiftKey: true }),
    mouse(from, from, { shiftKey: true }), // one more is selected, or one less
    mouse(from, to, { button: 2 }),
    mouse(from, to, { escape: true }),
  ]),
);
/** By the side, the corner and the handle beside it that a thing of 1 m has, if it is one. */
export const pull = actions(() =>
  pairs().flatMap(({ from: [x, y], to }) =>
    [
      [24, 0],
      [24, -24],
      [-24, 24],
      [0, 24],
      [48, 0],
    ].map(([dx, dy], i) => mouse([x + dx, y + dy], i % 2 ? to : [x + 2 * dx, y + 3 * dy + 7], { select: [x, y] })),
  ),
);

/** What the inspector has: its buttons are few among all of the page, and what is selected is soon another thing. */
const inspector = extract((state) => ({
  buttons: state.document.querySelectorAll("#inspector button").length,
  numbers: state.document.querySelectorAll("#inspector input[type=number]").length,
}));
const press = registerCustomAction("press", async (document, _window, i: number) =>
  document.querySelectorAll<HTMLButtonElement>("#inspector button")[i]?.click(),
);
const fill = registerCustomAction("fill", async (document, _window, i: number, value: string) => {
  const input = document.querySelectorAll<HTMLInputElement>("#inspector input[type=number]")[i];
  if (!input) return;
  input.value = value;
  for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true }));
  document.querySelector<HTMLButtonElement>("#btnApply")?.click();
});
export const inInspector = actions(() => [
  ...Array.from({ length: inspector.current.buttons }, (_, i) => press(i)),
  ...Array.from({ length: inspector.current.numbers }, (_, i) =>
    ["1", "0.35", "-2.5", "30", "0", ""].map((value) => fill(i, value)),
  ).flat(),
]);
export const keys = actions(() => [
  { PressKey: { code: 68 } }, // D
  { PressKey: { code: 46 } }, // Delete
  { PressKey: { code: 90, ctrl: true } },
  { PressKey: { code: 90, ctrl: true, shift: true } },
  { PressKey: { code: 76 } }, // L
  { PressKey: { code: 27 } }, // Escape
]);
