// What can be placed: shapes, rooms and walls, and the installed assets, with a click, a key, or by dragging one onto the
// floor.

import { escapeHtml, snapValue } from "../../shared/format";
import type { EditorToHostMessage, PaletteKind } from "../../shared/webview_protocol";
import { byId, onActivate } from "../dom";
import type { EditorState } from "./state";

export interface PaletteDeps {
  post: (m: EditorToHostMessage) => void;
  gridStep: () => number;
  /** The point of the world that something is dropped on (m). */
  dropPoint: (ev: MouseEvent) => [number, number];
}

type Piece = Pick<Extract<EditorToHostMessage, { type: "add" }>, "piece" | "ref">;
const DRAGGED = "application/x-fw-sim";

export class Palette {
  private readonly list = byId("assetList");
  private readonly search = byId<HTMLInputElement>("assetSearch");

  constructor(
    private readonly st: EditorState,
    private readonly deps: PaletteDeps,
  ) {
    for (const el of document.querySelectorAll<HTMLElement>("#primPalette .palette-item")) {
      this.offer(el, { piece: el.dataset.kind as PaletteKind });
    }
    this.search.addEventListener("input", () => this.show());
    const canvas = byId("canvasWrap");
    canvas.addEventListener("dragover", (ev) => ev.preventDefault());
    canvas.addEventListener("drop", (ev) => {
      ev.preventDefault();
      const dragged = ev.dataTransfer?.getData(DRAGGED);
      if (dragged) this.place(JSON.parse(dragged) as Piece, deps.dropPoint(ev));
    });
  }

  private place(piece: Piece, [x, y]: [number, number]): void {
    const step = this.deps.gridStep();
    this.deps.post({ type: "add", ...piece, x: snapValue(x, step), y: snapValue(y, step) });
  }

  private offer(el: HTMLElement, piece: Piece): void {
    onActivate(el, () => this.place(piece, [this.st.view.cx, this.st.view.cy]));
    el.addEventListener("dragstart", (ev) => ev.dataTransfer?.setData(DRAGGED, JSON.stringify(piece)));
  }

  /** The assets that match what is searched for. */
  show(): void {
    const { list, st } = this;
    if (!st.world) return;
    const q = this.search.value.trim().toLowerCase();
    const { assets } = st.world.snapshot;
    const found = assets.filter((a) => [a.ref, a.category].some((text) => text.toLowerCase().includes(q)));
    list.replaceChildren(
      ...found.map((a) => {
        const div = document.createElement("div");
        Object.assign(div, { className: "palette-item", draggable: true, tabIndex: 0, role: "button" });
        div.innerHTML =
          `<div class="palette-head"><strong>${escapeHtml(a.id)}</strong>` +
          `<span class="badge ${a.scope === "global" ? "global" : "project"}">${escapeHtml(a.scope)}</span></div>` +
          `<span class="sub">${escapeHtml(a.library)} · ${escapeHtml(a.category)}</span>`;
        this.offer(div, { piece: "asset", ref: a.ref });
        return div;
      }),
    );
    if (found.length) return;
    const none = q ? "No installed assets match filter." : "No installed assets yet.";
    list.innerHTML = `<div class="empty-note">${none}</div>`;
  }
}
