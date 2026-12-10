// Browser entry point for the 3D Asset Import webview dialog.
// Imports `sizeAfter` directly from `import_args.ts` (zero Function.prototype.toString injection).

import { Front, sizeAfter } from "../../authoring/import_args";
import type { HostToImportMessage, ImportToHostMessage, InspectResult } from "../../shared/webview_protocol";
import { byId } from "../dom";

interface InitialImportPayload {
  info: InspectResult;
  image: string;
}

const vscode = acquireVsCodeApi();
const post = (msg: ImportToHostMessage): void => vscode.postMessage(msg);

const initEl = byId<HTMLElement>("initial-data");
const initial = JSON.parse(initEl.dataset.init ?? "{}") as InitialImportPayload;

let info: InspectResult = initial.info;
let front: Front = "-Y";

const factsEl = byId<HTMLElement>("facts");
const viewsEl = byId<HTMLImageElement>("views");
const upEl = byId<HTMLSelectElement>("up");
const unitEl = byId<HTMLInputElement>("unit");
const sideEl = byId<HTMLSelectElement>("side");
const metersEl = byId<HTMLInputElement>("meters");
const factorEl = byId<HTMLInputElement>("factor");
const resultEl = byId<HTMLElement>("result");
const sizeWarnEl = byId<HTMLElement>("sizewarn");
const placementEl = byId<HTMLSelectElement>("placement");
const collisionEl = byId<HTMLSelectElement>("collision");
const categoryEl = byId<HTMLInputElement>("category");
const surfaceEl = byId<HTMLInputElement>("surface");
const dynamicEl = byId<HTMLInputElement>("dynamic");
const massEl = byId<HTMLInputElement>("mass");
const errEl = byId<HTMLElement>("err");

function isByFactor(): boolean {
  const checked = document.querySelector<HTMLInputElement>("input[name=mode]:checked");
  return checked?.value === "factor";
}

function sized(): { size: number[]; factor: number } {
  return sizeAfter(
    info.size_m,
    front,
    isByFactor()
      ? { factor: Number(factorEl.value) || 0 }
      : { side: sideEl.value, meters: Number(metersEl.value) || 0 },
  );
}

function update(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-front]")) {
    b.classList.toggle("on", b.dataset.front === front);
  }
  const { size: s, factor: f } = sized();
  resultEl.textContent = `${s.map((v) => v.toFixed(2)).join(" × ")} m`;
  const big = Math.max(...s);
  sizeWarnEl.textContent = !(f > 0)
    ? "Give a size"
    : big > 60
      ? "Very large: check unit"
      : big < 0.02
        ? "Very small: check unit"
        : "";
  massEl.disabled = !dynamicEl.checked;
}

function show(r: InspectResult, image: string): void {
  info = r;
  factsEl.textContent =
    `${r.faces.toLocaleString()} faces · ${r.colors} colors · up ${r.up} (${r.up_from}) · ` +
    `${r.meters_per_unit} m/unit (${r.unit_from})`;
  upEl.value = r.up;
  unitEl.value = String(r.meters_per_unit);
  if (image) viewsEl.src = image;
  if (!metersEl.value) metersEl.value = r.size_m[2].toFixed(3);
  update();
}

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-front]")) {
  b.addEventListener("click", () => {
    front = (b.dataset.front as Front) || "-Y";
    update();
  });
}
for (const el of [sideEl, metersEl, factorEl, dynamicEl]) {
  el.addEventListener("input", update);
}
for (const r of document.querySelectorAll<HTMLInputElement>("input[name=mode]")) {
  r.addEventListener("change", update);
}
metersEl.addEventListener("focus", () => {
  const radio = document.querySelector<HTMLInputElement>("input[value=to]");
  if (radio) radio.checked = true;
  update();
});
factorEl.addEventListener("focus", () => {
  const radio = document.querySelector<HTMLInputElement>("input[value=factor]");
  if (radio) radio.checked = true;
  update();
});
placementEl.addEventListener("change", () => {
  if (placementEl.value === "ground") collisionEl.value = "none";
  else if (collisionEl.value === "none") collisionEl.value = "box";
});
byId<HTMLButtonElement>("redo").addEventListener("click", () => {
  errEl.textContent = "Redrawing…";
  post({
    type: "reinspect",
    up: upEl.value as "Y" | "Z",
    unit: Number(unitEl.value) || info.meters_per_unit,
  });
});
byId<HTMLButtonElement>("cancel").addEventListener("click", () => post({ type: "cancel" }));
byId<HTMLButtonElement>("go").addEventListener("click", () => {
  if (!(sized().factor > 0)) {
    errEl.textContent = "Give it a size first";
    return;
  }
  const byFactor = isByFactor();
  post({
    type: "import",
    choice: {
      front,
      up: upEl.value as "Y" | "Z",
      unit: Number(unitEl.value) || info.meters_per_unit,
      scaleTo: byFactor ? undefined : `${sideEl.value}=${Number(metersEl.value)}`,
      scale: byFactor ? Number(factorEl.value) : undefined,
      placement: placementEl.value,
      collision: collisionEl.value,
      category: categoryEl.value.trim() || "general",
      surfaceAuto: surfaceEl.checked,
      dynamic: dynamicEl.checked,
      mass: dynamicEl.checked ? Number(massEl.value) || undefined : undefined,
    },
  });
});

window.addEventListener("message", (ev: MessageEvent<HostToImportMessage>) => {
  const m = ev.data;
  if (m.type === "inspected") {
    errEl.textContent = "";
    show(m.data, m.image);
  } else if (m.type === "error") {
    errEl.textContent = m.message;
  }
});

show(info, initial.image);
