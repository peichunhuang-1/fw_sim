// Browser entry point of the World Editor's page: puts its parts together, and deals with what the host says.

import type { EditorToHostMessage, HostToEditorMessage } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { Controls } from "./controls";
import { GripsOver } from "./grips";
import type { HandDeps } from "./hand";
import { Inspector } from "./inspector";
import { Models } from "./models";
import { Names } from "./names";
import { Palette } from "./palette";
import { Plan } from "./plan";
import { type Look, Preview3d } from "./renderer_3d";
import { createEditorState, select, startView, takeSnapshot } from "./state";

const vscode = acquireVsCodeApi();
const post = (m: EditorToHostMessage): void => vscode.postMessage(m);

const wrap = byId("canvasWrap");
const planEl = byId<HTMLDivElement>("plan");
const solid = byId<HTMLCanvasElement>("solid");
const noWebgl = byId("noWebgl");
const lookEl = byId("look");
const lookPicture = byId<HTMLCanvasElement>("lookPicture");
const grid = byId<HTMLSelectElement>("gridSnap");

const st = createEditorState();
const gridStep = () => Number(grid.value) || 0;
const names = new Names(byId<HTMLCanvasElement>("names"));
const grips = new GripsOver(byId<HTMLDivElement>("grips"));
type Snapshot = Extract<HostToEditorMessage, { type: "snapshot" }>;
/** What came while the mouse held something: that is ahead of it. */
let missed: Snapshot | undefined;

/** What is selected changed. */
function selected(): void {
  inspector.show();
  controls.show();
  if (st.mode === "3d") return draw();
  plan.mark();
  const look = looking(); // which may be what the preview is made for
  preview?.hide(look);
}

const has3d = () => st.mode === "3d" && !!preview;
const inspector = new Inspector(byId("inspector"), st, { post, selected, moved: draw, has3d });
const mouse: HandDeps = {
  post,
  gridStep,
  selected,
  held: () => {
    draw();
    inspector.show();
  },
  settled: (told) => {
    const last = missed;
    missed = undefined;
    if (last && !told) take(last);
  },
};
const plan = new Plan(planEl, names, grips, st, {
  ...mouse,
  pointed: (x, y) => (byId("hudCursor").textContent = `x ${x.toFixed(2)}  y ${y.toFixed(2)}`),
});
/** Made when it is first looked at; null: this VS Code has no WebGL (hardware acceleration is off, say). */
let preview: Preview3d | null | undefined;
/** The mouse where the world is shown now. */
const hand = () => (st.mode === "2d" ? plan.hand : preview?.hand);

const palette = new Palette(st, {
  post,
  gridStep,
  dropPoint: (ev) => (st.mode === "2d" ? plan : preview)?.pointOf(ev) ?? [st.view.cx, st.view.cy],
});
const controls = new Controls(st, {
  post,
  changed: () => {
    if (st.mode === "3d" && preview === undefined) preview = openPreview();
    controls.show();
    if (!st.selected.length) inspector.show(); // the keys are others in 3D
    draw();
  },
  resetView: () => {
    st.view = startView();
    preview?.reset();
    draw();
  },
  escape: () => {
    if (hand()?.cancel() || !st.selected.length) return;
    select(st, []);
    selected();
  },
  cancelDrag: () => {
    hand()?.cancel();
  },
  has3d,
});

let soon = 0;
/** They come one by one: what does so before the next picture is shown at once. */
const models = new Models(post, () => {
  cancelAnimationFrame(soon);
  soon = requestAnimationFrame(draw);
});

const files = { model: models.files, picture: palette.pictures };

function openPreview(): Preview3d | null {
  const gl = solid.getContext("webgl2", { antialias: true });
  return gl ? new Preview3d(gl, names, grips, models, st, mouse) : null;
}

/** Puts what the view that is selected sees in the corner, if it is just one: above the plan as above the preview. */
function looking(): Look | undefined {
  const [of, other] = st.selected;
  const isView = of?.kind === "view" && !other && st.world?.has(of);
  if (isView && preview === undefined) preview = openPreview();
  lookEl.hidden = !isView || !preview;
  if (lookEl.hidden) return undefined;
  byId("lookName").textContent = of.name;
  return { of, on: lookPicture };
}

/** Shows the world as the page has it now. */
function draw(): void {
  const is3d = st.mode === "3d";
  if (is3d && preview === undefined) preview = openPreview();
  const active3d = is3d && !!preview;
  planEl.hidden = is3d;
  solid.hidden = !active3d;
  byId("grips").hidden = is3d && !preview;
  noWebgl.hidden = !is3d || !!preview;
  byId("tools").hidden = !active3d;
  byId("hudCursor").hidden = is3d; // a place in the plan
  byId("hudHint").hidden = !noWebgl.hidden;
  const look = looking();
  if (!is3d) {
    preview?.hide(look);
    plan.show();
  } else if (preview) preview.show(look);
  else names.clear();
}

function take(m: Snapshot): void {
  takeSnapshot(st, m.snapshot, m.select);
  controls.show();
  palette.show();
  inspector.refresh();
  draw();
}

window.addEventListener("message", (ev: MessageEvent<HostToEditorMessage>) => {
  const m = ev.data;
  if (m.type === "snapshot") {
    if (hand()?.busy) missed = { ...m, select: m.select ?? missed?.select };
    else take(m);
  } else if (m.type === "focus") {
    const { world } = st;
    if (!world?.has(m.ref)) return;
    const part = m.part && world.objectAt(m.part) ? m.part : undefined; // the list it is from may be an older one
    select(st, [m.ref], part);
    const { p } = (part && world.assembly(m.ref).frames[part]) || world.pose(m.ref);
    [st.view.cx, st.view.cy] = p;
    selected();
    draw();
    preview?.lookAt(p);
  } else void files[m.kind].take(m);
});

// what the view sees is in the other corner once the mouse comes to it: there is something below it too
wrap.addEventListener(
  "pointermove",
  ({ clientX: x, clientY: y }) => {
    const { left, right, top, bottom } = lookEl.getBoundingClientRect();
    if (x > left && x < right && y > top && y < bottom) lookEl.classList.toggle("left");
  },
  { capture: true },
);
wrap.addEventListener("contextmenu", (ev) => ev.preventDefault()); // the right button moves the view
new ResizeObserver(() => (st.mode === "2d" ? plan.look() : draw())).observe(wrap);
// another theme has other colours
new MutationObserver(draw).observe(document.body, { attributes: true, attributeFilter: ["class"] });
inspector.show();
post({ type: "ready" });
