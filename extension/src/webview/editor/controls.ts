// The toolbar and the keys.

import { count } from "../../shared/format";
import type { EditorOptions, EditorToHostMessage } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { canDelete, type EditorState } from "./state";

export interface ControlDeps {
  post: (m: EditorToHostMessage) => void;
  /** Another mode, another setting: all is to be shown anew. */
  changed: () => void;
  resetView: () => void;
  /** Escape: what the mouse is doing is given up, or else nothing is selected any more. */
  escape: () => void;
}

export class Controls {
  private readonly buttons = {
    undo: byId<HTMLButtonElement>("btnUndo"),
    redo: byId<HTMLButtonElement>("btnRedo"),
    duplicate: byId<HTMLButtonElement>("btnDup"),
    delete: byId<HTMLButtonElement>("btnDel"),
  };
  private readonly switches = {
    viewOnly: byId<HTMLButtonElement>("btnLock"),
    childrenFollow: byId<HTMLButtonElement>("btnFollow"),
  };
  private readonly modes = { "2d": byId<HTMLButtonElement>("mode2d"), "3d": byId<HTMLButtonElement>("mode3d") };

  constructor(
    private readonly st: EditorState,
    private readonly deps: ControlDeps,
  ) {
    const { post } = deps;
    for (const [mode, button] of Object.entries(this.modes)) {
      button.addEventListener("click", () => {
        st.mode = mode as EditorState["mode"];
        deps.changed();
      });
    }
    for (const [what, button] of Object.entries(this.buttons)) {
      button.addEventListener("click", () => this.run(what as keyof typeof this.buttons));
    }
    for (const [option, button] of Object.entries(this.switches)) {
      button.addEventListener("click", () => this.toggle(option as keyof EditorOptions));
    }
    byId("btnResetView").addEventListener("click", deps.resetView);
    byId("btnPauseToggle").addEventListener("click", () => post({ type: "togglePause" }));
    byId("btnInstallLib").addEventListener("click", () =>
      post({ type: "openCommand", command: "fwSim.installLibrary" }),
    );
    byId("btnImportFile").addEventListener("click", () =>
      post({ type: "openCommand", command: "fwSim.importAssetFile" }),
    );
    window.addEventListener("keydown", (ev) => this.key(ev));
  }

  private run(what: keyof typeof this.buttons): void {
    const { st } = this;
    const { post } = this.deps;
    if (what === "undo" || what === "redo") post({ type: what });
    else if (canDelete(st)) post({ type: what, things: st.selected });
  }

  private toggle(option: keyof EditorOptions): void {
    const snapshot = this.st.world?.snapshot;
    if (!snapshot) return;
    snapshot.options = { ...snapshot.options, [option]: !snapshot.options[option] };
    this.deps.post({ type: "options", options: snapshot.options });
    this.deps.changed();
  }

  /** Not while something is typed or chosen from a list. */
  private key(ev: KeyboardEvent): void {
    if (["INPUT", "SELECT", "TEXTAREA"].includes((ev.target as HTMLElement | null)?.tagName ?? "")) return;
    const key = ev.key.toLowerCase();
    const command = ev.metaKey || ev.ctrlKey;
    if (key === "escape") this.deps.escape();
    else if (command && key === "z") this.run(ev.shiftKey ? "redo" : "undo");
    else if (command && key === "y") this.run("redo");
    else if (command || ev.altKey) return;
    else if (key === "delete" || key === "backspace") this.run("delete");
    else if (key === "d") this.run("duplicate");
    else if (key === "l") this.toggle("viewOnly");
    else return;
    ev.preventDefault();
  }

  /** Shows what can be done now, and how the world is. */
  show(): void {
    const { st, buttons, modes, switches } = this;
    for (const [mode, button] of Object.entries(modes)) button.classList.toggle("active", st.mode === mode);
    const snap = st.world?.snapshot;
    if (!snap) return;
    buttons.undo.disabled = !snap.canUndo;
    buttons.redo.disabled = !snap.canRedo;
    buttons.duplicate.disabled = buttons.delete.disabled = !canDelete(st);
    switches.viewOnly.ariaPressed = String(snap.options.viewOnly);
    switches.childrenFollow.ariaPressed = String(snap.options.childrenFollow);
    byId("hudHint").textContent =
      st.mode === "3d"
        ? "Drag to orbit · Right-drag to pan · Scroll to zoom"
        : snap.options.viewOnly
          ? "Locked: drag to pan · Click to select · Scroll to zoom"
          : "Drag to move · Shift-drag to select · Right-drag to pan · Scroll to zoom";
    const { objects, robots } = snap.scene;
    byId("hudCounts").textContent =
      `${count(Object.keys(objects).length, "object")} · ${count(Object.keys(robots).length, "robot")}`;
    const { running, paused, backend } = snap.runtime;
    const phase = running ? (paused ? "paused" : "running") : "stopped";
    byId("rtPill").className = `rt-status ${phase}`;
    byId("rtLabel").textContent = `${backend} · ${phase}`;
    const pause = byId("btnPauseToggle");
    pause.style.display = running ? "" : "none";
    pause.textContent = paused ? "Resume" : "Pause";
  }
}
