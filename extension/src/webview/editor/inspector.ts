// Palette and right-hand Inspector rendering for the World Editor webview.
// Every dynamic string is HTML-escaped and every input is queried explicitly (zero implicit ID globals).

import { type Assembly, type AssemblyJoint, jointEnds } from "../../shared/assembly";
import { COLLISION_MODES } from "../../shared/constants";
import { escapeHtml, snapValue } from "../../shared/format";
import type { WorldObject } from "../../shared/types";
import type { ArrangeOp, EditorToHostMessage } from "../../shared/webview_protocol";
import { byId, onActivate } from "../dom";
import { PREVIEW_EVERY_MS } from "./interactions";
import {
  assemblyOf,
  canDelete,
  canDuplicate,
  type EditorState,
  getObjBBox,
  hexToRgb,
  isPartSelected,
  rgbToHex,
  setJointStart,
} from "./state";

export interface InspectorDeps {
  inspectorEl: HTMLElement;
  assetListEl: HTMLElement;
  assetSearchEl: HTMLInputElement;
  btnDup: HTMLButtonElement;
  btnDel: HTMLButtonElement;
  gridStep: () => number;
  draw: () => void;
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

/** A labelled field of one number input, or of several beside each other, each with a name of its own. */
function numbers(
  label: string,
  attrs: string,
  inputs: { id: string; name?: string; value: number | string; attrs?: string }[],
  after = "",
): string {
  const html = inputs
    .map(
      (i) =>
        `<input id="${i.id}" type="number" ${i.attrs ?? attrs} value="${i.value}"` +
        `${i.name ? ` aria-label="${escapeHtml(i.name)}"` : ""}>`,
    )
    .join("");
  const row = inputs.length > 1 ? `<div class="row${inputs.length}">${html}</div>` : html;
  return `<div class="field"><label for="${inputs[0].id}">${escapeHtml(label)}</label>${row}${after}</div>`;
}

const positionField = (p: readonly number[]): string =>
  numbers(
    "Position [X, Y, Z] (m)",
    `step="0.1"`,
    ["X", "Y", "Z"].map((a, i) => ({ id: `inp${a}`, name: `Position ${a} (m)`, value: p[i] })),
  );

const yawField = (yaw: number): string => numbers("Yaw (°)", `step="5"`, [{ id: "inpYaw", value: yaw }]);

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
    positionField(r.position) +
    yawField(r.yaw) +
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
  const field = (label: string, step: number, names: string[], values: number[]): string =>
    numbers(
      label,
      `step="${step}" min="0.01"`,
      values.map((value, i) => ({ id: `dim${i}`, name: names[i], value })),
    );
  const xyz = (what: string, unit = "") => ["X", "Y", "Z"].map((a) => `${what} ${a}${unit}`);
  if (o.box) return field("Box size [X, Y, Z] (m)", 0.1, xyz("Size", " (m)"), o.box);
  if (o.cylinder) {
    const { radius, height } = o.cylinder;
    return field("Cylinder [radius, height] (m)", 0.05, ["Radius (m)", "Height (m)"], [radius, height]);
  }
  if (o.sphere) return field("Sphere radius (m)", 0.05, [], [o.sphere.radius]);
  if (o.plane) return field("Plane size [X, Y] (m)", 0.2, xyz("Size", " (m)"), o.plane);
  return field("Scale [X, Y, Z]", 0.1, xyz("Scale"), o.scale ?? [1, 1, 1]);
}

const SLIDE_SPAN = 1; // m: how far a slide's slider goes to each side when the slide has no range

/** A group's parts, to choose one, and for each joint in it where it starts: a slider and its number. */
function assemblyHtml(st: EditorState, name: string, assembly: Assembly): string {
  const { parts, joints } = assembly;
  // the groups in between too: a drawer with its knob is on one joint
  const paths = [...new Set([...joints.map((j) => j.name), ...parts.map((p) => p.name)])]
    .filter((p) => p !== name)
    .sort();
  const row = (path: string): string => {
    const joint = joints.find((j) => j.name === path);
    return (
      `<button class="btn part" data-part="${escapeHtml(path)}" aria-pressed="${st.selected?.part === path}">` +
      `<span>${escapeHtml(path.slice(name.length + 1))}</span>` +
      `${joint ? `<span class="badge project">${joint.spec.type}</span>` : ""}</button>`
    );
  };
  const control = (j: AssemblyJoint, i: number): string => {
    const [low, high] = jointEnds(j.spec);
    const [from, to] = [Math.max(low, j.start - SLIDE_SPAN), Math.min(high, j.start + SLIDE_SPAN)];
    const ends = j.spec.type === "hinge" || j.spec.range ? [low, high] : [from, to];
    const what = `${j.name === name ? "It" : j.name.slice(name.length + 1)} starts at (${j.spec.type === "hinge" ? "°" : "m"})`;
    const step = j.spec.type === "hinge" ? 1 : 0.01;
    const bounds = j.spec.range || j.spec.type === "hinge" ? ` min="${low}" max="${high}"` : "";
    // the slider's steps count from its lowest: "any" lets it reach a range's ends, and it is rounded when read
    return (
      `<div class="field joint${isPartSelected(st, j.name) || st.selected?.part?.startsWith(`${j.name}/`) ? " chosen" : ""}">` +
      `<label for="joint${i}">${escapeHtml(what)}</label><div class="joint-row">` +
      `<input type="range" id="slider${i}" data-joint="${escapeHtml(j.name)}" data-step="${step}" min="${ends[0]}" max="${ends[1]}" ` +
      `step="any" value="${j.start}" aria-label="${escapeHtml(what)}">` +
      `<input type="number" id="joint${i}" data-joint="${escapeHtml(j.name)}" step="any"${bounds} value="${j.start}"></div></div>`
    );
  };
  return (
    (paths.length
      ? `<div class="field"><span class="label">Parts (or click one on the canvas)</span><div class="parts">${paths.map(row).join("")}</div></div>`
      : "") + joints.map(control).join("")
  );
}

