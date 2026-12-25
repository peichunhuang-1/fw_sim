// The right-hand pane: what is selected, its numbers as world.yaml has them, and what can be done with it.
// Every dynamic string is HTML-escaped.

import { type AssemblyJoint, extentOf, jointEnds } from "../../shared/assembly";
import { COLLISION_MODES } from "../../shared/constants";
import { count, escapeHtml, roundNum } from "../../shared/format";
import { poseOf, relative } from "../../shared/pose";
import type { LayoutEntry, Vec3, WorldObject, WorldRobot } from "../../shared/types";
import {
  type ArrangeOp,
  type EditorSnapshot,
  type EditorToHostMessage,
  isSolid,
  type ThingRef,
} from "../../shared/webview_protocol";
import { byId } from "../dom";
import { Previews } from "./previews";
import {
  assemblyOf,
  below,
  colorOf,
  type EditorState,
  entryOf,
  frameOf,
  framesIn,
  hexToRgb,
  holdJoint,
  isLocked,
  isPartSelected,
  rgbToHex,
  select,
  thingsOf,
} from "./state";

export interface InspectorDeps {
  post: (m: EditorToHostMessage) => void;
  /** Something else was selected here. */
  selected: () => void;
  /** A joint is moved here: the world looks otherwise. */
  moved: () => void;
}

const KIND = { object: "Object", layout: "Layout", robot: "Robot", view: "View" } as const;
const SLIDE_SPAN = 1; // m: how far a slide's slider goes to each side when the slide has no range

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

const AXES = ["X", "Y", "Z"] as const;
const numberIn = (id: string): number => Number(byId<HTMLInputElement>(id).value);
const three = (prefix: string): Vec3 => [numberIn(`${prefix}X`), numberIn(`${prefix}Y`), numberIn(`${prefix}Z`)];

/** What world.yaml says of a thing. */
const writtenOf = (snap: EditorSnapshot, { kind, name }: ThingRef): WorldObject | WorldRobot | LayoutEntry =>
  kind === "object"
    ? snap.written.objects[name]
    : kind === "robot"
      ? snap.written.robots[name]
      : snap.written.layout[name];

/** Where a thing is in its parent's frame, with the height that world.yaml leaves out. */
function positionOf(snap: EditorSnapshot, ref: ThingRef): Vec3 {
  const o = writtenOf(snap, ref) as WorldObject;
  const [x, y, z] = o.position ?? [0, 0, 0];
  const there = entryOf(snap, ref);
  if (!there || !(o.autoZ || o.on)) return [x, y, z];
  return [x, y, roundNum(relative(frameOf(snap, o.parent), poseOf(there)).p[2])];
}

function placeFields(snap: EditorSnapshot, ref: ThingRef): string {
  const { yaw = 0, rotation } = writtenOf(snap, ref) as WorldObject;
  const at = positionOf(snap, ref);
  const field = (label: string, prefix: string, name: string, step: number, values: Vec3): string =>
    numbers(
      `${label} [X, Y, Z] (${name})`,
      `step="${step}"`,
      AXES.map((a, i) => ({ id: `${prefix}${a}`, name: `${label} ${a} (${name})`, value: values[i] })),
    );
  return (
    field("Position", "inp", "m", 0.1, at) +
    (rotation
      ? field("Rotation", "rot", "°", 5, rotation)
      : numbers("Yaw (°)", `step="5"`, [{ id: "inpYaw", value: yaw }]))
  );
}

/** The entry of `ref` with what its placeFields say now. */
function placed<T extends WorldObject | WorldRobot | LayoutEntry>(snap: EditorSnapshot, ref: ThingRef): T {
  const next = structuredClone(writtenOf(snap, ref)) as WorldObject;
  const was = positionOf(snap, ref);
  const position = three("inp");
  if (position.some((v, i) => v !== was[i])) next.position = position;
  if (position[2] !== was[2]) {
    delete next.autoZ;
    delete next.on;
  }
  if (next.rotation) next.rotation = three("rot");
  else {
    const yaw = numberIn("inpYaw");
    if (yaw !== 0 || next.yaw !== undefined) next.yaw = yaw;
  }
  return next as unknown as T;
}

