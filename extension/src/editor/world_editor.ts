// Interactive World Editor WebviewPanel controller:
// bridges the 2D/3D canvas webview, Undo/Redo history, lossless world.yaml writes,
// auto-pause on edit, and live in-place simulator pose previews.

import * as fs from "node:fs";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { type Robots } from "../robots";
import { jointEnds, objectAt } from "../shared/assembly";
import { errorMessage, roundNum } from "../shared/format";
import { type Vec3, type World, type WorldObject } from "../shared/types";
import { createNonce } from "../shared/webview_html";
import {
  EDITOR_COMMANDS,
  type EditorToHostMessage,
  type HostToEditorMessage,
  type SelectionRef,
} from "../shared/webview_protocol";
import { notifyAutoPaused, ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "../world/auto_pause";
import { loadWorld, parseWorld, writeWorldFile } from "../world/io";
import {
  arrangeObjects,
  arrayObject,
  createPaletteObject,
  type EditorSceneState,
  estimateObjectBBox,
  expandWorldPieces,
  nextUniqueName,
  snapToWall,
  wallSegments,
} from "./editor_geometry";
import { EditorHistory } from "./editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot } from "./editor_model";
import { worldEditorPage } from "./editor_page";

/** What an edit leaves behind: what is selected then, and the pose when nothing else changed. */
interface EditResult {
  select?: SelectionRef;
  poseOnly?: { name: string; position: Vec3; yaw: number };
}

export class WorldEditor {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  /** By world.yaml: a window with several folders can open another one. */
  private readonly histories = new Map<string, EditorHistory>();
  private pendingFocus: string | undefined;
  private onSceneChanged: (() => void) | undefined;
  /** The controller state the last snapshot showed; ticks (k, t_ns, rtf) do not change it. */
  private shownKey: string | undefined;
  private readonly onCtlChange: () => void;

  constructor(
    private readonly ctl: WorldController,
    private readonly robots: Robots,
    private readonly out: vscode.OutputChannel,
  ) {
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

  open(focusObjectName?: string): void {
    this.ctl.worldFile(); // throws WorldProblem if no world is open
    this.pendingFocus = focusObjectName;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      if (focusObjectName && this.ready) {
        void this.panel.webview.postMessage({ type: "focusObject", name: focusObjectName });
        this.pendingFocus = undefined;
      }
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

  private pushSnapshot(select?: SelectionRef): void {
    if (!this.panel || !this.ready) return;
    const worldFile = this.ctl.state.worldFile;
    if (!worldFile) return;
    this.shownKey = this.controllerKey();
    try {
      const world = loadWorld(worldFile);
      const caps = this.ctl.capabilities;
      const history = this.history(worldFile);
      const snapshot = buildEditorSnapshot(
        world,
        readConfig().assetsRoot,
        {
          running: this.ctl.running,
          paused: !!this.ctl.state.status?.paused,
          backend: this.ctl.state.backend,
          hotEditPose: caps.hot_edit_pose,
          hotEditTopology: caps.hot_edit_topology,
        },
        { canUndo: !!history.last("undo"), canRedo: !!history.last("redo") },
      );
      this.panel.title = `World Editor: ${world.name}`;
      this.post({ type: "snapshot", snapshot, ...(select ? { select } : {}) });
      if (this.pendingFocus) {
        this.post({ type: "focusObject", name: this.pendingFocus });
        this.pendingFocus = undefined;
      }
    } catch (e) {
      this.out.appendLine(`world editor: ${errorMessage(e)}`);
    }
  }

  /** One edit of the scene: the world paused, world.yaml written, and the world brought in line with it. */
  private async commitMutation(actionLabel: string, mutate: (scene: EditorSceneState) => EditResult): Promise<void> {
    const worldFile = this.ctl.worldFile();
    await ensurePausedForEdit(this.ctl, actionLabel, notifyAutoPaused);
    // from the file as it is now to the file as it will be without a pause between: another edit may be under way
    const before = fs.readFileSync(worldFile, "utf8");
    const { objects, robots, layout = {} } = parseWorld(before, worldFile);
    const next = structuredClone({ objects, robots, layout });
    const res = mutate(next);
    const world = applySceneStateToWorldFile(worldFile, next);
    const after = fs.readFileSync(worldFile, "utf8");
    if (after === before) return this.pushSnapshot(res.select); // Apply with nothing changed: no step for Undo
    this.history(worldFile).record({ before, after });
    await this.bringInLine(world, res);
  }

  /** The world, if it runs, and all that shows it follow what was written to world.yaml. */
  private async bringInLine(written: World, res: EditResult = {}): Promise<void> {
    if (this.ctl.running) {
      if (res.poseOnly && this.ctl.capabilities.hot_edit_pose) {
        await this.ctl
          .request("update_object_pose", {
            name: res.poseOnly.name,
            position: res.poseOnly.position,
            yaw: res.poseOnly.yaw,
          })
          .catch(async () => {
            await this.robots.apply();
          });
      } else {
        for (const line of await this.robots.apply()) this.out.appendLine(`world editor: ${line}`);
      }
      this.ctl.noteApplied(written);
    }
    this.onSceneChanged?.();
    this.pushSnapshot(res.select);
  }

  /** One edit of one object; nothing if it is gone by now (a second click, before the page heard of the first). */
  private editObject(
    actionLabel: string,
    name: string,
    edit: (o: WorldObject, scene: EditorSceneState) => Omit<EditResult, "select"> & { select?: string },
  ): Promise<void> {
    return this.commitMutation(actionLabel, (scene) => {
      const o = scene.objects[name];
      if (!o) return {};
      const { select = name, ...res } = edit(o, scene);
      return { ...res, ...(scene.objects[select] ? { select: { kind: "object", name: select } } : {}) };
    });
  }

  private async handleSnapToWall(name: string): Promise<void> {
    const world = loadWorld(this.ctl.worldFile());
    const o = world.objects[name];
    if (!o) return;
    const { expanded, pieces, bboxes } = expandWorldPieces(world, readConfig().assetsRoot);
    const pose = snapToWall(
      o.position,
      estimateObjectBBox(o, bboxes),
      wallSegments((expanded ?? world).objects, pieces, name),
    );
    if (!pose) {
      void ui.info(
        "fw sim: no wall to snap to (a wall is a box thinner than 0.35 m and taller than 1 m, or a room's walls)",
      );
      return;
    }
    await this.editObject(`snap ${name} to the wall`, name, (obj) => {
      obj.position = pose.position;
      obj.yaw = pose.yaw;
      return {};
    });
  }

  private async handleUndoRedo(way: "undo" | "redo"): Promise<void> {
    const worldFile = this.ctl.worldFile();
    const history = this.history(worldFile);
    if (!history.last(way)) return;
    await ensurePausedForEdit(this.ctl, way, notifyAutoPaused);
    const step = history.last(way);
    if (!step) return; // another one took it meanwhile
    const [from, to] = way === "undo" ? [step.after, step.before] : [step.before, step.after];
    if (fs.readFileSync(worldFile, "utf8") === from) writeWorldFile(worldFile, to);
    // edited since by hand or from the sidebar: that stays, and only what this step changed is changed back
    else applySceneStateToWorldFile(worldFile, parseWorld(to, worldFile), parseWorld(from, worldFile));
    history.gone(way);
    await this.bringInLine(loadWorld(worldFile));
  }

  private async handleMessage(m: EditorToHostMessage): Promise<void> {
    try {
      switch (m.type) {
        case "ready":
          this.ready = true;
          this.pushSnapshot();
          return;
        case "previewPose":
          if (this.ctl.running && this.ctl.state.status?.paused && this.ctl.capabilities.hot_edit_pose) {
            void this.ctl
              .request("update_object_pose", { name: m.name, position: m.position, yaw: m.yaw }, 2000)
              .catch(() => undefined);
          }
          return;
        case "addObject":
          await this.commitMutation(`place ${m.ref ?? m.kind}`, (scene) => {
            const base = m.kind === "asset" && m.ref ? (m.ref.split("/").pop() ?? "asset") : m.kind;
            const name = nextUniqueName(base, { ...scene.objects, ...scene.layout });
            scene.objects[name] = createPaletteObject(m.kind, m.x, m.y, m.ref);
            return { select: { kind: "object", name } };
          });
          return;
        case "commitPose":
          await this.editObject(`move ${m.name}`, m.name, (obj) => {
            obj.position = [roundNum(m.position[0]), roundNum(m.position[1]), roundNum(m.position[2])];
            if (m.yaw !== 0 || obj.yaw !== undefined) obj.yaw = roundNum(m.yaw);
            return { poseOnly: { name: m.name, position: obj.position, yaw: obj.yaw ?? 0 } };
          });
          return;
        case "previewJoint":
          if (this.ctl.running && this.ctl.state.status?.paused) {
            void this.ctl
              .request("set_object_joint", { name: m.joint, position: m.position }, 2000)
              .catch(() => undefined);
          }
          return;
        case "commitJoint":
          await this.editObject(`move ${m.joint}`, m.name, (_obj, scene) => {
            const joint = objectAt(scene.objects, m.joint)?.joint;
            if (joint) {
              const [low, high] = jointEnds(joint);
              joint.start = Math.min(Math.max(low, roundNum(m.position)), high); // rounded, but not past its range
            }
            return {};
          });
          return;
        case "updateObject":
          await this.editObject(`edit ${m.name}`, m.name, (_obj, scene) => {
            scene.objects[m.name] = m.object;
            return {};
          });
          return;
        case "updateRobot":
          await this.commitMutation(`move robot ${m.name}`, (scene) => {
            if (scene.robots[m.name]) {
              scene.robots[m.name] = {
                robot: m.robot.robot,
                position: [roundNum(m.robot.position[0]), roundNum(m.robot.position[1]), roundNum(m.robot.position[2])],
                yaw: roundNum(m.robot.yaw),
              };
            }
            return { select: { kind: "robot", name: m.name } };
          });
          return;
        case "duplicateObject":
          await this.editObject(`duplicate ${m.name}`, m.name, (obj, scene) => {
            const copy = structuredClone(obj);
            copy.position = [roundNum(copy.position[0] + 0.5), roundNum(copy.position[1] + 0.5), copy.position[2]];
            const newName = nextUniqueName(m.name, { ...scene.objects, ...scene.layout });
            scene.objects[newName] = copy;
            return { select: newName };
          });
          return;
        case "snapToWall":
          await this.handleSnapToWall(m.name);
          return;
        case "arrange":
          await this.commitMutation(m.op.startsWith("align") ? "align objects" : "space objects evenly", (scene) => {
            arrangeObjects(scene.objects, m.names, m.op);
            return { select: { kind: "object", name: m.names[0] } };
          });
          return;
        case "arrayObject":
          await this.editObject(`repeat ${m.name} in a row`, m.name, (_obj, scene) => {
            arrayObject(scene, m.name, m.count, m.step);
            return {};
          });
          return;
        case "deleteSelection":
          await this.commitMutation(`delete ${m.name}`, (scene) => {
            if (m.kind === "object") delete scene.objects[m.name];
            else delete scene.robots[m.name];
            return {};
          });
          return;
        case "undo":
        case "redo":
          await this.handleUndoRedo(m.type);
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

  dispose(): void {
    this.ctl.off("change", this.onCtlChange);
    this.panel?.dispose();
  }
}
