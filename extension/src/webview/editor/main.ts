// Browser entry point for the interactive 2D/3D World Editor webview.

import { jointStart, objectAt } from "../../shared/assembly";
import type { EditorToHostMessage, HostToEditorMessage } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { type InspectorDeps, renderInspector, renderPalette } from "./inspector";
import { bindEditorInteractions } from "./interactions";
import { draw2d } from "./renderer_2d";
import { Preview3d } from "./renderer_3d";
import { createEditorState, entryOf, setJointStart } from "./state";

const vscode = acquireVsCodeApi();
const post = (msg: EditorToHostMessage): void => vscode.postMessage(msg);

const canvas = byId<HTMLCanvasElement>("canvas");
const ctx = canvas.getContext("2d");
if (!ctx) throw new Error("2D canvas context unavailable");

const solidCanvas = byId<HTMLCanvasElement>("solid");
const noWebgl = byId<HTMLElement>("noWebgl");
const wrap = byId<HTMLElement>("canvasWrap");
const inspectorEl = byId<HTMLElement>("inspector");
const assetListEl = byId<HTMLElement>("assetList");
const assetSearchEl = byId<HTMLInputElement>("assetSearch");
const hudCursor = byId<HTMLElement>("hudCursor");
const hudCounts = byId<HTMLElement>("hudCounts");
const hudHint = byId<HTMLElement>("hudHint");
const rtStatus = byId<HTMLElement>("rtPill");
const rtLabel = byId<HTMLElement>("rtLabel");
const btnPauseToggle = byId<HTMLButtonElement>("btnPauseToggle");
const btnUndo = byId<HTMLButtonElement>("btnUndo");
const btnRedo = byId<HTMLButtonElement>("btnRedo");
const btnDup = byId<HTMLButtonElement>("btnDup");
const btnDel = byId<HTMLButtonElement>("btnDel");
const gridSnapEl = byId<HTMLSelectElement>("gridSnap");

const st = createEditorState();
const gridStep = () => Number(gridSnapEl.value) || 0;

const inspectorDeps: InspectorDeps = {
  inspectorEl,
  assetListEl,
  assetSearchEl,
  btnDup,
  btnDel,
  gridStep,
  draw,
  post,
};

/** Made when it is first looked at; null: this VS Code has no WebGL (hardware acceleration is off, say). */
let preview: Preview3d | null | undefined;

function openPreview(): Preview3d | null {
  const gl = solidCanvas.getContext("webgl2", { antialias: true });
  return gl && ctx ? new Preview3d(gl, canvas, ctx) : null;
}

function draw(): void {
  if (!ctx) return;
  const solid = st.mode === "3d";
  if (solid && preview === undefined) preview = openPreview();
  solidCanvas.hidden = !solid || !preview;
  noWebgl.hidden = !solid || !!preview;
  hudCursor.hidden = solid; // a place in the plan
  hudHint.hidden = !noWebgl.hidden;
  if (!solid) {
    preview?.hide();
    draw2d(ctx, canvas, st);
  } else if (preview) preview.show(st);
  else ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
}

function updateToolbar(): void {
  const snap = st.snapshot;
  if (!snap) return;
  btnUndo.disabled = !snap.canUndo;
  btnRedo.disabled = !snap.canRedo;
  const nObj = Object.keys(snap.objects).length;
  const nRob = Object.keys(snap.robots).length;
  hudCounts.textContent = `${nObj} object${nObj === 1 ? "" : "s"} · ${nRob} robot${nRob === 1 ? "" : "s"}`;
  const rt = snap.runtime;
  const phase = rt.running ? (rt.paused ? "paused" : "running") : "stopped";
  rtStatus.className = `rt-status ${phase}`;
  rtLabel.textContent = `${rt.backend} · ${phase}`;
  btnPauseToggle.style.display = rt.running ? "" : "none";
  btnPauseToggle.textContent = rt.paused ? "Resume" : "Pause";
}

function resizeCanvas(): void {
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

new ResizeObserver(resizeCanvas).observe(wrap);

bindEditorInteractions(st, {
  canvas,
  hudCursor,
  hudHint,
  assetSearchEl,
  gridStep,
  draw,
  resetPreview: () => preview?.reset(),
  renderPalette: () => renderPalette(st, inspectorDeps),
  renderInspector: () => renderInspector(st, inspectorDeps),
  post,
});

window.addEventListener("message", (ev: MessageEvent<HostToEditorMessage>) => {
  const m = ev.data;
  if (m.type === "snapshot") {
    const shown = () =>
      st.selected &&
      JSON.stringify([st.selected, entryOf(st.snapshot, st.selected), st.snapshot?.problems[st.selected.name]]);
    const before = shown();
    const prev = st.snapshot;
    st.snapshot = m.snapshot;
    // what is under the pointer stays there: world.yaml lags behind a drag
    if (st.drag?.type === "move" || st.drag?.type === "rotate") {
      const live = entryOf(prev, st.drag);
      const next = entryOf(st.snapshot, st.drag);
      if (live && next) {
        next.position = live.position;
        next.yaw = live.yaw;
      }
    }
    if (st.drag?.type === "joint") {
      const live = prev && objectAt(prev.objects, st.drag.joint)?.joint;
      if (live) setJointStart(st.snapshot, st.drag.joint, jointStart(live));
    }
    const part = m.select?.name === st.selected?.name ? st.selected?.part : undefined;
    if (m.select) st.selected = { ...m.select, ...(part ? { part } : {}) };
    if (st.selected && !entryOf(st.snapshot, st.selected)) st.selected = null;
    if (st.selected?.part && !objectAt(st.snapshot.objects, st.selected.part)) delete st.selected.part;
    updateToolbar();
    renderPalette(st, inspectorDeps);
    // a snapshot that leaves what the inspector shows as it was does not take away what is being typed
    const typing = inspectorEl.contains(document.activeElement);
    if (!typing || shown() !== before) renderInspector(st, inspectorDeps);
    draw();
  } else if (m.type === "focusObject" && st.snapshot?.objects[m.name]) {
    const o = st.snapshot.objects[m.name];
    st.selected = { kind: "object", name: m.name };
    st.cam2d.cx = o.position[0];
    st.cam2d.cy = o.position[1];
    renderInspector(st, inspectorDeps);
    draw();
  }
});

resizeCanvas();
post({ type: "ready" });
