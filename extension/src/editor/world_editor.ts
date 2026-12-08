// Interactive World Editor WebviewPanel controller:
// bridges the 2D/3D canvas webview, Undo/Redo history, lossless world.yaml writes,
// auto-pause on edit, and live in-place simulator pose previews.

import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { Robots } from "../robots";
import { errorMessage } from "../shared/format";
import { Vec3, WorldObject, WorldRobot } from "../shared/types";
import { notifyAutoPaused } from "../ui/dialogs";
import { ensurePausedForEdit } from "../world/auto_pause";
import { WorldController } from "../world_controller";
import { loadWorld } from "../world_file";
import {
  applySceneStateToWorldFile,
  buildEditorSnapshot,
  createPaletteObject,
  EditorHistory,
  EditorSceneState,
  nextUniqueName,
  PrimitivePaletteKind,
  roundNum,
} from "./editor_model";
import { worldEditorPage } from "./editor_page";

type EditorMessage =
  | { type: "ready" }
  | { type: "addObject"; kind: PrimitivePaletteKind | "asset"; ref?: string; x: number; y: number }
  | { type: "updateObject"; name: string; object: WorldObject }
  | { type: "commitPose"; name: string; position: Vec3; yaw: number }
  | { type: "previewPose"; name: string; position: Vec3; yaw: number }
  | { type: "updateRobot"; name: string; robot: WorldRobot }
  | { type: "duplicateObject"; name: string }
  | { type: "deleteSelection"; kind: "object" | "robot"; name: string }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "togglePause" }
  | { type: "openCommand"; command: string };

export class WorldEditor {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private readonly history = new EditorHistory(50);
  private pendingFocus: string | undefined;
  private onSceneChanged: (() => void) | undefined;
  /** The controller state the last snapshot showed; ticks (k, t_ns, rtf) do not change it. */
  private shownKey: string | undefined;

  constructor(
    private readonly ctl: WorldController,
    private readonly robots: Robots,
    private readonly out: vscode.OutputChannel,
  ) {
    // The controller emits "change" on every sim tick, even while paused: push a snapshot only
    // when something the editor shows changed, or each tick would reset drags and inspector inputs.
    ctl.on("change", () => {
      if (this.controllerKey() !== this.shownKey) this.pushSnapshot();
    });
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
    panel.webview.html = worldEditorPage(
      crypto.randomBytes(16).toString("base64"),
      panel.webview.cspSource,
      "fw sim World Editor",
    );
    panel.webview.onDidReceiveMessage((m: EditorMessage) => void this.handleMessage(m));
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = false;
    });
  }

  focusObject(name: string): void {
    this.open(name);
  }

  /** Called when world.yaml or Asset Libraries change externally. */
  reload(): void {
    this.pushSnapshot();
  }

  private pushSnapshot(select?: { kind: "object" | "robot"; name: string }): void {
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
      void this.panel.webview.postMessage({ type: "snapshot", snapshot, ...(select ? { select } : {}) });
      if (this.pendingFocus) {
        void this.panel.webview.postMessage({ type: "focusObject", name: this.pendingFocus });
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
    const before: EditorSceneState = {
      objects: JSON.parse(JSON.stringify(beforeWorld.objects)) as Record<string, WorldObject>,
      robots: JSON.parse(JSON.stringify(beforeWorld.robots)) as Record<string, WorldRobot>,
    };
    const next: EditorSceneState = {
      objects: JSON.parse(JSON.stringify(beforeWorld.objects)) as Record<string, WorldObject>,
      robots: JSON.parse(JSON.stringify(beforeWorld.robots)) as Record<string, WorldRobot>,
    };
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

  private async handleMessage(m: EditorMessage): Promise<void> {
    try {
      if (m.type === "ready") {
        this.ready = true;
        this.pushSnapshot();
        return;
      }
      if (m.type === "previewPose") {
        if (this.ctl.running && this.ctl.state.status?.paused && this.ctl.capabilities.hot_edit_pose) {
          void this.ctl
            .request("update_object_pose", { name: m.name, position: m.position, yaw: m.yaw }, 2000)
            .catch(() => undefined);
        }
        return;
      }
      if (m.type === "addObject") {
        await this.commitMutation(`place ${m.ref ?? m.kind}`, (scene) => {
          const base = m.kind === "asset" && m.ref ? (m.ref.split("/").pop() ?? "asset") : m.kind;
          const name = nextUniqueName(base, scene.objects);
          scene.objects[name] = createPaletteObject(m.kind, m.x, m.y, m.ref);
          return { select: { kind: "object", name } };
        });
        return;
      }
      if (m.type === "commitPose") {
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
      }
      if (m.type === "updateObject") {
        await this.commitMutation(`edit ${m.name}`, (scene) => {
          scene.objects[m.name] = m.object;
          return { select: { kind: "object", name: m.name } };
        });
        return;
      }
      if (m.type === "updateRobot") {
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
      }
      if (m.type === "duplicateObject") {
        await this.commitMutation(`duplicate ${m.name}`, (scene) => {
          const src = scene.objects[m.name];
          if (!src) return {};
          const copy = JSON.parse(JSON.stringify(src)) as WorldObject;
          copy.position = [roundNum(copy.position[0] + 0.5), roundNum(copy.position[1] + 0.5), copy.position[2]];
          const newName = nextUniqueName(m.name, scene.objects);
          scene.objects[newName] = copy;
          return { select: { kind: "object", name: newName } };
        });
        return;
      }
      if (m.type === "deleteSelection") {
        await this.commitMutation(`delete ${m.name}`, (scene) => {
          if (m.kind === "object") delete scene.objects[m.name];
          else delete scene.robots[m.name];
          return {};
        });
        return;
      }
      if (m.type === "undo" || m.type === "redo") {
        const worldFile = this.ctl.worldFile();
        const curWorld = loadWorld(worldFile);
        const cur: EditorSceneState = { objects: curWorld.objects, robots: curWorld.robots };
        const restored = m.type === "undo" ? this.history.undo(cur) : this.history.redo(cur);
        if (!restored) return;
        await this.commitMutation(
          m.type,
          (scene) => {
            scene.objects = restored.objects;
            scene.robots = restored.robots;
            return {};
          },
          false,
        );
        return;
      }
      if (m.type === "togglePause") {
        const cmd = this.ctl.state.status?.paused ? "fwSim.resume" : "fwSim.pause";
        await vscode.commands.executeCommand(cmd);
        return;
      }
      if (m.type === "openCommand") {
        await vscode.commands.executeCommand(m.command);
        this.pushSnapshot();
      }
    } catch (e) {
      const msg = errorMessage(e);
      this.out.appendLine(`world editor: ${msg}`);
      void vscode.window.showErrorMessage(`fw sim World Editor: ${msg}`);
      this.pushSnapshot(); // resync UI with disk state
    }
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
