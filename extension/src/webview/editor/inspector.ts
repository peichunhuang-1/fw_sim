// Palette and right-hand Inspector rendering for the World Editor webview.
// Every dynamic string is HTML-escaped and every input is queried explicitly (zero implicit ID globals).

import { COLLISION_MODES } from "../../shared/constants";
import { escapeHtml, snapValue } from "../../shared/format";
import type { WorldObject } from "../../shared/types";
import type { ArrangeOp, EditorToHostMessage } from "../../shared/webview_protocol";
import { byId, onActivate } from "../dom";
import { type EditorState, getObjBBox, hexToRgb, rgbToHex } from "./state";

export interface InspectorDeps {
  inspectorEl: HTMLElement;
  assetListEl: HTMLElement;
  assetSearchEl: HTMLInputElement;
  btnDup: HTMLButtonElement;
  btnDel: HTMLButtonElement;
  gridStep: () => number;
  post: (msg: EditorToHostMessage) => void;
}

export function renderPalette(st: EditorState, deps: InspectorDeps): void {
  const snap = st.snapshot;
  if (!snap) return;
  const q = (deps.assetSearchEl.value || "").trim().toLowerCase();
  const list = snap.assets.filter((a) => !q || a.ref.toLowerCase().includes(q) || a.category.toLowerCase().includes(q));
  deps.assetListEl.innerHTML = "";
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "empty-note";
    empty.textContent = q ? "No installed assets match filter." : "No installed assets yet.";
    deps.assetListEl.appendChild(empty);
    return;
  }
  for (const a of list) {
    const div = document.createElement("div");
    div.className = "palette-item";
    div.draggable = true;
    div.tabIndex = 0;
    div.role = "button";
    div.dataset.kind = "asset";
    div.dataset.ref = a.ref;
    div.innerHTML =
      `<div class="palette-head"><strong>${escapeHtml(a.id)}</strong>` +
      `<span class="badge ${a.scope === "global" ? "global" : "project"}">${escapeHtml(a.scope)}</span></div>` +
      `<span class="sub">${escapeHtml(a.library)} · ${escapeHtml(a.category)}</span>`;
    onActivate(div, () => {
      const step = deps.gridStep();
      deps.post({
        type: "addObject",
        kind: "asset",
        ref: a.ref,
        x: snapValue(st.cam2d.cx, step),
        y: snapValue(st.cam2d.cy, step),
      });
    });
    div.addEventListener("dragstart", (ev) => {
      ev.dataTransfer?.setData("application/x-fw-sim", JSON.stringify({ kind: "asset", ref: a.ref }));
    });
    deps.assetListEl.appendChild(div);
  }
}

function renderEmptyInspector(st: EditorState, deps: InspectorDeps): void {
  const snap = st.snapshot;
  const summary = snap
    ? `<div class="summary-card">` +
      `<div class="summary-title">${escapeHtml(snap.worldName)}</div>` +
      `<div class="summary-meta num">fw_world ${escapeHtml(String(snap.version))} · ${Object.keys(snap.objects).length} objects · ${Object.keys(snap.robots).length} robots</div>` +
      `</div>`
    : "";
  deps.inspectorEl.innerHTML =
    `<h3>Inspector</h3>` +
    summary +
    `<div class="empty-note">Select an object or robot on the canvas to inspect or edit its pose and properties.</div>` +
    `<div class="shortcut-list">` +
    `<div><span class="kbd">Drag</span> Move on XY plane</div>` +
    `<div><span class="kbd">Handle</span> Rotate yaw (<span class="kbd">Shift</span> 15°)</div>` +
    `<div><span class="kbd">Ctrl/⌘Z</span> Undo · <span class="kbd">Ctrl/⌘⇧Z</span> Redo</div>` +
    `<div><span class="kbd">D</span> Duplicate · <span class="kbd">Del</span> Delete</div>` +
    `</div>`;
}

