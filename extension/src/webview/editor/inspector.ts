// The right-hand pane: what is selected, what world.yaml says of it, and what can be done with it.
// Every dynamic string is HTML-escaped.

import { type AssemblyJoint, extentOf, jointEnds } from "../../shared/assembly";
import { escapeHtml, roundNum } from "../../shared/format";
import { LAYOUT_KINDS } from "../../shared/params";
import type { LayoutEntry, WorldObject, WorldRobot, WorldView } from "../../shared/types";
import { type Holder, holderName } from "../../shared/views";
import {
  type ArrangeOp,
  asHolder,
  type Edit,
  type EditorToHostMessage,
  isSolid,
  type Staying,
  type ThingRef,
  type Written,
} from "../../shared/webview_protocol";
import { byId } from "../dom";
import { type Around, type Field, layoutFields, objectFields, robotFields, Unread, viewFields } from "./fields";
import { Previews } from "./previews";
import type { Shown } from "./shown";
import { colorOf, countsOf, type EditorState, hold, isPartSelected, problemsOf, select } from "./state";

export interface InspectorDeps {
  post: (m: EditorToHostMessage) => void;
  /** Something else was selected here. */
  selected: () => void;
  /** A joint is moved here: the world looks otherwise. */
  moved: () => void;
  /** Whether the 3D WebGL preview is actually active. */
  has3d: () => boolean;
}

const KIND = { object: "Object", layout: "Layout", robot: "Robot", view: "View" } as const;
const SAVE =
  `<div class="section-divider"></div><button id="btnSave" class="btn" title="Puts it in an asset library, with all ` +
  `that is in its frame and its joints, to place more of it">Save as asset…</button>`;
const SLIDE_SPAN = 1; // m: how far a slide's slider goes to each side when the slide has no range

/** A labelled field of several number inputs beside each other, each with a name of its own. */
function numbers(label: string, step: number, inputs: { id: string; name: string; value: number }[]): string {
  const html = inputs.map(
    ({ id, name, value }) => `<input id="${id}" type="number" step="${step}" value="${value}" aria-label="${name}">`,
  );
  const row = `<div class="row${inputs.length}">${html.join("")}</div>`;
  return `<div class="field"><label for="${inputs[0].id}">${label}</label>${row}</div>`;
}
const numberIn = (id: string): number => Number(byId<HTMLInputElement>(id).value);

/** The thing whose frame that is. */
const topOf = (to: Holder | undefined): string => holderName(to).split("/")[0];

/** What a thing is, in a few words. */
function typeOf(world: Shown, ref: ThingRef): string {
  if (ref.kind === "view") return "camera, no part of the simulation";
  const entry = world.entry(ref) as WorldRobot | LayoutEntry | WorldObject;
  if ("robot" in entry) return entry.robot;
  if (ref.kind === "layout") {
    const kind = LAYOUT_KINDS.find((it) => it in entry);
    return `${kind}, ${world.assembly(ref).parts.length} parts`;
  }
  const o = world.objectAt(ref.name) as WorldObject;
  const { asset } = entry as WorldObject;
  const shape = (["box", "cylinder", "sphere", "plane", "file"] as const).find((kind) => o[kind] !== undefined);
  return `${asset ? `asset (${asset})` : (shape ?? "group")}${o.joint ? ` on a ${o.joint.type}` : ""}`;
}

export class Inspector {
  /** Which lists are open, whatever is selected. */
  private readonly open = new Map<string, boolean>();
  /** What it shows, as text. */
  private shown = "";
  /** Something was added or taken away in it: it does not show the world as that is. */
  private ahead = false;
  private readonly previews: Previews;
  /** Uncommitted joint preview currently sent to a paused simulator, with its committed start position. */
  private previewedJoint: { joint: string; start: number } | undefined;

  constructor(
    private readonly el: HTMLElement,
    private readonly st: EditorState,
    private readonly deps: InspectorDeps,
  ) {
    this.previews = new Previews(deps.post);
  }

  private key(): string {
    const { world, selected, part } = this.st;
    if (!world || !selected.length) return "";
    const of = selected.map((ref) => {
      return [world.entry(ref), world.height(ref), world.isHeld(ref), problemsOf(world, ref)];
    });
    return JSON.stringify([selected, part, of]);
  }

  /** Shows the world as it is now, but does not take away what is being typed for what looks the same. */
  refresh(): void {
    if (this.ahead || !this.el.contains(document.activeElement) || this.key() !== this.shown) this.show();
  }

