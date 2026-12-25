// Browser entry point of the World Editor's page: puts its parts together, and deals with what the host says.

import type { EditorToHostMessage, HostToEditorMessage } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { Controls } from "./controls";
import { Inspector } from "./inspector";
import { Names } from "./names";
import { Palette } from "./palette";
import { Plan } from "./plan";
import { Preview3d } from "./renderer_3d";
import { createEditorState, entryOf, select, startView, takeSnapshot } from "./state";

const vscode = acquireVsCodeApi();
const post = (m: EditorToHostMessage): void => vscode.postMessage(m);

const wrap = byId("canvasWrap");
const planEl = byId<HTMLDivElement>("plan");
const solid = byId<HTMLCanvasElement>("solid");
const noWebgl = byId("noWebgl");
const grid = byId<HTMLSelectElement>("gridSnap");
const inspectorEl = byId("inspector");

const st = createEditorState();
const gridStep = () => Number(grid.value) || 0;
const names = new Names(byId<HTMLCanvasElement>("names"));
type Snapshot = Extract<HostToEditorMessage, { type: "snapshot" }>;
/** What came while the mouse held something: that is ahead of it. */
let held: Snapshot | undefined;

/** What is selected changed. */
function selected(): void {
  inspector.show();
  controls.show();
  if (st.mode === "2d") plan.mark();
  else draw();
}

const inspector = new Inspector(inspectorEl, st, { post, selected, moved: draw });
const plan = new Plan(planEl, names, st, {
  post,
  gridStep,
  selected,
  settled: (told) => {
    const missed = held;
    held = undefined;
    if (missed && !told) take(missed);
  },
  pointed: (x, y) => (byId("hudCursor").textContent = `x ${x.toFixed(2)}  y ${y.toFixed(2)}`),
});
const palette = new Palette(st, {
  post,
  gridStep,
  dropPoint: (ev) => (st.mode === "2d" ? plan.pointOf(ev) : [st.view.cx, st.view.cy]),
});
const controls = new Controls(st, {
  post,
  changed: () => {
    controls.show();
    draw();
  },
  resetView: () => {
    st.view = startView();
    preview?.reset();
    draw();
  },
  escape: () => {
    if (plan.cancel() || !st.selected.length) return;
    select(st, []);
    selected();
  },
});

/** Made when it is first looked at; null: this VS Code has no WebGL (hardware acceleration is off, say). */
let preview: Preview3d | null | undefined;

function openPreview(): Preview3d | null {
  const gl = solid.getContext("webgl2", { antialias: true });
  return gl ? new Preview3d(gl, names) : null;
}

/** Shows the world as the page has it now. */
function draw(): void {
  const is3d = st.mode === "3d";
  if (is3d && preview === undefined) preview = openPreview();
  planEl.hidden = is3d;
  solid.hidden = !is3d || !preview;
  noWebgl.hidden = !is3d || !!preview;
  byId("hudCursor").hidden = is3d; // a place in the plan
  byId("hudHint").hidden = !noWebgl.hidden;
  if (!is3d) {
    preview?.hide();
    plan.show();
  } else if (preview) preview.show(st);
  else names.clear();
}

function take(m: Snapshot): void {
  const before = inspector.key();
  takeSnapshot(st, m.snapshot, m.select);
  controls.show();
  palette.show();
  // a snapshot that leaves what the inspector shows as it was does not take away what is being typed
  if (!inspectorEl.contains(document.activeElement) || inspector.key() !== before) inspector.show();
  draw();
}

window.addEventListener("message", (ev: MessageEvent<HostToEditorMessage>) => {
  const m = ev.data;
  if (m.type === "snapshot") {
    if (plan.busy) held = { ...m, select: m.select ?? held?.select };
    else take(m);
  } else if (m.type === "focus") {
    const o = entryOf(st.snapshot, m.ref);
    if (!o) return;
    select(st, [m.ref]);
    [st.view.cx, st.view.cy] = o.position;
    selected();
    draw();
  }
});

wrap.addEventListener("contextmenu", (ev) => ev.preventDefault()); // the right button moves the view
new ResizeObserver(() => (st.mode === "2d" ? plan.look() : draw())).observe(wrap);
// another theme has other colours
new MutationObserver(draw).observe(document.body, { attributes: true, attributeFilter: ["class"] });
inspector.show();
post({ type: "ready" });