function renderRobotInspector(st: EditorState, name: string, deps: InspectorDeps): void {
  const snap = st.snapshot;
  const r = snap?.robots[name];
  if (!r) {
    st.selected = null;
    renderInspector(st, deps);
    return;
  }
  deps.inspectorEl.innerHTML =
    `<h3>Robot · ${escapeHtml(name)}</h3>` +
    `<div class="empty-note">Kind: <strong>${escapeHtml(r.robot)}</strong></div>` +
    `<div class="field"><label>Position [X, Y, Z] (m)</label><div class="row3">` +
    `<input id="inpX" type="number" step="0.1" value="${r.position[0]}">` +
    `<input id="inpY" type="number" step="0.1" value="${r.position[1]}">` +
    `<input id="inpZ" type="number" step="0.1" value="${r.position[2]}">` +
    `</div></div>` +
    `<div class="field"><label>Yaw (°)</label>` +
    `<input id="inpYaw" type="number" step="5" value="${r.yaw}">` +
    `</div>` +
    `<button id="btnApply" class="btn primary">Apply</button>`;
  byId<HTMLButtonElement>("btnApply").addEventListener("click", () => {
    const inpX = byId<HTMLInputElement>("inpX");
    const inpY = byId<HTMLInputElement>("inpY");
    const inpZ = byId<HTMLInputElement>("inpZ");
    const inpYaw = byId<HTMLInputElement>("inpYaw");
    deps.post({
      type: "updateRobot",
      name,
      robot: {
        robot: r.robot,
        position: [Number(inpX.value), Number(inpY.value), Number(inpZ.value)],
        yaw: Number(inpYaw.value),
      },
    });
  });
}

function buildDimensionFieldsHtml(o: WorldObject): string {
  if (o.box) {
    return (
      `<div class="field"><label>Box size [X, Y, Z] (m)</label><div class="row3">` +
      `<input id="dim0" type="number" step="0.1" min="0.01" value="${o.box[0]}">` +
      `<input id="dim1" type="number" step="0.1" min="0.01" value="${o.box[1]}">` +
      `<input id="dim2" type="number" step="0.1" min="0.01" value="${o.box[2]}">` +
      `</div></div>`
    );
  }
  if (o.cylinder) {
    return (
      `<div class="field"><label>Cylinder [radius, height] (m)</label><div class="row2">` +
      `<input id="dim0" type="number" step="0.05" min="0.01" value="${o.cylinder.radius}">` +
      `<input id="dim1" type="number" step="0.1" min="0.01" value="${o.cylinder.height}">` +
      `</div></div>`
    );
  }
  if (o.sphere) {
    return (
      `<div class="field"><label>Sphere radius (m)</label>` +
      `<input id="dim0" type="number" step="0.05" min="0.01" value="${o.sphere.radius}"></div>`
    );
  }
  if (o.plane) {
    return (
      `<div class="field"><label>Plane size [X, Y] (m)</label><div class="row2">` +
      `<input id="dim0" type="number" step="0.2" min="0.01" value="${o.plane[0]}">` +
      `<input id="dim1" type="number" step="0.2" min="0.01" value="${o.plane[1]}">` +
      `</div></div>`
    );
  }
  const sc = o.scale ?? [1, 1, 1];
  return (
    `<div class="field"><label>Scale [X, Y, Z]</label><div class="row3">` +
    `<input id="dim0" type="number" step="0.1" min="0.01" value="${sc[0]}">` +
    `<input id="dim1" type="number" step="0.1" min="0.01" value="${sc[1]}">` +
    `<input id="dim2" type="number" step="0.1" min="0.01" value="${sc[2]}">` +
    `</div></div>`
  );
}

