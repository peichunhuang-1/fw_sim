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
  views: string[];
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
    const count = (all: string[], what: string) => `${all.length} ${what}${all.length === 1 ? "" : "s"}`;
    const all = [
      count(h.objects, "object"),
      count(h.robots, "robot"),
      ...(h.views.length ? [count(h.views, "view")] : []),
    ];
    const [, kind, name] = /^(Object|Layout|Robot|View) · (.*)$/.exec(inspected.current) ?? [];
    return (
      counts.current === all.join(" · ") &&
      (!kind || !!{ Object: h.objects, Layout: h.layout, Robot: h.robots, View: h.views }[kind]?.includes(name))
    );
  }).within(3, "seconds"),
);

const looked = extract((state) => {
  const look = state.document.querySelector<HTMLElement>("#look");
  return look && !look.hidden ? (state.document.querySelector("#lookName")?.textContent ?? "") : "";
});
/** What a view sees is shown while that one is selected, and only then. */
export const aViewIsLookedThrough = always(
  eventually(() => looked.current === (/^View · (.*)$/.exec(inspected.current)?.[1] ?? "")).within(3, "seconds"),
);

/** Places on the floor: the corners of a grid the objects are likely to be on. */
const places = (): Point[] => {
  const c = canvas.current;
  if (!c) return [];
  const at = (x: number, y: number) => ({ x: c.x + c.width / 2 + x * 48, y: c.y + c.height / 2 - y * 48 });
  return [
    ...[at(-2, 0), at(2, 1), at(0, 2), at(0, -2), at(0, 0), at(1, 1), at(-3, 2), at(-1.05, 0)],
    ...[at(0.5, 2.1), at(1, -3.5), at(3, -1.5), at(0, -3.5)], // a lamp on the desk, a wall, a row, a plank on the wall
    ...[at(-4.5, -3), at(-4.5, -1.7), at(-4.9, -1.93)], // a wall, a door in it, the leaf there
    ...[at(4.8, 0.95), at(4.2, -2.5), at(6, 0.95)], // a room's wall, a fence, a sign in the room's door
    ...[at(-5.5, -3.8), at(-1.5, -2), at(0.6, 1.6), at(-1.7, 0.5)], // views: a fixed one, one behind a robot, two on things
  ];
};