function sizeFields(o: WorldObject): string {
  const field = (label: string, step: number, names: string[], values: number[]): string =>
    numbers(
      label,
      `step="${step}" min="0.01"`,
      values.map((value, i) => ({ id: `dim${i}`, name: names[i], value })),
    );
  const xyz = (what: string, unit = "") => AXES.map((a) => `${what} ${a}${unit}`);
  if (o.box) return field("Box size [X, Y, Z] (m)", 0.1, xyz("Size", " (m)"), o.box);
  if (o.cylinder) {
    const { radius, height } = o.cylinder;
    return field("Cylinder [radius, height] (m)", 0.05, ["Radius (m)", "Height (m)"], [radius, height]);
  }
  if (o.sphere) return field("Sphere radius (m)", 0.05, [], [o.sphere.radius]);
  if (o.plane) return field("Plane size [X, Y] (m)", 0.2, xyz("Size", " (m)"), o.plane);
  return field("Scale [X, Y, Z]", 0.1, xyz("Scale"), o.scale ?? [1, 1, 1]);
}

/** Gives `next` the size its sizeFields say now. */
function resize(next: WorldObject): void {
  const dim = (i: number) => numberIn(`dim${i}`);
  if (next.box) next.box = [dim(0), dim(1), dim(2)];
  else if (next.cylinder) next.cylinder = { radius: dim(0), height: dim(1) };
  else if (next.sphere) next.sphere = { radius: dim(0) };
  else if (next.plane) next.plane = [dim(0), dim(1)];
  else if ([0, 1, 2].some((i) => dim(i) !== 1)) next.scale = [dim(0), dim(1), dim(2)];
  else delete next.scale;
}

function typeOf(o: WorldObject): string {
  const shape = (["box", "cylinder", "sphere", "plane", "file"] as const).find((kind) => o[kind] !== undefined);
  return `${o.asset ? `asset (${o.asset})` : (shape ?? "group")}${o.joint ? ` on a ${o.joint.type}` : ""}`;
}

export class Inspector {
  constructor(
    private readonly el: HTMLElement,
    private readonly st: EditorState,
    private readonly deps: InspectorDeps,
  ) {}

  /** What it shows now, as text: it need not be written again for as long as that is the same. */
  key(): string {
    const { snapshot: snap, selected, part } = this.st;
    if (!snap || !selected.length) return "";
    const of = selected.map((ref) => [entryOf(snap, ref), writtenOf(snap, ref), snap.problems[ref.name]]);
    return JSON.stringify([selected, part, of]);
  }

  show(): void {
    const { snapshot: snap, selected } = this.st;
    const [ref] = selected;
    if (!snap || !ref) this.showNothing(snap);
    else if (selected.length > 1) this.showSeveral(snap, selected);
    else if (ref.kind === "object") this.showObject(snap, ref);
    else this.showOther(snap, ref);
  }

  private onClick(id: string, f: () => void): void {
    byId(id).addEventListener("click", f);
  }

  /** `f` on a click on each button with this data attribute, told its value. */
  private onEach(data: string, f: (value: string) => void): void {
    for (const button of this.el.querySelectorAll<HTMLElement>(`[data-${data}]`)) {
      button.addEventListener("click", () => f(button.dataset[data] ?? ""));
    }
  }

