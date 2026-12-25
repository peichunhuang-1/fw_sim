// Canvas pointer/wheel/drop interactions, toolbar controls, and keyboard shortcuts for the World Editor webview.

import { snapValue } from "../../shared/format";
import type { EditorToHostMessage, PrimitivePaletteKind } from "../../shared/webview_protocol";
import { byId, onActivate } from "../dom";
import {
  canDelete,
  canDuplicate,
  clamp,
  DEFAULT_CAM2D,
  DEFAULT_CAM3D,
  type EditorState,
  entryOf,
  hitTest2d,
  rad2deg,
  screenToWorld,
} from "./state";

export const PREVIEW_EVERY_MS = 50; // while dragging, the running world follows at most this often

export interface InteractionDeps {
  canvas: HTMLCanvasElement;
  hudCursor: HTMLElement;
  hudHint: HTMLElement;
  assetSearchEl: HTMLInputElement;
  gridStep: () => number;
  draw: () => void;
  renderPalette: () => void;
  renderInspector: () => void;
  post: (msg: EditorToHostMessage) => void;
}

export function bindEditorInteractions(st: EditorState, deps: InteractionDeps): void {
  const { canvas } = deps;
  const snap = (v: number) => snapValue(v, deps.gridStep());

  // Primitive palette clicks & drag
  for (const el of document.querySelectorAll<HTMLElement>("#primPalette .palette-item")) {
    const kind = el.dataset.kind as PrimitivePaletteKind | undefined;
    if (!kind) continue;
    onActivate(el, () => {
      deps.post({ type: "addObject", kind, x: snap(st.cam2d.cx), y: snap(st.cam2d.cy) });
    });
    el.addEventListener("dragstart", (ev) => {
      ev.dataTransfer?.setData("application/x-fw-sim", JSON.stringify({ kind }));
    });
  }

  canvas.addEventListener("dragover", (ev) => {
    ev.preventDefault();
  });
  canvas.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const raw = ev.dataTransfer?.getData("application/x-fw-sim");
    if (!raw) return;
    const payload = JSON.parse(raw) as { kind: PrimitivePaletteKind | "asset"; ref?: string };
    const rect = canvas.getBoundingClientRect();
    const [wx, wy] =
      st.mode === "2d"
        ? screenToWorld(canvas, st.cam2d, ev.clientX - rect.left, ev.clientY - rect.top)
        : [st.cam2d.cx, st.cam2d.cy];
    deps.post({ type: "addObject", kind: payload.kind, ref: payload.ref, x: snap(wx), y: snap(wy) });
  });

  // Mouse interactions on canvas
  canvas.addEventListener("mousedown", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    if (st.mode === "3d") {
      st.drag = { type: "orbit3d", sx, sy, yaw0: st.cam3d.yaw, pitch0: st.cam3d.pitch };
      return;
    }
    const hit = ev.button === 0 ? hitTest2d(canvas, st, sx, sy) : null;
    if (!hit) {
      if (ev.button === 0) {
        st.selected = null;
        st.extra = [];
        deps.renderInspector();
        deps.draw();
      }
      st.drag = { type: "pan2d", sx, sy, cx0: st.cam2d.cx, cy0: st.cam2d.cy };
      return;
    }
    if (ev.shiftKey && hit.kind === "object" && st.selected?.kind === "object" && hit.name !== st.selected.name) {
      st.extra = st.extra.includes(hit.name) ? st.extra.filter((n) => n !== hit.name) : [...st.extra, hit.name];
      deps.renderInspector();
      deps.draw();
      return;
    }
    const again = st.selected?.kind === hit.kind && st.selected.name === hit.name;
    if (!again) {
      st.extra = [];
      st.selected = { kind: hit.kind, name: hit.name };
    }
    deps.renderInspector();
    deps.draw();
    const snapState = st.snapshot;
    if (!snapState) return;
    const entry = entryOf(snapState, hit);
    if (!entry) return;
    const [wx, wy] = screenToWorld(canvas, st.cam2d, sx, sy);
    if (hit.part === "rotate") {
      st.drag = { type: "rotate", kind: hit.kind, name: hit.name, changed: false };
    } else {
      st.drag = {
        type: "move",
        kind: hit.kind,
        name: hit.name,
        offX: entry.position[0] - wx,
        offY: entry.position[1] - wy,
        changed: false,
        ...(again ? { part: hit.child ?? hit.name } : {}),
      };
    }
  });

  window.addEventListener("mousemove", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    if (st.mode === "2d") {
      const [wx, wy] = screenToWorld(canvas, st.cam2d, sx, sy);
      deps.hudCursor.textContent = `x ${wx.toFixed(2)}  y ${wy.toFixed(2)}`;
    }
    const drag = st.drag;
    const snapState = st.snapshot;
    if (!drag || !snapState || drag.type === "joint") return;
    if (drag.type === "orbit3d") {
      st.cam3d.yaw = drag.yaw0 - (sx - drag.sx) * 0.01;
      st.cam3d.pitch = clamp(drag.pitch0 + (sy - drag.sy) * 0.01, 0.1, 1.45);
      deps.draw();
      return;
    }
    if (drag.type === "pan2d") {
      st.cam2d.cx = drag.cx0 - (sx - drag.sx) / st.cam2d.ppm;
      st.cam2d.cy = drag.cy0 + (sy - drag.sy) / st.cam2d.ppm;
      deps.draw();
      return;
    }
    const entry = entryOf(snapState, drag);
    if (!entry) return;
    const [wx, wy] = screenToWorld(canvas, st.cam2d, sx, sy);
    if (drag.type === "move") {
      const nx = snap(wx + drag.offX);
      const ny = snap(wy + drag.offY);
      if (nx === entry.position[0] && ny === entry.position[1]) return;
      entry.position[0] = nx;
      entry.position[1] = ny;
    } else {
      const deg = rad2deg(Math.atan2(wy - entry.position[1], wx - entry.position[0]));
      const yaw = ev.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
      if (yaw === (entry.yaw ?? 0)) return;
      entry.yaw = yaw;
    }
    drag.changed = true;
    deps.draw();
    const now = performance.now();
    if (drag.kind === "object" && now - st.lastPreviewTs > PREVIEW_EVERY_MS) {
      st.lastPreviewTs = now;
      deps.post({ type: "previewPose", name: drag.name, position: entry.position, yaw: entry.yaw ?? 0 });
    }
  });

  window.addEventListener("mouseup", () => {
    const d = st.drag;
    if (d?.type === "joint") return; // its slider says when it is let go
    st.drag = null;
    const snapState = st.snapshot;
    if (!d || !snapState) return;
    if (d.type === "move" && !d.changed && d.part && st.selected?.name === d.name) {
      const { kind, name } = d; // a second click on a group is on what is under it; beside its parts, on the whole
      st.selected = { kind, name, ...(d.part !== name ? { part: d.part } : {}) };
      deps.renderInspector();
      deps.draw();
    }
    if ((d.type === "move" || d.type === "rotate") && d.changed) {
      deps.renderInspector();
      if (d.kind === "object") {
        const entry = snapState.objects[d.name];
        if (entry) deps.post({ type: "commitPose", name: d.name, position: entry.position, yaw: entry.yaw ?? 0 });
      } else {
        const entry = snapState.robots[d.name];
        if (entry) deps.post({ type: "updateRobot", name: d.name, robot: entry });
      }
    }
  });

  canvas.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      if (st.mode === "3d") {
        st.cam3d.dist = clamp(st.cam3d.dist * (ev.deltaY > 0 ? 1.12 : 0.89), 2, 60);
        deps.draw();
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const [wx0, wy0] = screenToWorld(canvas, st.cam2d, sx, sy);
      st.cam2d.ppm = clamp(st.cam2d.ppm * (ev.deltaY > 0 ? 0.88 : 1.14), 8, 240);
      const [wx1, wy1] = screenToWorld(canvas, st.cam2d, sx, sy);
      st.cam2d.cx += wx0 - wx1;
      st.cam2d.cy += wy0 - wy1;
      deps.draw();
    },
    { passive: false },
  );

  // Toolbar controls
  const mode2d = byId<HTMLButtonElement>("mode2d");
  const mode3d = byId<HTMLButtonElement>("mode3d");
  mode2d.addEventListener("click", () => {
    st.mode = "2d";
    mode2d.classList.add("active");
    mode3d.classList.remove("active");
    deps.hudHint.textContent = "Drag to move · Handle to rotate · Scroll to zoom · Drag empty to pan";
    deps.draw();
  });
  mode3d.addEventListener("click", () => {
    st.mode = "3d";
    mode3d.classList.add("active");
    mode2d.classList.remove("active");
    deps.hudHint.textContent = "3D perspective · Drag to orbit · Scroll to zoom";
    deps.draw();
  });
  byId<HTMLButtonElement>("btnResetView").addEventListener("click", () => {
    st.cam2d = DEFAULT_CAM2D();
    st.cam3d = DEFAULT_CAM3D();
    deps.draw();
  });
  byId<HTMLButtonElement>("btnUndo").addEventListener("click", () => deps.post({ type: "undo" }));
  byId<HTMLButtonElement>("btnRedo").addEventListener("click", () => deps.post({ type: "redo" }));
  byId<HTMLButtonElement>("btnDup").addEventListener("click", () => {
    if (st.selected && canDuplicate(st)) deps.post({ type: "duplicateObject", name: st.selected.name });
  });
  byId<HTMLButtonElement>("btnDel").addEventListener("click", () => {
    if (st.selected && canDelete(st))
      deps.post({ type: "deleteSelection", kind: st.selected.kind, name: st.selected.name });
  });
  byId<HTMLButtonElement>("btnPauseToggle").addEventListener("click", () => deps.post({ type: "togglePause" }));
  byId<HTMLButtonElement>("btnInstallLib").addEventListener("click", () =>
    deps.post({ type: "openCommand", command: "fwSim.installLibrary" }),
  );
  byId<HTMLButtonElement>("btnImportFile").addEventListener("click", () =>
    deps.post({ type: "openCommand", command: "fwSim.importAssetFile" }),
  );
  deps.assetSearchEl.addEventListener("input", deps.renderPalette);

  // Keyboard shortcuts (ignore when typing in an input)
  window.addEventListener("keydown", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      deps.post({ type: ev.shiftKey ? "redo" : "undo" });
    } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "y") {
      ev.preventDefault();
      deps.post({ type: "redo" });
    } else if ((ev.key === "Delete" || ev.key === "Backspace") && st.selected && canDelete(st)) {
      ev.preventDefault();
      deps.post({ type: "deleteSelection", kind: st.selected.kind, name: st.selected.name });
    } else if (ev.key.toLowerCase() === "d" && st.selected && canDuplicate(st)) {
      ev.preventDefault();
      deps.post({ type: "duplicateObject", name: st.selected.name });
    }
  });
}