  show(): void {
    this.previews.stop();
    const { world, selected } = this.st;
    const [ref] = selected;
    const focused = this.el.contains(document.activeElement) ? document.activeElement?.id : "";
    this.shown = this.key();
    this.ahead = false;
    if (!world || !ref) this.showNothing(world);
    else if (selected.length > 1) this.showSeveral(world, selected);
    else this.showOne(world, ref);
    if (focused) document.getElementById(focused)?.focus();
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

  private showNothing(world: Shown | null): void {
    const locked = world ? world.things().filter((ref) => world.isLocked(ref)) : [];
    const { snapshot } = world ?? {};
    const is3d = this.deps.has3d();
    const key = (keys: string, what: string) =>
      `<div>${keys
        .split(" ")
        .map((k) => `<span class="kbd">${k}</span>`)
        .join(" ")} ${what}</div>`;
    this.el.innerHTML =
      `<h3>Inspector</h3>` +
      (snapshot
        ? `<div class="summary-card"><div class="summary-title">${escapeHtml(snapshot.worldName)}</div>` +
          `<div class="summary-meta num">fw_world ${snapshot.version} · ${countsOf(snapshot.scene)}</div></div>`
        : "") +
      `<div class="empty-note">Select something on the canvas to see and change its numbers.</div>` +
      `<div class="shortcut-list">` +
      (is3d
        ? key("W", "Arrows, to move it") + key("E", "Rings, to turn it") + key("R", "Grips, to shape it")
        : key("Drag", "Move, with what is in its frame")) +
      key("Ctrl/⌘ Drag", "Move it alone") +
      (is3d ? "" : key("Shift Drag", "Select all in a box")) +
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
  private belonging(world: Shown, refs: ThingRef[]): string {
    const parents = [...new Set(refs.map((ref) => holderName(world.holderOf(ref))))];
    const names = [...this.holders(world, refs).keys()];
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
      `<input id="inpLocked" type="checkbox"${refs.every((ref) => world.isLocked(ref)) ? " checked" : ""}> Locked</label>`
    );
  }

  /** What some things can go with, by the names that they are chosen by: a view also with a robot. */
  private holders(world: Shown, refs: ThingRef[]): Map<string, Holder> {
    const own = new Set([...refs, ...world.below(refs)].filter(isSolid).map((ref) => ref.name));
    const parents = world.parents().map((parent) => ({ parent }));
    const robots = Object.keys(world.snapshot.scene.robots).map((follow) => ({ follow }));
    const all: Holder[] = [
      ...parents.filter((it) => !own.has(topOf(it))),
      ...(refs.every(({ kind }) => kind === "view") ? robots : []),
    ];
    return new Map(all.map((it) => [holderName(it), it]));
  }

  private bindBelonging(world: Shown, refs: ThingRef[]): void {
    const { post } = this.deps;
    const parent = byId<HTMLSelectElement>("selParent");
    parent.addEventListener("change", () => {
      const to = this.holders(world, refs).get(parent.value);
      post({ type: "setParent", things: refs, ...(to ? { to } : {}) });
    });
    this.onClick("btnDetach", () => post({ type: "setParent", things: refs }));
    const locked = byId<HTMLInputElement>("inpLocked");
    locked.addEventListener("change", () => post({ type: "setLocked", things: refs, locked: locked.checked }));
  }

  private showSeveral(world: Shown, refs: ThingRef[]): void {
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
      this.belonging(world, refs) +
      `<div class="section-divider"></div><h3>Arrange</h3><div class="row2">` +
      arrange("alignX", "Align X", "Their middles on the x of the first one's") +
      arrange("alignY", "Align Y", "Their middles on the y of the first one's") +
      (refs.length > 2
        ? arrange("distributeX", "Space X", "Their middles as far from each other along x") +
          arrange("distributeY", "Space Y", "Their middles as far from each other along y")
        : "") +
      `</div>` +
      (refs.some(isSolid) ? SAVE : "");
    this.bindBelonging(world, refs);
    this.bindSave(refs);
    this.onEach("one", (i) => {
      select(st, [refs[Number(i)]]);
      deps.selected();
    });
    this.onEach("arrange", (op) =>
      deps.post({ type: "arrange", op: op as ArrangeOp, things: refs, alone: this.alone(world) }),
    );
  }

  /** By the toolbar's switch: what stands in the frame of what is changed here stays where it is. */
  private readonly alone = ({ snapshot }: Shown): boolean => !snapshot.options.childrenFollow;

  /** What it is, what is wrong with it, and what is in its frame. */
  private about(world: Shown, ref: ThingRef): string {
    const { parent, on, autoZ, asset } = world.entry(ref) as WorldObject;
    const { joint, group } = (ref.kind === "object" && world.objectAt(ref.name)) || {};
    const own = topOf(asHolder(ref));
    const inIt = world.below([ref]).filter((it) => topOf(world.holderOf(it)) === own);
    const height = on ? `on top of ${on}` : autoZ ? `automatic (${parent ? "what is below it" : "placement"})` : "";
    const lines = [
      `Type: <strong>${escapeHtml(typeOf(world, ref))}</strong>`,
      ...(asset && group
        ? ["Made of parts. What you change of them is kept in this world: the asset stays as it is."]
        : []),
      ...(height ? [`Height: ${escapeHtml(height)}`] : []),
      ...(world.isHeld(ref)
        ? [
            joint
              ? `On ${escapeHtml(parent ?? "")} by its joint: the two do not collide`
              : `Held by ${escapeHtml(parent ?? "")}: goes with it as the world runs`,
          ]
        : []),
      ...(inIt.length ? [`In its frame: ${escapeHtml(inIt.map((it) => it.name).join(", "))}`] : []),
    ];
    const problems = problemsOf(world, ref).map(
      (p) =>
        `<div class="problem-item ${escapeHtml(p.severity)}">${escapeHtml(p.code)}: ${escapeHtml(p.message)}</div>`,
    );
    return (
      `<h3>${KIND[ref.kind]} · ${escapeHtml(ref.name)}</h3>` +
      `<div class="empty-note">${lines.join("<br>")}</div>` +
      (problems.length ? `<div class="problem-list">${problems.join("")}</div>` : "")
    );
  }

  private showOne(world: Shown, ref: ThingRef): void {
    const { part } = this.st;
    const fields = this.fieldsOf(world, ref);
    const stays = this.alone(world) ? "all" : "none";
    this.el.innerHTML =
      this.about(world, ref) +
      (ref.kind === "object" ? this.partsAndJoints(world, ref) : "") +
      (part ? `<h3>Part · ${escapeHtml(part.slice(ref.name.length + 1))}</h3>` : this.belonging(world, [ref])) +
      `<form id="entry" novalidate><div id="fields"></div><button id="btnApply" class="btn primary">Apply</button></form>` +
      (part || !isSolid(ref) ? "" : this.arrangement(world, ref));
    byId("fields").replaceWith(fields.el);
    byId("entry").addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.commit(ref, fields.read, stays);
    });
    if (ref.kind === "object") {
      this.bindParts(ref);
      this.bindJoints(ref);
    }
    if (!part) this.bindBelonging(world, [ref]);
    if (!part && isSolid(ref)) this.bindArrangement(world, ref);
  }

  /** What world.yaml says of a thing, or, if one of its parts is meant, of that: read, it is all of the thing. */
  private fieldsOf(world: Shown, ref: ThingRef): Field<Written> {
    const entry = world.entry(ref) as Written;
    const around: Around = {
      installed: world.snapshot.assets.map((asset) => asset.ref),
      robots: Object.keys(world.snapshot.scene.robots),
      assets: world.assets,
      open: this.open,
      unset: (o) => ({
        static: world.model(o)?.static ?? true,
        color: o.asset || o.file ? "the model's own" : colorOf(world, o),
        mass: o.asset ? "the asset's" : "from size",
        collision: o.asset ? "the asset's" : "default",
      }),
      changed: () => {
        this.ahead = true;
        this.commit(ref, fields.read, this.alone(world) ? "all" : "none");
      },
    };
    const { part = ref.name } = this.st;
    const place = { height: roundNum(world.height(ref, part)) };
    const fields: Field<Written> = {
      object: () => objectFields(entry as WorldObject, part, "f", around, place),
      layout: () => layoutFields(entry as LayoutEntry, "f", around, place),
      robot: () => robotFields(entry as WorldRobot, "f"),
      view: () => viewFields(entry as WorldView, "f", around),
    }[ref.kind]();
    return fields;
  }

  /** World.yaml gets what the fields say, if that can be read. */
  private commit(ref: ThingRef, read: () => Written, stays: Staying): void {
    try {
      this.deps.post({ type: "update", ref, entry: read(), stays });
    } catch (e) {
      if (!(e instanceof Unread)) throw e;
      for (let el = e.input.closest("details"); el; el = el.parentElement?.closest("details") ?? null) el.open = true;
      e.input.reportValidity();
    }
  }

  /** What can be done with a thing by what is around it, and with an object that there are to be more of. */
  private arrangement(world: Shown, ref: ThingRef): string {
    const { parts, frames } = world.assembly(ref);
    const [from, to] = frames[ref.name] ? extentOf(parts, frames[ref.name]).xs : [0, 0];
    const step = Math.max(0.5, Math.round((to - from) * 10 + 2) / 10); // copies a little apart
    return (
      `<div class="section-divider"></div><h3>Arrange</h3>` +
      `<button id="btnBack" class="btn" title="Puts its back against the nearest side of what is beside it"` +
      `${world.isLocked(ref) ? " disabled" : ""}>Back against the nearest side</button>` +
      (ref.kind === "object"
        ? numbers("Repeat in a row (copies, step X, step Y)", 0.1, [
            { id: "arrN", name: "Copies", value: 4 },
            { id: "arrDx", name: "Step X (m)", value: step },
            { id: "arrDy", name: "Step Y (m)", value: 0 },
          ]) +
          `<button id="btnArray" class="btn" title="Replaces it with a layout along: entry of the same name">Make row</button>`
        : "") +
      `<div class="empty-note">Shift+click other things to line them up or space them evenly.</div>` +
      SAVE
    );
  }

  private bindSave(things: ThingRef[]): void {
    const command = "fwSim.saveAsAsset";
    const save = this.el.querySelector("#btnSave");
    save?.addEventListener("click", () => this.deps.post({ type: "openCommand", command, things }));
  }

  private bindArrangement(world: Shown, ref: ThingRef): void {
    const { post } = this.deps;
    this.bindSave([ref]);
    this.onClick("btnBack", () => post({ type: "backAgainst", ref, alone: this.alone(world) }));
    if (ref.kind !== "object") return;
    byId<HTMLInputElement>("arrN").step = "1";
    this.onClick("btnArray", () =>
      post({
        type: "arrayObject",
        name: ref.name,
        count: numberIn("arrN"),
        step: [numberIn("arrDx") || 0, numberIn("arrDy") || 0],
      }),
    );
  }

  /** An object's parts, to choose one, and for each joint in it where it starts: a slider and its number. */
  private partsAndJoints(world: Shown, ref: ThingRef): string {
    const { name } = ref;
    const { joints, frames } = world.assembly(ref);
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
      .filter((path) => path !== name && world.objectAt(path))
      .sort();
    const list = paths.length
      ? `<div class="field"><span class="label">Parts (or click one on the canvas)</span><div class="parts">${paths.map(row).join("")}</div></div>`
      : "";
    return list + joints.map(control).join("");
  }

  private bindParts(ref: ThingRef): void {
    this.onEach("part", (part) => {
      select(this.st, [ref], this.st.part === part ? undefined : part);
      this.deps.selected();
      [...this.el.querySelectorAll<HTMLElement>("[data-part]")].find((b) => b.dataset.part === part)?.focus();
    });
  }

  /** The joints follow their sliders on the canvas and in a paused world; let go, world.yaml has it. What hangs on them
   * goes along. */
  private bindJoints(ref: ThingRef): void {
    const { st, deps, previews } = this;
    const inputs = [...this.el.querySelectorAll<HTMLInputElement>("input[data-joint]")];
    const startByJoint = new Map<string, number>();
    for (const input of inputs) {
      const j = input.dataset.joint ?? "";
      if (j && !startByJoint.has(j)) startByJoint.set(j, Number(input.value));
    }
    /** Held, and let go without committing: revert both local draft and any paused-sim preview. */
    const letGo = (): void => {
      previews.stop();
      if (this.previewedJoint) {
        const { joint, start } = this.previewedJoint;
        this.previewedJoint = undefined;
        for (const el of inputs) {
          if (el.dataset.joint === joint) el.value = String(start);
        }
        previews.showNow({ type: "previewJoint", joint, position: start });
      }
      if (!st.draft) return;
      hold(st);
      deps.moved();
    };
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
      const from = (start: number): Edit | undefined => {
        const entry = st.world?.changed(joint, (o) => (o.joint ? { ...o, joint: { ...o.joint, start } } : o));
        return entry && { type: "update", ref, entry, stays: "none" };
      };
      input.addEventListener("input", () => {
        if (!usable()) return;
        const position = read();
        if (other) other.value = String(position);
        if (this.previewedJoint?.joint !== joint) {
          this.previewedJoint = { joint, start: startByJoint.get(joint) ?? position };
        }
        hold(st, from(position));
        deps.moved();
        previews.show({ type: "previewJoint", joint, position });
      });
      input.addEventListener("change", () => {
        previews.stop();
        const edit = usable() ? from(read()) : undefined;
        if (!edit) {
          input.reportValidity();
          letGo();
          return;
        }
        this.previewedJoint = undefined;
        st.draft = undefined; // it is shown so until world.yaml has it
        deps.post(edit);
      });
      input.addEventListener("blur", letGo);
      input.addEventListener("pointerup", () => setTimeout(letGo));
    }
  }
}
