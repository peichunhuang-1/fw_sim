// Interactive World Editor WebviewPanel controller:
// bridges the 2D/3D canvas webview, Undo/Redo history, lossless world.yaml writes,
// auto-pause on edit, and live in-place simulator pose previews.

import * as fs from "node:fs";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { type Robots } from "../robots";
import { type AssemblyPart, jointEnds, objectAt } from "../shared/assembly";
import { errorMessage, roundNum } from "../shared/format";
import { type LayoutEntry, type World, type WorldObject, type WorldRobot } from "../shared/types";
import { createNonce } from "../shared/webview_html";
import {
  EDITOR_COMMANDS,
  type EditorOptions,
  type EditorToHostMessage,
  type HostToEditorMessage,
  isSolid,
  type Placement,
  type ThingRef,
} from "../shared/webview_protocol";
import { notifyAutoPaused, ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "../world/auto_pause";
import { loadWorld, parseWorld, writeWorldFile } from "../world/io";
import { assetInfos } from "../world/layout_expand";
import { worldKey } from "../world/wire";
import { movedObjects } from "../world/world_sync";
import { arrayObject, backAgainst, createPaletteObject, pullObject } from "./editor_geometry";
import { EditorHistory } from "./editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot, sceneOf } from "./editor_model";
import { worldEditorPage } from "./editor_page";
import { nextUniqueName, SceneTree } from "./scene_tree";

/** Where the editor's options are kept: VS Code's workspace state. */
type Store = Pick<vscode.Memento, "get" | "update">;
const OPTIONS = "fwSim.worldEditor.options";
const DEFAULT_OPTIONS: EditorOptions = { viewOnly: false, childrenFollow: true };

export class WorldEditor {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  /** By world.yaml: a window with several folders can open another one. */
  private readonly histories = new Map<string, EditorHistory>();
  private pendingFocus: ThingRef | undefined;
  /** What a paused world is yet to be shown of a drag: the last place of each thing, not every one on its way. */
  private readonly toShow = new Map<string, Placement>();
  private showing = false;
  /** What it was shown of drags, by object, since it was last brought in line with world.yaml. */
  private readonly shown = new Set<string>();
  /** What it brings along itself, with what holds it. */
  private held = new Set<string>();
  private options: EditorOptions;
  private onSceneChanged: (() => void) | undefined;
  /** The controller state the last snapshot showed; ticks (k, t_ns, rtf) do not change it. */
  private shownKey: string | undefined;
  private readonly onCtlChange: () => void;

  constructor(
    private readonly ctl: WorldController,
    private readonly robots: Robots,
    private readonly out: vscode.OutputChannel,
    private readonly store?: Store,
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...store?.get<Partial<EditorOptions>>(OPTIONS) };
    // The controller emits "change" on every sim tick, even while paused: push a snapshot only
    // when something the editor shows changed, or each tick would reset drags and inspector inputs.
    this.onCtlChange = () => {
      if (this.controllerKey() !== this.shownKey) this.pushSnapshot();
    };
    ctl.on("change", this.onCtlChange);
  }

  private controllerKey(): string {
    const caps = this.ctl.capabilities;
    return JSON.stringify([
      this.ctl.state.worldFile,
      this.ctl.running,
      !!this.ctl.state.status?.paused,
      this.ctl.state.backend,
      caps.hot_edit_pose,
      caps.hot_edit_topology,
    ]);
  }

  setChangeHook(fn: () => void): void {
    this.onSceneChanged = fn;
  }

  open(focus?: ThingRef): void {
    this.ctl.worldFile(); // throws WorldProblem if no world is open
    this.pendingFocus = focus;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      if (this.ready) this.focusPending();
      return;
    }
    this.ready = false;
    const panel = vscode.window.createWebviewPanel("fwSim.worldEditor", "World Editor", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.webview.html = worldEditorPage(createNonce(), panel.webview.cspSource, "fw sim World Editor");
    panel.webview.onDidReceiveMessage((m: EditorToHostMessage) => void this.handleMessage(m));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
    });
  }

  private focusPending(): void {
    if (this.pendingFocus) this.post({ type: "focus", ref: this.pendingFocus });
    this.pendingFocus = undefined;
  }

  private history(worldFile: string): EditorHistory {
    let history = this.histories.get(worldFile);
    if (!history) this.histories.set(worldFile, (history = new EditorHistory(50)));
    return history;
  }

  /** Called when world.yaml or Asset Libraries change externally. */
  reload(): void {
    this.pushSnapshot();
  }

  private post(msg: HostToEditorMessage): void {
    void this.panel?.webview.postMessage(msg);
  }

  private pushSnapshot(select?: ThingRef[]): void {
    if (!this.panel || !this.ready) return;
    const worldFile = this.ctl.state.worldFile;
    if (!worldFile) return;
    this.shownKey = this.controllerKey();
    try {
      const world = loadWorld(worldFile);
      const caps = this.ctl.capabilities;
      const history = this.history(worldFile);
      const snapshot = buildEditorSnapshot(world, readConfig().assetsRoot, {
        runtime: {
          running: this.ctl.running,
          paused: !!this.ctl.state.status?.paused,
          backend: this.ctl.state.backend,
          hotEditPose: caps.hot_edit_pose,
          hotEditTopology: caps.hot_edit_topology,
        },
        canUndo: !!history.last("undo"),
        canRedo: !!history.last("redo"),
        options: this.options,
      });
      this.held = new Set(snapshot.held);
      this.panel.title = `World Editor: ${world.name}`;
      this.post({ type: "snapshot", snapshot, ...(select ? { select } : {}) });
      this.focusPending();
    } catch (e) {
      this.out.appendLine(`world editor: ${errorMessage(e)}`);
    }
  }

  /** One edit of the scene: the world paused, world.yaml written, and the world brought in line with it. The things
   * `mutate` returns are selected then. An edit that is the `editorOnly`'s to know of pauses nothing. */
  private async commit(
    actionLabel: string,
    mutate: (tree: SceneTree) => ThingRef[] | void,
    editorOnly = false,
  ): Promise<void> {
    const worldFile = this.ctl.worldFile();
    this.toShow.clear();
    if (!editorOnly) await ensurePausedForEdit(this.ctl, actionLabel, notifyAutoPaused);
    // from the file as it is now to the file as it will be without a pause between: another edit may be under way
    const text = fs.readFileSync(worldFile, "utf8");
    const before = parseWorld(text, worldFile);
    const tree = new SceneTree(sceneOf(before), assetInfos(before.folder, readConfig().assetsRoot));
    const select = mutate(tree)?.filter((ref) => tree.entry(ref));
    const written = applySceneStateToWorldFile(worldFile, tree.scene);
    const after = fs.readFileSync(worldFile, "utf8");
    if (after === text) return this.pushSnapshot(select); // Apply with nothing changed: no step for Undo
    this.history(worldFile).record({ before: text, after });
    await this.bringInLine(before, written);
    this.onSceneChanged?.();
    this.pushSnapshot(select);
  }

  /** The world, if it runs, follows what was written to world.yaml. */
  private async bringInLine(before: World, written: World): Promise<void> {
    const shown = [...this.shown];
    this.shown.clear();
    if (!this.ctl.running || (worldKey(before) === worldKey(written) && !shown.length)) return;
    const root = readConfig().assetsRoot;
    const inStep = this.ctl.capabilities.hot_edit_pose && this.ctl.state.applied === worldKey(before);
    // objects that are only somewhere else are moved there, those a drag only showed elsewhere too: nothing is built again
    const moved = inStep && movedObjects(this.ctl.expand(before, root), this.ctl.expand(written, root), shown);
    const move = async (): Promise<boolean> => {
      if (!this.isPausedWorld()) return false; // resumed before this had its turn
      for (const { name, ...pose } of moved || []) await this.ctl.request("update_object_pose", { name, ...pose });
      return true;
    };
    if (!moved || !(await this.ctl.inTurn(move).catch(() => false))) {
      for (const line of await this.robots.apply()) this.out.appendLine(`world editor: ${line}`);
    }
    this.ctl.noteApplied(written);
  }

  /** An edit of one object; nothing if it is gone by now (a second click, before the page heard of the first). */
  private editObject(
    actionLabel: string,
    name: string,
    edit: (o: WorldObject, tree: SceneTree) => void,
  ): Promise<void> {
    return this.commit(actionLabel, (tree) => {
      const o = tree.scene.objects[name];
      if (o) edit(o, tree);
      return [{ kind: "object", name }];
    });
  }

  private isPausedWorld(): boolean {
    return this.ctl.running && !!this.ctl.state.status?.paused;
  }

  /** Shows what the mouse holds, if the world is paused when it comes to that, and has it. */
  private async preview(command: string, fields: Record<string, unknown>): Promise<void> {
    const show = async () => void (this.isPausedWorld() && (await this.ctl.request(command, fields, 2000)));
    await this.ctl.inTurn(show).catch(() => undefined);
  }

  /** Shows a drag in a paused world, as fast as it takes that. */
  private async showMove(places: Placement[]): Promise<void> {
    if (!this.isPausedWorld() || !this.ctl.capabilities.hot_edit_pose) return;
    for (const place of places) if (!this.held.has(place.name)) this.toShow.set(place.name, place);
    if (this.showing) return;
    this.showing = true;
    for (let [next] = this.toShow.values(); next; [next] = this.toShow.values()) {
      const { name, position, yaw, rotation } = next;
      this.toShow.delete(name);
      this.shown.add(name);
      await this.preview("update_object_pose", { name, position, ...(rotation ? { rotation } : { yaw }) });
    }
    this.showing = false;
  }

  private async handleBackAgainst(ref: ThingRef, alone: boolean): Promise<void> {
    let found = false;
    await this.commit(`put ${ref.name} against what is next to it`, (tree) => {
      const pose = tree.pose(ref);
      if (!pose || !isSolid(ref)) return;
      const frames = tree.frames();
      const partsOf = (name: string): AssemblyPart[] => frames.assembly(name).parts;
      const along = tree.withChildren(ref).filter(isSolid);
      const others = Object.keys(frames.things).filter((name) => !along.some((it) => it.name === name));
      const place = backAgainst(pose, partsOf(ref.name), others.flatMap(partsOf));
      found = !!place;
      if (place) tree.move([{ ...ref, ...place }], alone);
      return [ref];
    });
    if (!found) void ui.info("fw sim: there is nothing beside it to put it against");
  }

  private async handleUndoRedo(way: "undo" | "redo"): Promise<void> {
    const worldFile = this.ctl.worldFile();
    const history = this.history(worldFile);
    if (!history.last(way)) return;
    await ensurePausedForEdit(this.ctl, way, notifyAutoPaused);
    const step = history.last(way);
    if (!step) return; // another one took it meanwhile
    const [from, to] = way === "undo" ? [step.after, step.before] : [step.before, step.after];
    const before = loadWorld(worldFile);
    if (fs.readFileSync(worldFile, "utf8") === from) writeWorldFile(worldFile, to);
    // edited since by hand or from the sidebar: that stays, and only what this step changed is changed back
    else
      applySceneStateToWorldFile(worldFile, sceneOf(parseWorld(to, worldFile)), sceneOf(parseWorld(from, worldFile)));
    history.gone(way);
    await this.bringInLine(before, loadWorld(worldFile));
    this.onSceneChanged?.();
    this.pushSnapshot();
  }

  private async handleMessage(m: EditorToHostMessage): Promise<void> {
    try {
      switch (m.type) {
        case "ready":
          this.ready = true;
          this.pushSnapshot();
          return;
        case "previewMove":
          await this.showMove(m.places);
          return;
        case "addObject":
          await this.commit(`place ${m.ref ?? m.kind}`, ({ scene }) => {
            const base = m.kind === "asset" && m.ref ? (m.ref.split("/").pop() ?? "asset") : m.kind;
            const name = nextUniqueName(base, { ...scene.objects, ...scene.layout });
            scene.objects[name] = createPaletteObject(m.kind, m.x, m.y, m.ref);
            return [{ kind: "object", name }];
          });
          return;
        case "move":
          await this.commit(`move ${namesOf(m.places)}`, (tree) => tree.move(m.places, m.alone));
          return;
        case "resize":
          await this.editObject(`resize ${m.place.name}`, m.place.name, (_o, tree) =>
            pullObject(tree, m.place, m.size),
          );
          return;
        case "update":
          await this.commit(`edit ${m.ref.name}`, (tree) => {
            const { kind, name } = m.ref;
            if (!tree.entry(m.ref)) return;
            tree.change([m.ref], m.alone, () => {
              if (kind === "object") tree.scene.objects[name] = m.entry as WorldObject;
              else if (kind === "layout") tree.scene.layout[name] = m.entry as LayoutEntry;
              else if (kind === "robot") tree.scene.robots[name] = m.entry as WorldRobot;
            });
            return [m.ref];
          });
          return;
        case "setParent":
          await this.setParent(m.things, m.parent);
          return;
        case "setLocked":
          await this.setLocked(m.things, m.locked);
          return;
        case "previewJoint":
          await this.preview("set_object_joint", { name: m.joint, position: m.position });
          return;
        case "commitJoint":
          await this.editObject(`move ${m.joint}`, m.name, (_o, { scene }) => {
            const joint = objectAt(scene.objects, m.joint)?.joint;
            if (joint) {
              const [low, high] = jointEnds(joint);
              joint.start = Math.min(Math.max(low, roundNum(m.position)), high); // rounded, but not past its range
            }
          });
          return;
        case "duplicate":
          await this.commit(`duplicate ${namesOf(m.things)}`, (tree) => tree.duplicate(m.things));
          return;
        case "delete":
          await this.remove(m.things);
          return;
        case "backAgainst":
          await this.handleBackAgainst(m.ref, m.alone);
          return;
        case "arrange":
          await this.commit(m.op.startsWith("align") ? "align things" : "space things evenly", (tree) =>
            tree.arrange(m.things, m.op, m.alone),
          );
          return;
        case "arrayObject":
          await this.commit(`repeat ${m.name} in a row`, (tree) => {
            if (!tree.scene.objects[m.name]) return;
            arrayObject(tree, m.name, m.count, m.step);
            return [{ kind: "layout", name: m.name }];
          });
          return;
        case "undo":
        case "redo":
          await this.handleUndoRedo(m.type);
          return;
        case "options":
          this.options = m.options;
          await this.store?.update(OPTIONS, m.options);
          return;
        case "togglePause":
          await vscode.commands.executeCommand(this.ctl.state.status?.paused ? "fwSim.resume" : "fwSim.pause");
          return;
        case "openCommand":
          if (!EDITOR_COMMANDS.includes(m.command)) throw new Error(`the editor has no command ${String(m.command)}`);
          await vscode.commands.executeCommand(m.command);
          this.pushSnapshot();
          return;
        default: {
          const _exhaustive: never = m;
          return _exhaustive;
        }
      }
    } catch (e) {
      const msg = errorMessage(e);
      this.out.appendLine(`world editor: ${msg}`);
      void ui.error(`fw sim World Editor: ${msg}`);
      this.pushSnapshot(); // resync UI with disk state
    }
  }

  /** Puts an object of this name in the world. */
  place(name: string, object: WorldObject): Promise<void> {
    return this.commit(`place ${name}`, ({ scene }) => {
      scene.objects[name] = object;
      return [{ kind: "object", name }];
    });
  }

  /** Takes things out of the world; what stands in their frames stays where it is. */
  remove(things: ThingRef[]): Promise<void> {
    return this.commit(`delete ${namesOf(things)}`, (tree) => tree.remove(things));
  }

  /** Gives things a parent, or none: they stay where they are. */
  setParent(things: ThingRef[], parent: string | undefined): Promise<void> {
    const what = parent ? `put ${namesOf(things)} in the frame of ${parent}` : `detach ${namesOf(things)}`;
    return this.commit(what, (tree) => tree.hang(things, parent));
  }

  /** The editor moves them no more, or again. */
  setLocked(things: ThingRef[], locked: boolean): Promise<void> {
    return this.commit(`${locked ? "" : "un"}lock ${namesOf(things)}`, (tree) => tree.lock(things, locked), true);
  }

  dispose(): void {
    this.ctl.off("change", this.onCtlChange);
    this.panel?.dispose();
  }
}

const namesOf = (things: ThingRef[]): string =>
  things.length > 3 ? `${things.length} things` : things.map((t) => t.name).join(", ");