/** Where a click would open a list of the browser's own (a <select>), which a headless browser does not get out of. */
const lists = extract((state) =>
  [...state.document.querySelectorAll("select, label[for]")]
    .filter((el) => el.tagName === "SELECT" || (el as HTMLLabelElement).control?.tagName === "SELECT")
    .map((el) => {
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
/** What a list would do: another choice, and the page told of it; and applied, if it is one of a thing's fields. */
const choose = registerCustomAction("choose", async (document, _window, i: number, value: string) => {
  const list = document.querySelectorAll<HTMLSelectElement>("#gridSnap, #inspector select")[i];
  if (!list) return;
  list.value = value;
  for (const type of ["input", "change"]) list.dispatchEvent(new Event(type, { bubbles: true }));
  list.form?.requestSubmit();
});
const offered = extract((state) =>
  [...state.document.querySelectorAll<HTMLSelectElement>("#gridSnap, #inspector select")].map((list) =>
    [...list.options].filter((o) => !o.disabled).map((o) => o.value),
  ),
);
export const choices = actions(() => offered.current.flatMap((values, i) => values.map((value) => choose(i, value))));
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
  const mask = held.button === 2 ? 2 : 1;
  const drag = async (start: At, end: At, given: boolean): Promise<void> => {
    const pressed = document.elementFromPoint(...start); // as the mouse: what is on top there
    const say = (pType: string, mType: string, part: number, buttons: number) => {
      const [clientX, clientY] = start.map((v, i) => v + part * (end[i] - v));
      const base = { bubbles: true, cancelable: true, clientX, clientY, buttons, ...held };
      pressed?.dispatchEvent(new PointerEvent(pType, { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      pressed?.dispatchEvent(new MouseEvent(mType, base));
    };
    say("pointerdown", "mousedown", 0, mask);
    for (const part of [0.3, 0.7, 1]) {
      await new Promise((r) => setTimeout(r, 8));
      say("pointermove", "mousemove", part, mask);
    }
    if (given) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    say("pointerup", "mouseup", 1, 0);
  };
  if (select) await drag(select, select, false);
  await drag(from, to, !!escape);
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
/** Where there is something to take hold of what is selected by, on the page: that Konva draws, and knows. */
const grips = extract((state): At[] => {
  interface Node {
    isVisible: () => boolean;
    getAbsolutePosition: () => { x: number; y: number };
  }
  interface Stage {
    container: () => HTMLElement;
    find: (names: string) => Node[];
  }
  const { stages = [] } = (state.window as unknown as { Konva?: { stages: Stage[] } }).Konva ?? {};
  return stages.flatMap((stage) => {
    const { left, top, width, height } = stage.container().getBoundingClientRect();
    return stage
      .find(".grip, .rotater")
      .filter((node) => node.isVisible())
      .map((node) => node.getAbsolutePosition())
      .filter(({ x, y }) => x > 0 && x < width && y > 0 && y < height) // of nothing selected it is far away
      .map(({ x, y }): At => [left + x, top + y]);
  });
});
export const pull = actions(() =>
  grips.current.flatMap((from) => {
    const by = (dx: number, dy: number): At => [from[0] + dx, from[1] + dy];
    return [
      ...[by(48, 0), by(-31, 0), by(0, 40), by(5, -29), by(-200, 170)].map((to) => mouse(from, to, {})),
      mouse(from, by(30, -40), { ctrlKey: true }),
      mouse(from, by(-40, -30), { shiftKey: true }),
      mouse(from, by(24, 24), { escape: true }),
    ];
  }),
);
/** A thing is selected, and pulled at once where one of 1 m has its sides and corners. */
export const selectAndPull = actions(() =>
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
const PRESSED = "#inspector button, #inspector input[type=checkbox]";
const FILLED = "#inspector input[type=number], #inspector input[type=text]";
const inspector = extract((state) => ({
  pressed: state.document.querySelectorAll(PRESSED).length,
  filled: [...state.document.querySelectorAll<HTMLInputElement>(FILLED)].map((input) => input.type),
}));
const press = registerCustomAction("press", async (document, _window, i: number) => {
  const it = document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(PRESSED)[i];
  it?.click();
  if (it?.type === "checkbox") it.form?.requestSubmit();
});
const fill = registerCustomAction("fill", async (document, _window, i: number, value: string) => {
  const input = document.querySelectorAll<HTMLInputElement>(FILLED)[i];
  if (!input) return;
  input.value = value;
  for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true }));
  input.form?.requestSubmit();
});
const VALUES: Record<string, string[]> = {
  number: ["1", "0.35", "-2.5", "30", "0", ""],
  text: ["door", "hatch", "2", "a/b", ""],
};
export const inInspector = actions(() => [
  ...Array.from({ length: inspector.current.pressed }, (_, i) => press(i)),
  ...inspector.current.filled.flatMap((type, i) => VALUES[type].map((value) => fill(i, value))),
]);
/** The plan or the 3D preview, and what there is on what is selected in that. */
const button = registerCustomAction("button", async (document, _window, id: string) =>
  document.querySelector<HTMLElement>(id)?.click(),
);
export const modes = actions(() => ["#mode2d", "#mode3d", "#mode3d"].map((id) => button(id)));
export const tools = actions(() => ["#toolMove", "#toolTurn", "#toolShape"].map((id) => button(id)));
export const keys = actions(() => [
  { PressKey: { code: 68 } }, // D
  { PressKey: { code: 46 } }, // Delete
  { PressKey: { code: 90, ctrl: true } },
  { PressKey: { code: 90, ctrl: true, shift: true } },
  { PressKey: { code: 76 } }, // L
  ...[87, 69, 82].map((code) => ({ PressKey: { code } })), // W, E, R: the tools of the 3D preview
  { PressKey: { code: 27 } }, // Escape
]);
