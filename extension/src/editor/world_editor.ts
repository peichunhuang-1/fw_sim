// Interactive World Editor WebviewPanel controller:
// bridges the 2D/3D canvas webview, Undo/Redo history, lossless world.yaml writes,
// auto-pause on edit, and live in-place simulator pose previews.

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { assetInfos } from "../assets/store";
import { readConfig } from "../config";
import { bytes } from "../http_stream";
import { type Robots } from "../robots";
import { type AssemblyPart, objectAt } from "../shared/assembly";
import { errorMessage } from "../shared/format";
import { type Vec3, type World, type WorldObject } from "../shared/types";
import { type Holder, holderName } from "../shared/views";
import { createNonce } from "../shared/webview_html";
import {
  EDITOR_COMMANDS,
  type EditorOptions,
  type EditorToHostMessage,
  type FileKind,
  type HostToEditorMessage,
  isSolid,
  type Placement,
  type ThingRef,
  type Written,
} from "../shared/webview_protocol";
import { notifyAutoPaused, ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "../world/auto_pause";
import { loadWorld, parseWorld, writeWorldFile } from "../world/io";
import { worldKey } from "../world/wire";
import { movedObjects } from "../world/world_sync";
import { arrayObject, backAgainst, paletteEntry } from "./editor_geometry";
import { EditorHistory } from "./editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot, checkWritten, sceneOf } from "./editor_model";
import { worldEditorPage } from "./editor_page";
import { type PageFiles, pageFiles, versionsOf } from "./page_files";
import { SceneTree } from "./scene_tree";

/** Where the editor's options are kept: VS Code's workspace state. */
type Store = Pick<vscode.Memento, "get" | "update">;
const OPTIONS = "fwSim.worldEditor.options";
const DEFAULT_OPTIONS: EditorOptions = { viewOnly: false, childrenFollow: true };

export class WorldEditor {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  /** By world.yaml: a window with several folders can open another one. */
  private readonly histories = new Map<string, EditorHistory>();
  private pendingFocus: { ref: ThingRef; part?: string } | undefined;
  /** What a paused world is yet to be shown of a drag: the last place of each thing, not every one on its way. */
  private readonly toShow = new Map<string, Placement>();
  private showing = false;
  /** What it was shown of drags, by object, since it was last brought in line with world.yaml. */
  private readonly shown = new Set<string>();
  /** The objects of the world, by what this editor last brought it in line with: where it was not built since, its status
   * says what it has. */
  private built: { key: string; objects: Record<string, WorldObject> } | undefined;
  private options: EditorOptions;
  /** What the page can ask for since it was last sent the world. */
  private files: PageFiles | undefined;
  /** The last of these that it wanted is on its way: one after another, so that all else comes through between them. */
  private sending = Promise.resolve();
  /** Serializes mutating edits (commit / undo / redo) so rapid webview actions never clobber world.yaml. */
  private editQueue = Promise.resolve();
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

  /** Shows it, with a thing selected, or a part of an object by its path ("door/leaf"). */
  open(focus?: ThingRef, part?: string): void {
    this.ctl.worldFile(); // throws WorldProblem if no world is open
    this.pendingFocus = focus && { ref: focus, part };
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      if (this.ready) this.focusPending();
      return;
    }
    this.ready = false;
    const panel = vscode.window.createWebviewPanel("fwSim.worldEditor", "World Editor", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [], // what files it shows, it asks for
    });
    this.panel = panel;
    panel.webview.html = worldEditorPage(createNonce(), panel.webview.cspSource, "fw sim World Editor");
    panel.webview.onDidReceiveMessage((m: EditorToHostMessage) => this.handleMessage(m)); // done with it: for tests
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
      this.files = undefined;
    });
  }

  private focusPending(): void {
    if (this.pendingFocus) void this.post({ type: "focus", ...this.pendingFocus });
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

  /** Done once the page has it. */
  private async post(msg: HostToEditorMessage): Promise<void> {
    await this.panel?.webview.postMessage(msg);
  }

  private pushSnapshot(select?: ThingRef[]): void {
    const { panel } = this;
    if (!panel || !this.ready) return;
    const worldFile = this.ctl.state.worldFile;
    if (!worldFile) return;
    this.shownKey = this.controllerKey();
    try {
      const world = loadWorld(worldFile);
      const { assetsRoot } = readConfig();
      const caps = this.ctl.capabilities;
      const history = this.history(worldFile);
      this.files = pageFiles(world, assetsRoot);
      const now = {
        files: versionsOf(this.files),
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
      };
      const snapshot = buildEditorSnapshot(world, assetsRoot, now);
      panel.title = `World Editor: ${world.name}`;
      void this.post({ type: "snapshot", snapshot, ...(select ? { select } : {}) });
      this.focusPending();
    } catch (e) {
      this.out.appendLine(`world editor: ${errorMessage(e)}`);
    }
  }

  private async sendFile(kind: FileKind, ref: string): Promise<void> {
    const { file, version } = this.files?.[kind].get(ref) ?? {};
    if (!file || version === undefined) return; // gone meanwhile
    try {
      const content = bytes(await fs.promises.readFile(file));
      await this.post({ type: "file", kind, ref, version, suffix: path.extname(file).toLowerCase(), bytes: content });
    } catch (e) {
      this.unread(kind, ref, errorMessage(e));
    }
  }

  private unread(kind: FileKind, ref: string, why: string): void {
    this.out.appendLine(`world editor: ${ref} is shown as a box, for its ${kind} cannot be read: ${why}`);
  }

  /** Pauses the world, if it runs, for an edit that it has to be told of: views change as it runs, and locks are none of
   * its business. Whether it did. */
  private async pauseFor(what: string, before: World, after: World): Promise<boolean> {
    return worldKey(before) !== worldKey(after) && ensurePausedForEdit(this.ctl, what, notifyAutoPaused);
  }

  private enqueueEdit<T>(work: () => Promise<T>): Promise<T> {
    const next = this.editQueue.then(work);
    this.editQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** One edit of the scene: the world paused, world.yaml written, and the world brought in line with it. The things
   * `mutate` returns are selected then. */
  private commit(actionLabel: string, mutate: (tree: SceneTree) => ThingRef[] | void): Promise<void> {
    return this.enqueueEdit(async () => {
      const worldFile = this.ctl.worldFile();
      this.toShow.clear();
      const edit = () => {
        const text = fs.readFileSync(worldFile, "utf8");
        const before = parseWorld(text, worldFile);
        const tree = new SceneTree(sceneOf(before), assetInfos(before.folder, readConfig().assetsRoot));
        return { text, before, tree, select: mutate(tree)?.filter((ref) => tree.entry(ref)) };
      };
      let made = edit();
      // from the file as it is then to the file as it will be, without a pause between: another edit may be under way
      if (await this.pauseFor(actionLabel, made.before, { ...made.before, ...made.tree.scene })) made = edit();
      const { text, before, tree, select } = made;
      const written = applySceneStateToWorldFile(worldFile, tree.scene);
      const after = fs.readFileSync(worldFile, "utf8");
      if (after === text) {
        if (this.shown.size) await this.bringInLine(before, written);
        return this.pushSnapshot(select); // Apply with nothing changed: no step for Undo
      }
      this.history(worldFile).record({ before: text, after });
      await this.bringInLine(before, written);
      this.onSceneChanged?.();
      this.pushSnapshot(select);
    });
  }

  /** The world, if it runs, follows what was written to world.yaml. */
  private async bringInLine(before: World, written: World): Promise<void> {
    const shown = [...this.shown];
    this.shown.clear();
    if (!this.ctl.running) return;
    const [was, is] = [before, written].map((world) => this.ctl.expand(world, readConfig().assetsRoot));
    if (!isDeepStrictEqual(was.views, is.views)) await this.ctl.request("set_views", { views: is.views });
    if (worldKey(before) === worldKey(written) && !shown.length) return;
    const inStep = this.ctl.capabilities.hot_edit_pose && this.ctl.state.applied === worldKey(before);
    // objects that are only somewhere else are moved there, those a drag only showed elsewhere too: nothing is built again
    const moved = inStep && movedObjects(was, is, shown);
    const move = async (): Promise<boolean> => {
      if (!this.isPausedWorld()) return false; // resumed before this had its turn
      for (const { name, ...pose } of moved || []) await this.ctl.request("update_object_pose", { name, ...pose });
      return true;
    };
    if (!moved || !(await this.ctl.inTurn(move).catch(() => false))) {
      for (const line of await this.robots.apply()) this.out.appendLine(`world editor: ${line}`);
    }
    this.ctl.noteApplied(written);
    this.built = { key: worldKey(written), objects: is.objects };
  }

  private isPausedWorld(): boolean {
    return this.ctl.running && !!this.ctl.state.status?.paused;
  }

  /** Shows what the mouse holds, if the world is paused when it comes to that, and has it. */
  private async preview(command: string, fields: Record<string, unknown>): Promise<void> {
    const show = async () => void (this.isPausedWorld() && (await this.ctl.request(command, fields, 2000)));
    await this.ctl.inTurn(show).catch(() => undefined);
  }

  /** The objects that the world has, as it was told of them; undefined: it is not known. What the page asks it to be
   * shown, it may ask from before an edit that it was not yet told of: of what is no more, or is elsewhere now. */
  private inWorld(): Record<string, WorldObject> | undefined {
    const { built } = this;
    return built && built.key === this.ctl.state.applied ? built.objects : this.ctl.state.status?.objects;
  }

  /** Shows a drag in a paused world, as fast as it takes that. */
  private async showMove(places: Placement[]): Promise<void> {
    if (!this.isPausedWorld() || !this.ctl.capabilities.hot_edit_pose) return;
    const has = this.inWorld();
    // only an object that it has, and holds in no other's frame (control-protocol-v2.md)
    const canShow = ({ name }: Placement) => !has || (has[name] !== undefined && has[name].parent === undefined);
    for (const place of places.filter(canShow)) this.toShow.set(place.name, place);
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

  private handleUndoRedo(way: "undo" | "redo"): Promise<void> {
    return this.enqueueEdit(async () => {
      const worldFile = this.ctl.worldFile();
      const history = this.history(worldFile);
      const ends = () => {
        const step = history.last(way);
        return step && (way === "undo" ? [step.after, step.before] : [step.before, step.after]);
      };
      const worlds = (texts: string[]) => texts.map((text) => parseWorld(text, worldFile));
      const first = ends();
      if (!first) return;
      const [was, is] = worlds(first);
      await this.pauseFor(way, was, is);
      const step = ends();
      if (!step) return; // another one took it meanwhile
      const [from, to] = step;
      const before = loadWorld(worldFile);
      if (fs.readFileSync(worldFile, "utf8") === from) writeWorldFile(worldFile, to);
      // edited since by hand or from the sidebar: that stays, and only what this step changed is changed back
      else {
        const [changed, back] = worlds(step).map(sceneOf);
        applySceneStateToWorldFile(worldFile, back, changed);
      }
      history.gone(way);
      await this.bringInLine(before, loadWorld(worldFile));
      this.onSceneChanged?.();
      this.pushSnapshot();
    });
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
        case "add":
          await this.commit(`place ${m.ref ?? m.piece}`, (tree) => {
            const { kind, entry } = paletteEntry(m.piece, m.x, m.y, m.ref);
            const ref = { kind, name: tree.nameFor(kind, m.ref?.split("/").pop() ?? m.piece) };
            tree.set(ref, entry);
            return [ref];
          });
          return;
        case "move":
          await this.commit(`move ${namesOf(m.places)}`, (tree) => tree.make(m));
          return;
        case "update": {
          const entry = checkWritten(m.ref, m.entry, this.ctl.worldFile()); // before anything is paused for it
          await this.commit(`edit ${m.ref.name}`, (tree) => {
            tree.make({ ...m, entry });
            return [m.ref];
          });
          return;
        }
        case "setParent":
          await this.setParent(m.things, m.to);
          return;
        case "setLocked":
          await this.setLocked(m.things, m.locked);
          return;
        case "previewJoint": {
          const has = this.inWorld(); // only a joint that it has
          if (!has || objectAt(has, m.joint)?.joint)
            await this.preview("set_object_joint", { name: m.joint, position: m.position });
          return;
        }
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
          await vscode.commands.executeCommand(m.command, m.things);
          this.pushSnapshot();
          return;
        case "wantFile":
          this.sending = this.sending.then(() => this.sendFile(m.kind, m.ref));
          return;
        case "unread":
          this.unread(m.kind, m.ref, m.why);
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

  /** Puts a new thing in the world. */
  place(ref: ThingRef, entry: Written): Promise<void> {
    return this.commit(`place ${ref.name}`, (tree) => {
      tree.set(ref, entry);
      return [ref];
    });
  }

  /** Takes things out of the world; what stands in their frames stays where it is. */
  remove(things: ThingRef[]): Promise<void> {
    return this.commit(`delete ${namesOf(things)}`, (tree) => tree.remove(things));
  }

  /** A view stays where the mouse moved it in its panel: these points of it are the running world's. */
  saveView(name: string, eye: Vec3, target: Vec3): Promise<void> {
    return this.commit(`save ${name}`, (tree) => tree.putView(name, eye, target));
  }

  /** Things go with another one from now on, or with none: they stay where they are. */
  setParent(things: ThingRef[], to?: Holder): Promise<void> {
    const what = to ? `put ${namesOf(things)} in the frame of ${holderName(to)}` : `detach ${namesOf(things)}`;
    return this.commit(what, (tree) => tree.hang(things, to));
  }

  /** The editor moves them no more, or again. */
  setLocked(things: ThingRef[], locked: boolean): Promise<void> {
    return this.commit(`${locked ? "" : "un"}lock ${namesOf(things)}`, (tree) => tree.lock(things, locked));
  }

  dispose(): void {
    this.ctl.off("change", this.onCtlChange);
    this.panel?.dispose();
  }
}

const namesOf = (things: ThingRef[]): string =>
  things.length > 3 ? `${things.length} things` : things.map((t) => t.name).join(", ");