/** The joints follow their sliders on the canvas and in a paused world; let go, world.yaml has it. */
function bindAssembly(st: EditorState, name: string, deps: InspectorDeps): void {
  for (const btn of deps.inspectorEl.querySelectorAll<HTMLButtonElement>("[data-part]")) {
    btn.addEventListener("click", () => {
      const part = btn.dataset.part;
      st.selected = { kind: "object", name, ...(st.selected?.part !== part ? { part } : {}) };
      renderInspector(st, deps);
      deps.draw();
      deps.inspectorEl.querySelector<HTMLButtonElement>(`[data-part="${part}"]`)?.focus();
    });
  }
  for (const input of deps.inspectorEl.querySelectorAll<HTMLInputElement>("input[data-joint]")) {
    const joint = input.dataset.joint ?? "";
    const other = [...deps.inspectorEl.querySelectorAll<HTMLInputElement>("input[data-joint]")].find(
      (i) => i !== input && i.dataset.joint === joint,
    );
    const read = (): number => {
      const step = Number(input.dataset.step);
      const v = Number(input.value);
      if (!step || v === Number(input.min) || v === Number(input.max)) return v;
      return Number((Math.round(v / step) * step).toFixed(4));
    };
    let preview: number | undefined;
    const usable = () => input.value !== "" && input.checkValidity();
    input.addEventListener("input", () => {
      if (!st.snapshot || !usable()) return;
      const position = read();
      st.drag = { type: "joint", name, joint };
      if (other) other.value = String(position);
      setJointStart(st.snapshot, joint, position);
      deps.draw();
      clearTimeout(preview);
      const wait = Math.max(0, st.lastPreviewTs + PREVIEW_EVERY_MS - performance.now());
      preview = window.setTimeout(() => {
        st.lastPreviewTs = performance.now();
        deps.post({ type: "previewJoint", joint, position });
      }, wait);
    });
    input.addEventListener("change", () => {
      st.drag = null;
      clearTimeout(preview);
      if (usable()) deps.post({ type: "commitJoint", name, joint, position: read() });
      else input.reportValidity();
    });
  }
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
  const assembly = assemblyOf(st, name);
  const heightNote = o.on ? `Height: on top of ${escapeHtml(o.on)}` : o.autoZ ? "Height: automatic (placement)" : "";
  const many = st.extra.length;
  const stepDefault = Math.max(0.5, Math.round(getObjBBox(st, name)[0] * 10 + 2) / 10);
  const arrangeHtml =
    `<div class="section-divider"></div>` +
    `<h3>Arrange</h3>` +
    `<div class="row2"><button id="btnSnapWall" class="btn" title="Back it against the nearest wall, its front facing the room">Snap to wall</button></div>` +
    numbers(
      "Repeat in a row (copies, step X, step Y)",
      `step="0.1"`,
      [
        { id: "arrN", name: "Copies", value: 4, attrs: `min="2" step="1"` },
        { id: "arrDx", name: "Step X (m)", value: stepDefault },
        { id: "arrDy", name: "Step Y (m)", value: 0 },
      ],
      `<button id="btnArray" class="btn" title="Replaces it with a layout along: entry of the same name">Make row</button>`,
    ) +
    (many
      ? `<div class="field"><span class="label">${many + 1} selected (Shift+click for more)</span><div class="row2">` +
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
    (assembly ? assemblyHtml(st, name, assembly) : "") +
    positionField(o.position) +
    yawField(o.yaw ?? 0) +
    buildDimensionFieldsHtml(o) +
    `<div class="row2">` +
    `<div class="field"><label for="inpColor">Color</label><input id="inpColor" class="color-swatch" type="color" value="${rgbToHex(o.color)}"></div>` +
    `<div class="field"><label for="inpCollision">Collision</label><select id="inpCollision">${collisionOptions}</select></div>` +
    `</div>` +
    `<div class="row2">` +
    `<label class="inline"><input id="inpStatic" type="checkbox"${isStatic ? " checked" : ""}${o.joint ? " disabled" : ""}> Static</label>` +
    `<div class="field"><label for="inpMass">Mass (kg)</label><input id="inpMass" type="number" step="0.5" min="0.01" ` +
    `placeholder="${o.asset ? "the asset's" : "from its size"}" value="${o.mass ?? ""}"${isStatic ? " disabled" : ""}></div>` +
    `</div>` +
    `<button id="btnApply" class="btn primary">Apply changes</button>` +
    arrangeHtml;

  bindAssembly(st, name, deps);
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
  deps.btnDup.disabled = !canDuplicate(st);
  deps.btnDel.disabled = !canDelete(st);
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
