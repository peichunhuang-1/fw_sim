// Interactive World Editor WebviewPanel controller:
// bridges the 2D/3D canvas webview, Undo/Redo history, lossless world.yaml writes,
// auto-pause on edit, and live in-place simulator pose previews.

import * as vscode from "vscode";
import { readConfig } from "../config";
import { Robots } from "../robots";
import { errorMessage, roundNum } from "../shared/format";
import { LayoutEntry, Vec3 } from "../shared/types";
import { createNonce } from "../shared/webview_html";
import type { EditorToHostMessage, HostToEditorMessage, SelectionRef } from "../shared/webview_protocol";
import { notifyAutoPaused, ui } from "../ui/dialogs";
import { WorldController } from "../world_controller";
import { ensurePausedForEdit } from "../world/auto_pause";
import { loadWorld } from "../world/io";
import {
  arrangeObjects,
  arrayObject,
  createPaletteObject,
  estimateObjectBBox,
  expandWorldPieces,
  nextUniqueName,
  snapToWall,
  wallSegments,
} from "./editor_geometry";
import { EditorHistory, EditorSceneState } from "./editor_history";
import { applySceneStateToWorldFile, buildEditorSnapshot } from "./editor_model";
import { worldEditorPage } from "./editor_page";

export class WorldEditor {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private readonly history = new EditorHistory(50);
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
        { canUndo: this.history.canUndo, canRedo: this.history.canRedo },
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

  private async commitMutation(
    actionLabel: string,
    mutate: (scene: EditorSceneState) => {
      select?: { kind: "object" | "robot"; name: string };
      poseOnly?: { name: string; position: Vec3; yaw: number };
    },
    recordHistory = true,
  ): Promise<void> {
    const worldFile = this.ctl.worldFile();
    const beforeWorld = loadWorld(worldFile);
    const copy = (): EditorSceneState =>
      structuredClone({ objects: beforeWorld.objects, robots: beforeWorld.robots, layout: beforeWorld.layout ?? {} });
    const before = copy();
    const next = copy();
    const res = mutate(next);
    await ensurePausedForEdit(this.ctl, actionLabel, notifyAutoPaused);
    if (recordHistory) this.history.record(before);

    const updatedWorld = applySceneStateToWorldFile(worldFile, next);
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
      this.ctl.noteApplied(updatedWorld);
    }
    this.onSceneChanged?.();
    this.pushSnapshot(res.select);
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
    await this.commitMutation(`snap ${name} to the wall`, (scene) => {
      const obj = scene.objects[name];
      if (!obj) return {};
      obj.position = pose.position;
      obj.yaw = pose.yaw;
      return { select: { kind: "object", name } };
    });
  }

  private async handleUndoRedo(direction: "undo" | "redo"): Promise<void> {
    const curWorld = loadWorld(this.ctl.worldFile());
    const cur: EditorSceneState = {
      objects: curWorld.objects,
      robots: curWorld.robots,
      layout: curWorld.layout ?? {},
    };
    const restored = direction === "undo" ? this.history.undo(cur) : this.history.redo(cur);
    if (!restored) return;
    await this.commitMutation(
      direction,
      (scene) => {
        scene.objects = restored.objects;
        scene.robots = restored.robots;
        scene.layout = restored.layout ?? ({} as Record<string, LayoutEntry>);
        return {};
      },
      false,
    );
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
            const name = nextUniqueName(base, scene.objects);
            scene.objects[name] = createPaletteObject(m.kind, m.x, m.y, m.ref);
            return { select: { kind: "object", name } };
          });
          return;
        case "commitPose":
          await this.commitMutation(`move ${m.name}`, (scene) => {
            const obj = scene.objects[m.name];
            if (!obj) return {};
            obj.position = [roundNum(m.position[0]), roundNum(m.position[1]), roundNum(m.position[2])];
            if (m.yaw !== 0 || obj.yaw !== undefined) obj.yaw = roundNum(m.yaw);
            return {
              select: { kind: "object", name: m.name },
              poseOnly: { name: m.name, position: obj.position, yaw: obj.yaw ?? 0 },
            };
          });
          return;
        case "updateObject":
          await this.commitMutation(`edit ${m.name}`, (scene) => {
            scene.objects[m.name] = m.object;
            return { select: { kind: "object", name: m.name } };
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
          await this.commitMutation(`duplicate ${m.name}`, (scene) => {
            const src = scene.objects[m.name];
            if (!src) return {};
            const copy = structuredClone(src);
            copy.position = [roundNum(copy.position[0] + 0.5), roundNum(copy.position[1] + 0.5), copy.position[2]];
            const newName = nextUniqueName(m.name, scene.objects);
            scene.objects[newName] = copy;
            return { select: { kind: "object", name: newName } };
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
          await this.commitMutation(`repeat ${m.name} in a row`, (scene) => {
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
