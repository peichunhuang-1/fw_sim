// fw sim: the world side of the fw simulator protocol. Runs Isaac Sim headless in docker and
// manages it from VS Code: pull the image, start / stop the world, its settings and its log;
// import robots (a folder with robot.yaml at its root) into the world; see who has connected.

import * as path from "node:path";
import * as vscode from "vscode";
import { registerAssetCommands } from "./commands/asset_commands";
import { registerAuthoringCommands } from "./commands/authoring_commands";
import { registerRobotCommands } from "./commands/robot_commands";
import { registerViewCommands } from "./commands/view_commands";
import { createWorldActions, registerWorldCommands } from "./commands/world_commands";
import { SECTION } from "./config";
import { DEFAULTS } from "./settings";
import { WorldEditor } from "./editor/world_editor";
import { Robots } from "./robots";
import { createCommandRunner, notifyAutoPaused, ui } from "./ui/dialogs";
import { createStatusBar } from "./ui/status_bar";
import { Viewers } from "./viewer";
import { AssetsView } from "./views/assets_view";
import { FrameDrag } from "./views/frame_drag";
import { InstancesView } from "./views/instances_view";
import { LaunchesView } from "./views/launches_view";
import { ObjectsView } from "./views/objects_view";
import { SidebarView } from "./views/sidebar_view";
import { ReposView } from "./views/repos_view";
import { ViewsView } from "./views/views_view";
import { KEEP_RUNNING, WorldView } from "./views/world_view";
import { setupWorldWatcher } from "./world/world_watcher";
import { WorldProblems } from "./world/world_problems";
import { WorldController } from "./world_controller";
import { registerRepoCommands, START_ON_OPEN } from "./commands/repo_commands";

