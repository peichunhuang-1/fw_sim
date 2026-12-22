// Browser entry point for the interactive 2D/3D World Editor webview.

import type { EditorToHostMessage, HostToEditorMessage } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { InspectorDeps, renderInspector, renderPalette } from "./inspector";
import { bindEditorInteractions } from "./interactions";
import { draw2d } from "./renderer_2d";
import { draw3d } from "./renderer_3d";
import { createEditorState } from "./state";

const vscode = acquireVsCodeApi();
const post = (msg: EditorToHostMessage): void => vscode.postMessage(msg);

const canvas = byId<HTMLCanvasElement>("canvas");
const ctx = canvas.getContext("2d");
if (!ctx) throw new Error("2D canvas context unavailable");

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
  post,
};

function draw(): void {
  if (!ctx) return;
  if (st.mode === "3d") draw3d(ctx, canvas, st);
  else draw2d(ctx, canvas, st);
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
  renderPalette: () => renderPalette(st, inspectorDeps),
  renderInspector: () => renderInspector(st, inspectorDeps),
  post,
});

window.addEventListener("message", (ev: MessageEvent<HostToEditorMessage>) => {
  const m = ev.data;
  if (m.type === "snapshot") {
    const prev = st.snapshot;
    st.snapshot = m.snapshot;
    // Preserve live pose under the pointer while dragging; disk snapshot lags behind active drags.
    if (prev && st.drag && (st.drag.type === "move" || st.drag.type === "rotate")) {
      if (st.drag.kind === "object") {
        const live = prev.objects[st.drag.name];
        const next = st.snapshot.objects[st.drag.name];
        if (live && next) {
          next.position = live.position;
          next.yaw = live.yaw;
        }
      } else {
        const live = prev.robots[st.drag.name];
        const next = st.snapshot.robots[st.drag.name];
        if (live && next) {
          next.position = live.position;
          next.yaw = live.yaw;
        }
      }
    }
    const prevSel =
      prev && st.selected
        ? JSON.stringify(st.selected.kind === "object" ? prev.objects[st.selected.name] : prev.robots[st.selected.name])
        : undefined;
    if (m.select) st.selected = m.select;
    if (st.selected) {
      const exists =
        st.selected.kind === "object"
          ? Boolean(st.snapshot.objects[st.selected.name])
          : Boolean(st.snapshot.robots[st.selected.name]);
      if (!exists) st.selected = null;
    }
    updateToolbar();
    renderPalette(st, inspectorDeps);
    const editing = inspectorEl.contains(document.activeElement) && document.activeElement !== inspectorEl;
    const selNow = st.selected
      ? JSON.stringify(
          st.selected.kind === "object" ? st.snapshot.objects[st.selected.name] : st.snapshot.robots[st.selected.name],
        )
      : undefined;
    if (!(editing && !m.select && selNow === prevSel)) renderInspector(st, inspectorDeps);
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