  private showNothing(snap: EditorSnapshot | null): void {
    const locked = snap ? thingsOf(snap).filter((ref) => isLocked(snap, ref)) : [];
    const key = (keys: string, what: string) =>
      `<div>${keys
        .split(" ")
        .map((k) => `<span class="kbd">${k}</span>`)
        .join(" ")} ${what}</div>`;
    this.el.innerHTML =
      `<h3>Inspector</h3>` +
      (snap
        ? `<div class="summary-card"><div class="summary-title">${escapeHtml(snap.worldName)}</div>` +
          `<div class="summary-meta num">fw_world ${snap.version} · ${count(Object.keys(snap.objects).length, "object")} · ` +
          `${count(Object.keys(snap.robots).length, "robot")}</div></div>`
        : "") +
      `<div class="empty-note">Select something on the canvas to see and change its numbers.</div>` +
      `<div class="shortcut-list">` +
      key("Drag", "Move, with what is in its frame") +
      key("Ctrl/⌘ Drag", "Move it alone") +
      key("Shift Drag", "Select all in a box") +
      key("Shift Click", "Select one more") +
      key("Right-drag", "Move the view") +
      key("L", "Lock: every drag moves the view") +
      key("D", "Duplicate") +
      key("Del", "Delete") +
      key("Ctrl/⌘Z", "Undo") +
      key("Ctrl/⌘⇧Z", "Redo") +
      `</div>` +
      (locked.length
        ? `<div class="section-divider"></div><h3>Locked</h3><div class="parts">` +
          locked
            .map(
              (ref, i) =>
                `<button class="btn part" data-unlock="${i}"><span>${escapeHtml(ref.name)}</span>` +
                `<span class="badge global">Unlock</span></button>`,
            )
            .join("") +
          `</div>`
        : "");
    this.onEach("unlock", (i) => this.deps.post({ type: "setLocked", things: [locked[Number(i)]], locked: false }));
  }

  /** In whose frame some things stand, and whether the mouse moves them. */
  private belonging(snap: EditorSnapshot, refs: ThingRef[]): string {
    const entries = refs.map((ref) => entryOf(snap, ref));
    const parents = [...new Set(entries.map((o) => o?.parent ?? ""))];
    const own = new Set([...refs, ...below(snap, refs)].filter(isSolid).map((ref) => ref.name));
    const names = framesIn(snap).filter((path) => !own.has(path.split("/")[0]));
    const [now] = parents;
    if (now && parents.length === 1 && !names.includes(now)) names.push(now);
    const option = (value: string, text: string) =>
      `<option value="${escapeHtml(value)}"${parents.length === 1 && value === now ? " selected" : ""}>${escapeHtml(text)}</option>`;
    return (
      `<div class="field"><label for="selParent">Parent: what it goes with</label><div class="beside">` +
      `<select id="selParent">${parents.length > 1 ? "<option selected disabled>several</option>" : ""}` +
      `${option("", "none (the world)")}${names.map((n) => option(n, n)).join("")}</select>` +
      `<button id="btnDetach" class="btn" title="It has no parent any more, and stays where it is"` +
      `${parents.some(Boolean) ? "" : " disabled"}>Detach</button></div></div>` +
      `<label class="inline" title="The mouse does not move it: a press on it is one on the empty floor">` +
      `<input id="inpLocked" type="checkbox"${entries.every((o) => o?.locked) ? " checked" : ""}> Locked</label>`
    );
  }

  private bindBelonging(refs: ThingRef[]): void {
    const { post } = this.deps;
    const parent = byId<HTMLSelectElement>("selParent");
    parent.addEventListener("change", () =>
      post({ type: "setParent", things: refs, ...(parent.value ? { parent: parent.value } : {}) }),
    );
    this.onClick("btnDetach", () => post({ type: "setParent", things: refs }));
    const locked = byId<HTMLInputElement>("inpLocked");
    locked.addEventListener("change", () => post({ type: "setLocked", things: refs, locked: locked.checked }));
  }

  private showSeveral(snap: EditorSnapshot, refs: ThingRef[]): void {
    const { st, deps } = this;
    const arrange = (op: ArrangeOp, text: string, title: string) =>
      `<button class="btn" data-arrange="${op}" title="${title}">${text}</button>`;
    this.el.innerHTML =
      `<h3>${refs.length} selected</h3>` +
      `<div class="parts">` +
      refs
        .map(
          (ref, i) =>
            `<button class="btn part" data-one="${i}" title="Select it alone"><span>${escapeHtml(ref.name)}</span>` +
            `<span class="badge global">${KIND[ref.kind]}</span></button>`,
        )
        .join("") +
      `</div>` +
      this.belonging(snap, refs) +
      `<div class="section-divider"></div><h3>Arrange</h3><div class="row2">` +
      arrange("alignX", "Align X", "Their middles on the x of the first one's") +
      arrange("alignY", "Align Y", "Their middles on the y of the first one's") +
      (refs.length > 2
        ? arrange("distributeX", "Space X", "Their middles as far from each other along x") +
          arrange("distributeY", "Space Y", "Their middles as far from each other along y")
        : "") +
      `</div>`;
    this.bindBelonging(refs);
    this.onEach("one", (i) => {
      select(st, [refs[Number(i)]]);
      deps.selected();
    });
    this.onEach("arrange", (op) =>
      deps.post({
        type: "arrange",
        op: op as ArrangeOp,
        things: refs,
        alone: !st.snapshot?.options.childrenFollow,
      }),
    );
  }

