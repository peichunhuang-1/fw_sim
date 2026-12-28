// What can be placed: shapes, rooms and walls, and the installed assets, with a click, a key, or by dragging one onto the
// floor.

import { escapeHtml, snapValue } from "../../shared/format";
import type { EditorAssetSummary, EditorToHostMessage, PaletteKind } from "../../shared/webview_protocol";
import { byId, onActivate } from "../dom";
import { Files } from "./files";
import type { EditorState } from "./state";

export interface PaletteDeps {
  post: (m: EditorToHostMessage) => void;
  gridStep: () => number;
  /** The point of the world that something is dropped on (m). */
  dropPoint: (ev: MouseEvent) => [number, number];
}

type Piece = Pick<Extract<EditorToHostMessage, { type: "add" }>, "piece" | "ref">;
const DRAGGED = "application/x-fw-sim";
/** A box, in the place of a picture. */
const NO_PICTURE =
  '<svg class="picture" viewBox="0 0 48 48"><path d="M24 9 37 16v15L24 38 11 31V16Zm-13 7 13 7 13-7M24 23v15" /></svg>';

/** The picture in a file; throws if there is none. */
async function readPicture(_suffix: string, bytes: Uint8Array): Promise<HTMLImageElement> {
  const picture = Object.assign(new Image(), { className: "picture", draggable: false });
  picture.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
  try {
    await picture.decode();
  } finally {
    URL.revokeObjectURL(picture.src); // it has it now
  }
  return picture;
}

export class Palette {
  readonly pictures: Files<HTMLImageElement>;
  private readonly list = byId("assetList");
  private readonly search = byId<HTMLInputElement>("assetSearch");
  /** What the list has in it, and the places of these in it, by asset. */
  private listed = "";
  private tiles = new Map<string, HTMLElement>();
  /** The assets that are in sight in the list, or nearly: only their pictures are asked for. */
  private readonly inSight = new Set<string>();
  private readonly watch = new IntersectionObserver(
    (all) => {
      for (const { target, isIntersecting } of all) {
        const { ref = "" } = (target as HTMLElement).dataset;
        this.inSight[isIntersecting ? "add" : "delete"](ref);
        if (isIntersecting) this.pictures.want(ref);
      }
    },
    { root: this.list.closest(".pane"), rootMargin: "200px 0px" },
  );

  constructor(
    private readonly st: EditorState,
    private readonly deps: PaletteDeps,
  ) {
    this.pictures = new Files(
      "picture",
      deps.post,
      readPicture,
      () => {},
      (ref) => this.showPicture(ref),
    );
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
    const { list, st, inSight } = this;
    if (!st.world) return;
    const q = this.search.value.trim().toLowerCase();
    const { assets, files } = st.world.snapshot;
    const found = assets.filter((a) => [a.ref, a.category].some((text) => text.toLowerCase().includes(q)));
    const none = q ? "No installed assets match filter." : "No installed assets yet.";
    this.pictures.keep(files.picture);
    const listed = JSON.stringify([none, found, found.map(({ ref }) => ref in files.picture)]);
    if (listed === this.listed) return inSight.forEach((ref) => this.pictures.want(ref));
    this.listed = listed;
    this.watch.disconnect();
    inSight.clear();
    this.tiles = new Map(found.map((a) => [a.ref, this.tile(a)]));
    list.replaceChildren(...this.tiles.values());
    if (!found.length) list.innerHTML = `<div class="empty-note">${none}</div>`;
    for (const [ref, tile] of this.tiles) {
      this.showPicture(ref);
      this.watch.observe(tile);
    }
  }

  private tile({ ref, id, scope, library, category }: EditorAssetSummary): HTMLElement {
    const div = document.createElement("div");
    Object.assign(div, { className: "palette-item", draggable: true, tabIndex: 0, role: "button" });
    div.dataset.ref = ref;
    div.innerHTML =
      `${NO_PICTURE}<div class="palette-head"><strong>${escapeHtml(id)}</strong>` +
      `<span class="badge ${scope}">${escapeHtml(scope)}</span></div>` +
      `<span class="sub">${escapeHtml(library)} · ${escapeHtml(category)}</span>`;
    this.offer(div, { piece: "asset", ref });
    return div;
  }

  private showPicture(ref: string): void {
    const [there, picture] = [this.tiles.get(ref)?.querySelector(".picture"), this.pictures.get(ref)];
    if (picture) there?.replaceWith(picture);
    else if (there) there.outerHTML = NO_PICTURE;
  }
}
