// Browser entry point for the 3D Asset Import webview dialog.

import { type Front, sideOf, sizeAfter } from "../../authoring/import_args";
import { roundNum } from "../../shared/format";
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
let collisionChosen = false; // by hand: then it stays whatever else changes
let sizeTyped = false; // the same; else it is as large as the file says, of which the dialog shows only so many digits
let inspectSeq = 0;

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
const jointsEl = byId<HTMLInputElement>("joints");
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
  const typed = { side: sideEl.value, meters: Number(metersEl.value) || 0 };
  const by = isByFactor() ? { factor: Number(factorEl.value) || 0 } : sizeTyped ? typed : { factor: 1 };
  return sizeAfter(info.size_m, front, by);
}

function update(): void {
  if (!sizeTyped) {
    metersEl.value = sideOf(sizeAfter(info.size_m, front, { factor: 1 }).size, sideEl.value).toFixed(3);
  }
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

/** How something collides that nobody has said it of (_usual in world/fw_world/authoring/importer.py). */
function usualCollision(): string {
  if (placementEl.value === "ground") return "none";
  return info.colliders || (info.moves?.length && jointsEl.checked) ? "pieces" : "box";
}

function show(r: InspectResult, image: string): void {
  info = r;
  factsEl.textContent = [
    `${r.faces.toLocaleString()} faces`,
    `${r.colors} colors`,
    `up ${r.up} (${r.up_from})`,
    `${r.meters_per_unit} m/unit (${r.unit_from})`,
    ...(r.mass ? [`${roundNum(r.mass, 2)} kg`] : []),
    ...(r.colliders ? [`${r.colliders} ${r.colliders > 1 ? "colliders" : "collider"} of its own`] : []),
  ].join(" · ");
  const moves = (r.moves ?? []).map(({ name, type }) => `${name} (${type})`);
  byId("moving").hidden = !moves.length;
  byId("moves").textContent = [...moves.slice(0, 8), ...(moves.length > 8 ? [`${moves.length - 8} more`] : [])].join(
    ", ",
  );
  byId("warnings").replaceChildren(
    ...(r.warnings ?? []).map((text) => Object.assign(document.createElement("li"), { textContent: text })),
  );
  upEl.value = r.up;
  unitEl.value = String(r.meters_per_unit);
  if (image) viewsEl.src = image;
  update();
}

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-front]")) {
  b.addEventListener("click", () => {
    front = (b.dataset.front as Front) || "-Y";
    update();
  });
}
for (const el of [sideEl, factorEl, dynamicEl]) {
  el.addEventListener("input", update);
}
metersEl.addEventListener("input", () => {
  sizeTyped = true;
  update();
});
metersEl.addEventListener("change", () => {
  sizeTyped = metersEl.value !== "";
  update();
});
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
collisionEl.addEventListener("change", () => (collisionChosen = true));
jointsEl.addEventListener("change", () => {
  if (!collisionChosen) collisionEl.value = usualCollision();
});
placementEl.addEventListener("change", () => {
  if (!collisionChosen && (placementEl.value === "ground" || collisionEl.value === "none")) {
    collisionEl.value = usualCollision();
  }
});
byId<HTMLButtonElement>("redo").addEventListener("click", () => {
  const unit = Number(unitEl.value);
  if (!Number.isFinite(unit) || unit <= 0) {
    errEl.textContent = "Meters/unit must be a positive number";
    return;
  }
  const seq = ++inspectSeq;
  errEl.textContent = "Redrawing…";
  post({
    type: "reinspect",
    up: upEl.value as "Y" | "Z",
    unit,
    seq,
  });
});
byId<HTMLButtonElement>("cancel").addEventListener("click", () => post({ type: "cancel" }));
byId<HTMLButtonElement>("go").addEventListener("click", () => {
  const unit = Number(unitEl.value);
  if (!Number.isFinite(unit) || unit <= 0) {
    errEl.textContent = "Meters/unit must be a positive number";
    return;
  }
  const mass = Number(massEl.value);
  if (dynamicEl.checked && (!Number.isFinite(mass) || mass <= 0)) {
    errEl.textContent = "Mass must be a positive number";
    return;
  }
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
      unit,
      scaleTo: byFactor || !sizeTyped ? undefined : `${sideEl.value}=${Number(metersEl.value)}`,
      scale: byFactor ? Number(factorEl.value) : undefined,
      placement: placementEl.value,
      collision: collisionEl.value,
      joints: jointsEl.checked,
      category: categoryEl.value.trim() || "general",
      surfaceAuto: surfaceEl.checked,
      dynamic: dynamicEl.checked,
      mass: dynamicEl.checked && mass !== info.mass ? mass : undefined, // else what the file says
    },
  });
});

window.addEventListener("message", (ev: MessageEvent<HostToImportMessage>) => {
  const m = ev.data;
  if (m.seq !== undefined && m.seq !== inspectSeq) return;
  if (m.type === "inspected") {
    errEl.textContent = "";
    show(m.data, m.image);
  } else if (m.type === "error") {
    errEl.textContent = m.message;
  }
});

show(info, initial.image);
collisionEl.value = usualCollision();
if (info.mass) massEl.value = String(info.mass);