  /** What is wrong with it, and what is in its frame. */
  private about(snap: EditorSnapshot, ref: ThingRef, type: string): string {
    const o = writtenOf(snap, ref) as WorldObject;
    const inIt = below(snap, [ref]).filter((it) => entryOf(snap, it)?.parent?.split("/")[0] === ref.name);
    const height = o.on
      ? `on top of ${o.on}`
      : o.autoZ
        ? `automatic (${o.parent ? "what is below it" : "placement"})`
        : "";
    const lines = [
      `Type: <strong>${escapeHtml(type)}</strong>`,
      ...(height ? [`Height: ${escapeHtml(height)}`] : []),
      ...(snap.held.includes(ref.name)
        ? [`Held by ${escapeHtml(o.parent ?? "")}: goes with it as the world runs`]
        : []),
      ...(inIt.length ? [`In its frame: ${escapeHtml(inIt.map((it) => it.name).join(", "))}`] : []),
    ];
    const problems = (snap.problems[ref.name] ?? []).map(
      (p) =>
        `<div class="problem-item ${escapeHtml(p.severity)}">${escapeHtml(p.code)}: ${escapeHtml(p.message)}</div>`,
    );
    return (
      `<h3>${KIND[ref.kind]} · ${escapeHtml(ref.name)}</h3>` +
      `<div class="empty-note">${lines.join("<br>")}</div>` +
      (problems.length ? `<div class="problem-list">${problems.join("")}</div>` : "")
    );
  }

  private backAgainst(snap: EditorSnapshot, ref: ThingRef): string {
    const title = "Puts its back against the nearest side of what is beside it";
    return `<button id="btnBack" class="btn" title="${title}"${isLocked(snap, ref) ? " disabled" : ""}>Back against the nearest side</button>`;
  }

  private bindBackAgainst(ref: ThingRef): void {
    this.onClick("btnBack", () =>
      this.deps.post({ type: "backAgainst", ref, alone: !this.st.snapshot?.options.childrenFollow }),
    );
  }

  private apply(ref: ThingRef, entry: WorldObject | WorldRobot | LayoutEntry): void {
    this.deps.post({ type: "update", ref, entry, alone: !this.st.snapshot?.options.childrenFollow });
  }

  /** A robot, or a layout entry. */
  private showOther(snap: EditorSnapshot, ref: ThingRef): void {
    const entry = writtenOf(snap, ref);
    const type =
      "robot" in entry
        ? entry.robot
        : `${["road", "along", "room", "grid"].find((kind) => kind in entry)}, ${assemblyOf(snap, ref).parts.length} parts`;
    this.el.innerHTML =
      this.about(snap, ref, type) +
      this.belonging(snap, [ref]) +
      placeFields(snap, ref) +
      `<button id="btnApply" class="btn primary">Apply</button>` +
      (ref.kind === "layout" ? this.backAgainst(snap, ref) : "");
    this.bindBelonging([ref]);
    this.onClick("btnApply", () => this.apply(ref, placed(snap, ref)));
    if (ref.kind === "layout") this.bindBackAgainst(ref);
  }