function renderObjectInspector(st: EditorState, name: string, deps: InspectorDeps): void {
  const snap = st.snapshot;
  const o = snap?.objects[name];
  if (!snap || !o) {
    st.selected = null;
    renderInspector(st, deps);
    return;
  }
  const shapeType = o.box
    ? "box"
    : o.cylinder
      ? "cylinder"
      : o.sphere
        ? "sphere"
        : o.plane
          ? "plane"
          : o.asset
            ? `asset (${o.asset})`
            : o.file
              ? "file"
              : "group";
  // what the object does not say is its asset's to say (asset.yaml), and is left unsaid by Apply
  const collision = o.collision === false ? "none" : o.collision === true ? "coacd" : (o.collision ?? "");
  const collisionOptions = [["", o.asset ? "the asset's" : "default"], ...COLLISION_MODES.map((c) => [c, c])]
    .map(([v, text]) => `<option value="${v}"${v === collision ? " selected" : ""}>${text}</option>`)
    .join("");
  const staticByDefault = snap.assets.find((a) => a.ref === o.asset)?.static ?? true;
  const isStatic = !o.joint && (o.static ?? staticByDefault); // on a joint it moves, and says nothing of static
  const probs = snap.problems[name] ?? [];
  const probHtml = probs.length
    ? `<div class="problem-list">${probs
        .map(
          (p) =>
            `<div class="problem-item ${escapeHtml(p.severity)}">${escapeHtml(p.code)}: ${escapeHtml(p.message)}</div>`,
        )
        .join("")}</div>`
    : "";
  const heightNote = o.on ? `Height: on top of ${escapeHtml(o.on)}` : o.autoZ ? "Height: automatic (placement)" : "";
  const many = st.extra.length;
  const stepDefault = Math.max(0.5, Math.round(getObjBBox(st, name)[0] * 10 + 2) / 10);
  const arrangeHtml =
    `<div class="section-divider"></div>` +
    `<h3>Arrange</h3>` +
    `<div class="row2"><button id="btnSnapWall" class="btn" title="Back it against the nearest wall, its front facing the room">Snap to wall</button></div>` +
    `<div class="field"><label>Repeat in a row (copies, step X, step Y)</label><div class="row3">` +
    `<input id="arrN" type="number" min="2" step="1" value="4">` +
    `<input id="arrDx" type="number" step="0.1" value="${stepDefault}">` +
    `<input id="arrDy" type="number" step="0.1" value="0">` +
    `</div><button id="btnArray" class="btn" title="Replaces it with a layout along: entry of the same name">Make row</button></div>` +
    (many
      ? `<div class="field"><label>${many + 1} selected (Shift+click for more)</label><div class="row2">` +
        `<button class="btn" data-arrange="alignX">Align X</button>` +
        `<button class="btn" data-arrange="alignY">Align Y</button>` +
        (many >= 2
          ? `<button class="btn" data-arrange="distributeX">Space X</button>` +
            `<button class="btn" data-arrange="distributeY">Space Y</button>`
          : "") +
        `</div></div>`
      : `<div class="empty-note">Shift+click other objects to align or distribute them.</div>`);

  deps.inspectorEl.innerHTML =
    `<h3>Object · ${escapeHtml(name)}</h3>` +
    `<div class="empty-note">Type: <strong>${escapeHtml(shapeType)}</strong>${o.joint ? ` on a ${escapeHtml(o.joint.type)}` : ""}${heightNote ? `<br>${heightNote}` : ""}</div>` +
    probHtml +
    `<div class="field"><label>Position [X, Y, Z] (m)</label><div class="row3">` +
    `<input id="inpX" type="number" step="0.1" value="${o.position[0]}">` +
    `<input id="inpY" type="number" step="0.1" value="${o.position[1]}">` +
    `<input id="inpZ" type="number" step="0.1" value="${o.position[2]}">` +
    `</div></div>` +
    `<div class="field"><label>Yaw (°)</label>` +
    `<input id="inpYaw" type="number" step="5" value="${o.yaw ?? 0}">` +
    `</div>` +
    buildDimensionFieldsHtml(o) +
    `<div class="row2">` +
    `<div class="field"><label>Color</label><input id="inpColor" class="color-swatch" type="color" value="${rgbToHex(o.color)}"></div>` +
    `<div class="field"><label>Collision</label><select id="inpCollision">${collisionOptions}</select></div>` +
    `</div>` +
    `<div class="row2">` +
    `<label class="inline"><input id="inpStatic" type="checkbox"${isStatic ? " checked" : ""}${o.joint ? " disabled" : ""}> Static</label>` +
    `<div class="field"><label>Mass (kg)</label><input id="inpMass" type="number" step="0.5" min="0.01" ` +
    `placeholder="${o.asset ? "the asset's" : "from its size"}" value="${o.mass ?? ""}"${isStatic ? " disabled" : ""}></div>` +
    `</div>` +
    `<button id="btnApply" class="btn primary">Apply changes</button>` +
    arrangeHtml;

  byId<HTMLButtonElement>("btnSnapWall").addEventListener("click", () => deps.post({ type: "snapToWall", name }));
  byId<HTMLButtonElement>("btnArray").addEventListener("click", () => {
    const arrN = byId<HTMLInputElement>("arrN");
    const arrDx = byId<HTMLInputElement>("arrDx");
    const arrDy = byId<HTMLInputElement>("arrDy");
    deps.post({
      type: "arrayObject",
      name,
      count: Number(arrN.value),
      step: [Number(arrDx.value) || 0, Number(arrDy.value) || 0],
    });
  });
  for (const btn of deps.inspectorEl.querySelectorAll<HTMLButtonElement>("[data-arrange]")) {
    const op = btn.dataset.arrange as ArrangeOp | undefined;
    if (op) btn.addEventListener("click", () => deps.post({ type: "arrange", op, names: [name, ...st.extra] }));
  }

  const inpStatic = byId<HTMLInputElement>("inpStatic");
  const inpMass = byId<HTMLInputElement>("inpMass");
  inpStatic.addEventListener("change", () => {
    inpMass.disabled = inpStatic.checked;
  });

  byId<HTMLButtonElement>("btnApply").addEventListener("click", () => {
    const inpX = byId<HTMLInputElement>("inpX");
    const inpY = byId<HTMLInputElement>("inpY");
    const inpZ = byId<HTMLInputElement>("inpZ");
    const inpYaw = byId<HTMLInputElement>("inpYaw");
    const inpColor = byId<HTMLInputElement>("inpColor");
    const inpCollision = byId<HTMLSelectElement>("inpCollision");
    const dim0 = byId<HTMLInputElement>("dim0");
    const next: WorldObject = structuredClone(o);
    next.position = [Number(inpX.value), Number(inpY.value), Number(inpZ.value)];
    if (Number(inpZ.value) !== o.position[2]) {
      delete next.autoZ;
      delete next.on;
    }
    const yaw = Number(inpYaw.value);
    if (yaw !== 0 || "yaw" in next) next.yaw = yaw;
    if (next.box) {
      const dim1 = byId<HTMLInputElement>("dim1");
      const dim2 = byId<HTMLInputElement>("dim2");
      next.box = [Number(dim0.value), Number(dim1.value), Number(dim2.value)];
    } else if (next.cylinder) {
      const dim1 = byId<HTMLInputElement>("dim1");
      next.cylinder = { radius: Number(dim0.value), height: Number(dim1.value) };
    } else if (next.sphere) {
      next.sphere = { radius: Number(dim0.value) };
    } else if (next.plane) {
      const dim1 = byId<HTMLInputElement>("dim1");
      next.plane = [Number(dim0.value), Number(dim1.value)];
    } else {
      const dim1 = byId<HTMLInputElement>("dim1");
      const dim2 = byId<HTMLInputElement>("dim2");
      const sc: [number, number, number] = [Number(dim0.value), Number(dim1.value), Number(dim2.value)];
      if (sc[0] !== 1 || sc[1] !== 1 || sc[2] !== 1) next.scale = sc;
      else delete next.scale;
    }
    // only a colour picked here: a model without one keeps its own, and [0.5, 0.5, 0.5] is no exact #rrggbb
    if (inpColor.value !== rgbToHex(o.color)) next.color = hexToRgb(inpColor.value);
    if (inpCollision.value) next.collision = inpCollision.value as WorldObject["collision"];
    else delete next.collision;
    if (o.joint || inpStatic.checked === staticByDefault) delete next.static;
    else next.static = inpStatic.checked;
    const mass = Number(inpMass.value);
    if (!inpStatic.checked && mass > 0) next.mass = mass;
    else delete next.mass;
    deps.post({ type: "updateObject", name, object: next });
  });
}

export function renderInspector(st: EditorState, deps: InspectorDeps): void {
  deps.btnDup.disabled = !(st.selected?.kind === "object");
  deps.btnDel.disabled = !st.selected;
  if (!st.snapshot || !st.selected) {
    renderEmptyInspector(st, deps);
    return;
  }
  if (st.selected.kind === "robot") {
    renderRobotInspector(st, st.selected.name, deps);
    return;
  }
  renderObjectInspector(st, st.selected.name, deps);
}