const SIDEBAR = "fwSim.sidebar";

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("fw sim");
  const ctl = new WorldController(path.join(ctx.extensionPath, "dist", "world"), out);
  ctx.subscriptions.push(out, { dispose: () => ctl.dispose() });

  const robots = new Robots(ctl, notifyAutoPaused);
  const editor = new WorldEditor(ctl, robots, out, ctx.workspaceState);
  const log = (line: string) => out.appendLine(line);
  const viewers = new Viewers(ctl, log, (...where) => editor.saveView(...where));
  const views = {
    world: new WorldView(ctl),
    objects: new ObjectsView(ctl),
    assets: new AssetsView(ctl),
    instances: new InstancesView(ctl, robots),
    launches: new LaunchesView(ctl),
    views: new ViewsView(ctl, viewers),
    repos: new ReposView(),
  };
  // one tree for all seven: one scrollbar, and a section opens in place (sidebar_view.ts)
  const sidebar = new SidebarView(ctl, views);
  const sidebarTree = vscode.window.createTreeView(SIDEBAR, {
    treeDataProvider: sidebar,
    dragAndDropController: new FrameDrag(SIDEBAR, (things, to) =>
      run("change what it goes with", () => editor.setParent(things, to))(),
    ),
    showCollapseAll: true,
  });
  const problems = new WorldProblems();
  const refreshLists = () => {
    problems.update(ctl.state.worldFile, ctl.state.backend);
    views.objects.reload();
    views.assets.reload();
    views.views.reload();
  };
  const refreshWorldUi = () => {
    refreshLists();
    editor.reload();
  };
  editor.setChangeHook(refreshLists);
  ctx.subscriptions.push(
    sidebarTree,
    sidebar,
    ...Object.values(views),
    vscode.window.registerFileDecorationProvider(sidebar),
    sidebar.onDidChangeProblems((n) => {
      sidebarTree.badge = n ? { value: n, tooltip: `fw sim: ${n} warning(s) or error(s)` } : undefined;
    }),
    { dispose: () => viewers.dispose() },
    { dispose: () => editor.dispose() },
  );

  ctl.on("attached", () => {
    const missing = robots.missing();
    for (const m of missing) out.appendLine(`world.yaml's ${m} is not in the world (see the log above)`);
    if (missing.length) {
      void ui
        .warn(`fw sim: ${missing.length} robot(s) of world.yaml are not in the world: ${missing[0]}`, "Show log")
        .then(
          (pick) => {
            if (pick) out.show(true);
          },
          () => {
            /* ignore dismissed/disposed warning */
          },
        );
    }
  });

  // world.yaml's problems (overlaps, missing assets...) in the Problems panel, kept in step with the file
  let checked: string | undefined; // the world file and the backend last checked (its models are checked for it)
  ctl.on("change", () => {
    const key = `${ctl.state.worldFile}|${ctl.state.backend}`;
    if (key !== checked) {
      checked = key;
      problems.update(ctl.state.worldFile, ctl.state.backend);
    }
  });
  ctx.subscriptions.push(
    problems,
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (d.uri.fsPath === ctl.state.worldFile) problems.update(d.uri.fsPath);
    }),
  );

  const bar = createStatusBar(ctl);
  ctx.subscriptions.push(bar);

  const worldActions = createWorldActions({ ctx, ctl, out });
  const run = createCommandRunner({
    ctl,
    out,
    revealRoot: worldActions.revealRoot,
    createWorld: worldActions.createWorld,
  });
  setupWorldWatcher({
    ctx,
    ctl,
    robots,
    onWorldChanged: refreshWorldUi,
    out,
    run,
  });

  registerWorldCommands(ctx, ctl, out, worldActions, run);
  registerRobotCommands(ctx, ctl, robots, run);
  registerViewCommands(ctx, ctl, views.views, viewers, editor, out, run);
  registerAssetCommands(ctx, ctl, refreshWorldUi, editor, out, run);
  registerAuthoringCommands(ctx, ctl, problems, out, run, refreshWorldUi);
  registerRepoCommands(ctx, ctl, robots, views.repos, run);

  ctx.subscriptions.push(
    sidebarTree.onDidChangeCheckboxState(({ items }) => {
      const row = items.find(([i]) => i.contextValue === KEEP_RUNNING);
      if (!row) return;
      const on = row[1] === vscode.TreeItemCheckboxState.Checked;
      void run("keep running", async () =>
        vscode.workspace.getConfiguration(SECTION).update("keepRunning", on, vscode.ConfigurationTarget.Global),
      )();
    }),
  );

  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(SECTION)) return;
      void ctl.refresh().catch(() => {});
      views.assets.reload(); // the global libraries' folder may have moved
      const changed = (key: string) => e.affectsConfiguration(`${SECTION}.${key}`);
      if (changed("keepRunning")) void run("keep running", () => ctl.tellKeepRunning())();
      const atRestart = Object.keys(DEFAULTS).some((k) => k !== "keepRunning" && changed(k));
      if (ctl.state.phase === "running" && atRestart && !changed("backend")) {
        void ui.info("fw sim: the new settings apply when the world restarts.", "Restart").then(
          (p) => p && vscode.commands.executeCommand("fwSim.restart"),
          () => {},
        );
      }
    }),
  );

  // a world opened from Shared robots & worlds starts in the window it opened in
  const startOnOpen = ctx.globalState.get<string>(START_ON_OPEN);
  const here = vscode.workspace.workspaceFolders?.map((f) => path.resolve(f.uri.fsPath)) ?? [];
  const startHere = !!startOnOpen && here.includes(path.resolve(startOnOpen));
  if (startHere) void ctx.globalState.update(START_ON_OPEN, undefined);
  void ctl
    .refresh()
    .then(() => (startHere && !ctl.running ? vscode.commands.executeCommand("fwSim.start") : undefined))
    .catch(() => {});

  // the VS Code tests (test/vscode) reach the parts through this; nothing else gets it.
  if (ctx.extensionMode === vscode.ExtensionMode.Test || process.env.FW_SIM_TEST_API === "1") {
    return { ctl, robots, views, sidebar, viewers, editor, bar, ui };
  }
  return undefined;
}

/** Nothing to do for the world: it sees that this window's connection is gone (world server, --alone-limit). */
export function deactivate() {}