  private showObject(snap: EditorSnapshot, ref: ThingRef): void {
    const { name } = ref;
    const o = snap.written.objects[name];
    // what the object does not say is its asset's to say (asset.yaml), and is left unsaid by Apply
    const collision = o.collision === false ? "none" : o.collision === true ? "coacd" : (o.collision ?? "");
    const collisionOptions = [["", o.asset ? "the asset's" : "default"], ...COLLISION_MODES.map((c) => [c, c])]
      .map(([v, text]) => `<option value="${v}"${v === collision ? " selected" : ""}>${text}</option>`)
      .join("");
    const staticByDefault = snap.assets.find((a) => a.ref === o.asset)?.static ?? true;
    const isStatic = !o.joint && (o.static ?? staticByDefault); // on a joint it moves, and says nothing of static
    const color = rgbToHex(colorOf(snap, o));
    const { parts, frames } = assemblyOf(snap, ref);
    const [from, to] = extentOf(parts, frames[name]).xs;
    const step = Math.max(0.5, Math.round((to - from) * 10 + 2) / 10); // copies a little apart
    this.el.innerHTML =
      this.about(snap, ref, typeOf(o)) +
      this.partsAndJoints(snap, name) +
      this.belonging(snap, [ref]) +
      placeFields(snap, ref) +
      sizeFields(o) +
      `<div class="row2">` +
      `<div class="field"><label for="inpColor">Color</label><input id="inpColor" class="color-swatch" type="color" value="${color}"></div>` +
      `<div class="field"><label for="inpCollision">Collision</label><select id="inpCollision">${collisionOptions}</select></div>` +
      `</div><div class="row2">` +
      `<label class="inline"><input id="inpStatic" type="checkbox"${isStatic ? " checked" : ""}${o.joint ? " disabled" : ""}> Static</label>` +
      `<div class="field"><label for="inpMass">Mass (kg)</label><input id="inpMass" type="number" step="0.5" min="0.01" ` +
      `placeholder="${o.asset ? "the asset's" : "from size"}" value="${o.mass ?? ""}"${isStatic ? " disabled" : ""}></div>` +
      `</div><button id="btnApply" class="btn primary">Apply changes</button>` +
      `<div class="section-divider"></div><h3>Arrange</h3>` +
      this.backAgainst(snap, ref) +
      numbers(
        "Repeat in a row (copies, step X, step Y)",
        `step="0.1"`,
        [
          { id: "arrN", name: "Copies", value: 4, attrs: `min="2" step="1"` },
          { id: "arrDx", name: "Step X (m)", value: step },
          { id: "arrDy", name: "Step Y (m)", value: 0 },
        ],
        `<button id="btnArray" class="btn" title="Replaces it with a layout along: entry of the same name">Make row</button>`,
      ) +
      `<div class="empty-note">Shift+click other things to line them up or space them evenly.</div>`;

    this.bindParts(name);
    this.bindJoints(name);
    this.bindBelonging([ref]);
    this.bindBackAgainst(ref);
    this.onClick("btnArray", () =>
      this.deps.post({
        type: "arrayObject",
        name,
        count: numberIn("arrN"),
        step: [numberIn("arrDx") || 0, numberIn("arrDy") || 0],
      }),
    );
    const inpStatic = byId<HTMLInputElement>("inpStatic");
    const inpMass = byId<HTMLInputElement>("inpMass");
    inpStatic.addEventListener("change", () => (inpMass.disabled = inpStatic.checked));
    this.onClick("btnApply", () => {
      const next = placed<WorldObject>(snap, ref);
      resize(next);
      // only a colour picked here: a model without one keeps its own, and [0.5, 0.5, 0.5] is no exact #rrggbb
      const picked = byId<HTMLInputElement>("inpColor").value;
      if (picked !== color) next.color = hexToRgb(picked);
      const mode = byId<HTMLSelectElement>("inpCollision").value;
      if (mode) next.collision = mode as WorldObject["collision"];
      else delete next.collision;
      if (o.joint || inpStatic.checked === staticByDefault) delete next.static;
      else next.static = inpStatic.checked;
      const mass = Number(inpMass.value);
      if (!inpStatic.checked && mass > 0) next.mass = mass;
      else delete next.mass;
      this.apply(ref, next);
    });
  }

  /** An object's parts, to choose one, and for each joint in it where it starts: a slider and its number. */
  private partsAndJoints(snap: EditorSnapshot, name: string): string {
    const { joints, frames } = assemblyOf(snap, { kind: "object", name });
    const { st } = this;
    const row = (path: string): string => {
      const joint = joints.find((j) => j.name === path);
      return (
        `<button class="btn part" data-part="${escapeHtml(path)}" aria-pressed="${st.part === path}">` +
        `<span>${escapeHtml(path.slice(name.length + 1))}</span>` +
        `${joint ? `<span class="badge project">${joint.spec.type}</span>` : ""}</button>`
      );
    };
    const control = (j: AssemblyJoint, i: number): string => {
      const hinge = j.spec.type === "hinge";
      const [low, high] = jointEnds(j.spec);
      const [from, to] = hinge || j.spec.range ? [low, high] : [j.start - SLIDE_SPAN, j.start + SLIDE_SPAN];
      const what = `${j.name === name ? "It" : j.name.slice(name.length + 1)} starts at (${hinge ? "°" : "m"})`;
      const bounds = hinge || j.spec.range ? ` min="${low}" max="${high}"` : "";
      const chosen = isPartSelected(st, j.name) || st.part?.startsWith(`${j.name}/`);
      const joint = `data-joint="${escapeHtml(j.name)}"`;
      // the slider's steps count from its lowest: "any" lets it reach a range's ends, and it is rounded when read
      return (
        `<div class="field joint${chosen ? " chosen" : ""}">` +
        `<label for="joint${i}">${escapeHtml(what)}</label><div class="joint-row">` +
        `<input type="range" id="slider${i}" ${joint} data-step="${hinge ? 1 : 0.01}" min="${from}" max="${to}" ` +
        `step="any" value="${j.start}" aria-label="${escapeHtml(what)}">` +
        `<input type="number" id="joint${i}" ${joint} step="any"${bounds} value="${j.start}"></div></div>`
      );
    };
    // the groups in between too: a drawer with its knob is on one joint
    const paths = Object.keys(frames)
      .filter((path) => path !== name)
      .sort();
    const list = paths.length
      ? `<div class="field"><span class="label">Parts (or click one on the canvas)</span><div class="parts">${paths.map(row).join("")}</div></div>`
      : "";
    return list + joints.map(control).join("");
  }

  private bindParts(name: string): void {
    this.onEach("part", (part) => {
      select(this.st, [{ kind: "object", name }], this.st.part === part ? undefined : part);
      this.deps.selected();
      [...this.el.querySelectorAll<HTMLElement>("[data-part]")].find((b) => b.dataset.part === part)?.focus();
    });
  }

  /** The joints follow their sliders on the canvas and in a paused world; let go, world.yaml has it. */
  private bindJoints(name: string): void {
    const { st, deps } = this;
    const inputs = [...this.el.querySelectorAll<HTMLInputElement>("input[data-joint]")];
    const previews = new Previews(deps.post);
    for (const input of inputs) {
      const joint = input.dataset.joint ?? "";
      const other = inputs.find((i) => i !== input && i.dataset.joint === joint);
      const read = (): number => {
        const step = Number(input.dataset.step);
        const v = Number(input.value);
        if (!step || v === Number(input.min) || v === Number(input.max)) return v;
        return Number((Math.round(v / step) * step).toFixed(4));
      };
      const usable = () => input.value !== "" && input.checkValidity();
      input.addEventListener("input", () => {
        if (!usable()) return;
        const position = read();
        if (other) other.value = String(position);
        holdJoint(st, joint, position);
        deps.moved();
        previews.show({ type: "previewJoint", joint, position });
      });
      input.addEventListener("change", () => {
        st.joint = undefined;
        previews.stop();
        if (usable()) deps.post({ type: "commitJoint", name, joint, position: read() });
        else input.reportValidity();
      });
      // held, and let go where it was: that is no change
      input.addEventListener("blur", () => (st.joint = undefined));
      input.addEventListener("pointerup", () => setTimeout(() => (st.joint = undefined)));
    }
  }
}
