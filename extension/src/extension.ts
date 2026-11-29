// fw sim: the world side of the fw simulator protocol. Runs Isaac Sim headless in docker and
// manages it from VS Code: pull the image, start / stop the world, its settings and its log;
// import robots (a folder with robot.yaml at its root) into the world; see who has connected.
// The world is a folder of the window's: world.yaml at its root (world_file.ts) describes it, and the
// world changes only while it is paused or stopped (an edit while it runs waits for the next pause).

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig, SECTION } from "./config";
import { RootProblem } from "./docker";
import { PauseProblem, Robots } from "./robots";
import { nextNs, loadRobotFolder, NAME, ROBOT_NAME_RULE } from "./robot_yaml";
import { InstanceItem, InstancesView } from "./views/instances_view";
import { LaunchesView } from "./views/launches_view";
import { ViewsView } from "./views/views_view";
import { Viewers } from "./viewer";
import { WorldView, secs } from "./views/world_view";
import { WorldController, WorldProblem } from "./world_controller";
import { defaultWorldText, FOLLOW_OFFSET, loadWorld, setEntry, VIEW_FOV, WORLD_FILE, World, worldKey, WorldView as ViewSpec } from "./world_file";

/** The dialogs the commands open: fields so the VS Code tests (test/vscode) can answer them. */
export const ui = {
  pickFolder: async (o: vscode.OpenDialogOptions): Promise<string | undefined> => (await vscode.window.showOpenDialog(o))?.[0]?.fsPath,
  ask: (o: vscode.InputBoxOptions): Thenable<string | undefined> => vscode.window.showInputBox(o),
  confirm: (text: string, yes: string): Thenable<string | undefined> => vscode.window.showWarningMessage(text, { modal: true }, yes),
  pick: (items: string[], title: string): Thenable<string | undefined> => vscode.window.showQuickPick(items, { title }),
  error: (text: string, ...actions: string[]): Thenable<string | undefined> => vscode.window.showErrorMessage(text, ...actions),
};

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("fw sim");
  const ctl = new WorldController(path.join(ctx.extensionPath, "dist", "world"), out);
  ctx.subscriptions.push(out, { dispose: () => ctl.dispose() });

  // the robots are world.yaml's; the global state only holds the list remembered before world.yaml (legacy)
  const robots = new Robots(ctl, ctx.globalState);
  const viewers = new Viewers(ctl, (s) => out.appendLine(s));
  const views = { world: new WorldView(ctl), instances: new InstancesView(ctl, robots), launches: new LaunchesView(ctl),
    views: new ViewsView(ctl, viewers) };
  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider("fwSim.world", views.world),
    vscode.window.registerTreeDataProvider("fwSim.instances", views.instances),
    vscode.window.registerTreeDataProvider("fwSim.views", views.views),
    vscode.window.registerTreeDataProvider("fwSim.launches", views.launches),
    { dispose: () => viewers.dispose() },
  );
  ctl.on("attached", async () => {
    // the world placed world.yaml's robots when it started: one it could not place is in its log
    const missing = robots.missing();
    for (const m of missing) out.appendLine(`world.yaml's ${m} is not in the world (see the log above)`);
    if (missing.length) {
      const pick = await vscode.window.showWarningMessage(`fw sim: ${missing.length} robot(s) of world.yaml are not in the world: ${missing[0]}`, "Show log");
      if (pick) out.show(true);
    }
  });

  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = "fwSim.showLog";
  const paint = () => {
    const s = ctl.state;
    if (s.phase === "running" && s.status) {
      bar.text = `$(globe) sim ${s.status.paused ? "paused" : `${s.status.rtf.toFixed(2)}×`} ${secs(s.status.t_ns)}`;
    } else {
      bar.text = `$(globe) sim ${s.phase === "no-image" ? "no image" : s.phase}`;
    }
    bar.tooltip = s.detail ?? `fw sim world: ${s.phase}`;
    void vscode.commands.executeCommand("setContext", "fwSim.phase", s.phase);
    void vscode.commands.executeCommand("setContext", "fwSim.paused", !!s.status?.paused);
    void vscode.commands.executeCommand("setContext", "fwSim.world", s.worldFile ? "found" : "none");
  };
  ctl.on("change", paint);
  paint();
  bar.show();
  ctx.subscriptions.push(bar);

  /** Asks for the robots root and saves it (fwSim.robotsRoot); a running world restarts (asked
   *  first) to mount it. False when nothing was picked. */
  const setRoot = async (): Promise<boolean> => {
    const now = readConfig().robotsRoot;
    const root = await ui.pickFolder({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Use as the robots root",
      title: "The folder that holds your robot repositories (one per robot, named as its robot.yaml's name)",
      defaultUri: now && fs.existsSync(now) ? vscode.Uri.file(now) : undefined,
    });
    if (!root) return false;
    await vscode.workspace.getConfiguration("fwSim").update("robotsRoot", root, vscode.ConfigurationTarget.Global);
    out.appendLine(`the robots root is now ${root} (fwSim.robotsRoot); set the same folder for fw`);
    if (ctl.running && (await ctl.mountedRoot()) !== root) await restartForRoot(root);
    return true;
  };
  const restartForRoot = async (root: string) => {
    const yes = await ui.confirm(`The world restarts to mount the robots root ${root} at /robots. fw launches lose the world until it is back.`, "Restart the world");
    if (yes) { await ctl.stop(); await ctl.start(); }
  };

  const run = (what: string, f: (...args: any[]) => Promise<unknown>) => async (...args: any[]): Promise<void> => {
    try {
      await f(...args);
    } catch (e) {
      const msg = (e as Error).message;
      out.appendLine(`${what}: ${msg}`);
      const set = "Set robots root…", restart = "Restart the world", pause = "Pause the world";
      const create = "Create a default world here", open = "Open a folder…", choose = "Pick the world";
      const actions = e instanceof RootProblem ? [...(e.restart ? [restart] : []), set]
        : e instanceof PauseProblem ? [pause]
        : e instanceof WorldProblem ? (e.candidates.length > 1 ? [choose] : [create, open]) : [];
      const pick = await ui.error(`fw sim: ${what}: ${msg}`, ...actions, "Show log");
      if (pick === set) {
        if (await setRoot()) await run(what, f)(...args); // again, with the root
      } else if (pick === restart) {
        await run("restart", async () => { await ctl.stop(); await ctl.start(); })();
      } else if (pick === pause) {
        await ctl.request("pause");
        await run(what, f)(...args);
      } else if (pick === choose) {
        const file = await ui.pick((e as WorldProblem).candidates, "The world of this window");
        if (file) { ctl.chosen = file; await run(what, f)(...args); }
      } else if (pick === create) {
        await run("create world", createWorld)();
      } else if (pick === open) {
        await vscode.commands.executeCommand("workbench.action.files.openFolder");
      } else if (pick) out.show(true);
    }
  };
  const cmd = (id: string, what: string, f: (...args: any[]) => Promise<unknown>) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

  /** A default world.yaml in one of the window's folders (asked when it has several); opened in the editor. */
  const createWorld = async () => {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    if (!folders.length) throw new WorldProblem("open a folder first: a world is a folder with world.yaml at its root");
    const folder = folders.length === 1 ? folders[0] : await ui.pick(folders, "Create the world in");
    if (!folder) return;
    const file = path.join(folder, WORLD_FILE);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, defaultWorldText(path.basename(folder).toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "world"));
      out.appendLine(`created ${file}`);
    }
    ctl.chosen = file;
    await ctl.refresh();
    await vscode.window.showTextDocument(vscode.Uri.file(file));
    await offerLegacy();
  };
  /** The robots remembered before world.yaml (0.1.6 and earlier): offered once for this world. */
  const offerLegacy = async () => {
    const old = robots.legacy();
    if (!old.length || !ctl.state.worldFile) return;
    const add = "Add them";
    const pick = await vscode.window.showInformationMessage(
      `fw sim: ${old.length} robot(s) were remembered before world.yaml (${old.map((s) => s.ns).join(", ")}). Add them to ${ctl.state.worldFile}?`, add, "Forget them");
    if (pick === add) for (const line of await robots.adoptLegacy()) out.appendLine(`world.yaml: ${line}`);
    else if (pick) await ctx.globalState.update("fwSim.robots", undefined);
  };

  /** world.yaml changed: a stopped world reads it at Start; a paused one takes the change now; a running one at its
   *  next pause. What a pause cannot change (name, physics_dt, geo_origin, ground, light) waits for a restart. The
   *  views are no simulation: the world takes them at once, running or not. */
  const applyWorld = async () => {
    views.views.reload();
    if (!ctl.running || !ctl.state.worldFile) return;
    let w: World;
    try { w = loadWorld(ctl.state.worldFile); } catch (e) { out.appendLine(`world.yaml: ${(e as Error).message}`); return; }
    await ctl.request("set_views", { views: w.views });
    if (worldKey(w) === ctl.state.applied) { ctl.noteWorldChanged(false); return; } // its views only (or comments)
    if (!ctl.state.status?.paused) {
      if (!ctl.state.worldChanged) out.appendLine("world.yaml changed while the world runs: the change applies when you pause it (its views have)");
      ctl.noteWorldChanged(true);
      return;
    }
    for (const line of await robots.apply()) out.appendLine(`world.yaml: ${line}`);
    ctl.noteApplied(w);
    const was = ctl.state.started;
    const later = was ? (["name", "physicsDt", "geoOrigin", "ground", "light"] as const).filter((k) => JSON.stringify(was[k]) !== JSON.stringify(w[k])) : [];
    if (later.length) {
      const pick = await vscode.window.showInformationMessage(`fw sim: world.yaml's ${later.join(", ")} apply when the world restarts.`, "Restart");
      if (pick) await vscode.commands.executeCommand("fwSim.restart");
    }
  };
  const watcher = vscode.workspace.createFileSystemWatcher(`**/${WORLD_FILE}`);
  const changed = (uri: vscode.Uri) => {
    if (uri.fsPath !== ctl.state.worldFile) { void ctl.refresh(); return; } // a world.yaml appeared or went away
    void run("world.yaml", applyWorld)();
  };
  watcher.onDidChange(changed);
  watcher.onDidCreate(() => void ctl.refresh().then(offerLegacy));
  watcher.onDidDelete(() => void ctl.refresh());
  ctx.subscriptions.push(watcher, vscode.workspace.onDidChangeWorkspaceFolders(() => void ctl.refresh()));
  let wasPaused = false; // a change that waited for the pause is applied when the world pauses
  ctl.on("change", () => {
    const paused = ctl.running && !!ctl.state.status?.paused;
    if (paused && !wasPaused && ctl.state.worldChanged) void run("world.yaml", applyWorld)();
    wasPaused = paused;
  });

  cmd("fwSim.openView", "view", async (arg?: string | { view: string }) => { // a name, or the tree's item (its inline button)
    let name = typeof arg === "string" ? arg : arg?.view;
    name = name ?? await ui.pick(views.views.getChildren().map((i) => i.view), "The view to show");
    if (name) viewers.open(name);
  });
  cmd("fwSim.addView", "add view", async () => {
    const file = ctl.worldFile();
    const w = loadWorld(file);
    const fixed = "Fixed, looking at the origin";
    const robotsIn = [...new Set([...Object.keys(w.robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
    const how = await ui.pick([fixed, ...robotsIn.map((ns) => `Follow ${ns}`)], "A new view of world.yaml's");
    if (!how) return;
    const follow = how === fixed ? undefined : how.slice("Follow ".length);
    let n = 1;
    const base = follow ? `chase_${follow}` : "view";
    while (w.views[`${base}${n === 1 && follow ? "" : n}`]) n++;
    const suggested = `${base}${n === 1 && follow ? "" : n}`;
    const name = await ui.ask({ title: "The view's name", value: suggested,
      validateInput: (v) => !NAME.test(v) ? "a name uses only a-z, 0-9 and _" : w.views[v] ? `${v} is in world.yaml already` : undefined });
    if (!name) return;
    // every key written out, so world.yaml shows what there is to edit
    const view: ViewSpec = follow
      ? { follow, mode: "yaw", offset: FOLLOW_OFFSET, look_at: [0, 0, 0], smooth: 0.3, fov: VIEW_FOV }
      : { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: VIEW_FOV };
    setEntry(file, "views", name, view);
    out.appendLine(`world.yaml: view ${name}, ${follow ? `following ${follow}` : "fixed"} (edit it there)`);
    views.views.reload();
    if (ctl.running) await ctl.request("set_views", { views: loadWorld(file).views });
    viewers.open(name);
  });
  cmd("fwSim.createWorld", "create world", createWorld);
  cmd("fwSim.openWorld", "open world", async () => { await vscode.window.showTextDocument(vscode.Uri.file(ctl.worldFile())); });
  cmd("fwSim.pullImage", "pull", () => ctl.pull());
  cmd("fwSim.start", "start", async () => { out.show(true); await ctl.start(); });
  cmd("fwSim.stop", "stop", () => ctl.stop());
  cmd("fwSim.restart", "restart", async () => { await ctl.stop(); await ctl.start(); });
  cmd("fwSim.pause", "pause", () => ctl.request("pause"));
  cmd("fwSim.resume", "resume", () => ctl.request("resume"));
  cmd("fwSim.reset", "reset", () => ctl.request("reset"));
  cmd("fwSim.refresh", "refresh", () => ctl.refresh());
  cmd("fwSim.showLog", "log", async () => out.show());
  cmd("fwSim.setRobotsRoot", "robots root", () => setRoot());
  cmd("fwSim.addRobot", "import robot", async () => {
    const root = await robots.root(); // before the dialog: robots come only from the root
    const folder = await ui.pickFolder({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: "Import robot", title: "A robot repository: a folder with robot.yaml at its root",
      defaultUri: vscode.Uri.file(root),
    });
    if (!folder) return;
    const robot = loadRobotFolder(folder); // report a bad robot.yaml before asking anything else
    const used = new Set([...robots.saved.map((s) => s.ns), ...ctl.state.instances.map((i) => i.ns)]);
    const ns = await ui.ask({
      title: `Instance name for ${robot.name}`, prompt: "Its ROS namespace: topics are /<name>/<sensor> and /<name>/<actuator>/cmd",
      value: nextNs(used),
      validateInput: (v) => !NAME.test(v) ? ROBOT_NAME_RULE : used.has(v) ? `${v} already exists` : undefined,
    });
    if (!ns) return;
    const others = robots.sameKind(robot.name);
    if (others.length) {
      const go = await ui.confirm(
        `There is already a ${robot.name} in the world (${others.join(", ")}). With two, a graph that names only ` +
        `the robot is refused: it must name the instance, with robots: <name>: { kind: ${robot.name}, instance: ${ns} } ` +
        `or fw launch --instance ${ns}.`,
        "Import anyway");
      if (go !== "Import anyway") return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Placing ${robot.name} as ${ns}` },
      () => robots.add(folder, ns));
  });
  const nsOf = async (item?: InstanceItem) => item?.ns ?? await ui.pick(robots.saved.map((s) => s.ns), "Instance");
  cmd("fwSim.removeInstance", "remove robot", async (item?: InstanceItem) => {
    const ns = await nsOf(item);
    if (ns) await robots.remove(ns);
  });
  cmd("fwSim.keepInstance", "keep robot", async (item?: InstanceItem) => {
    const ns = item?.ns;
    if (!ns) return;
    const inst = ctl.state.instances.find((i) => i.ns === ns);
    const root = await robots.root();
    const folder = await ui.pickFolder({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Keep",
      title: `The folder of ${inst?.robot ?? "the robot"} (${ns}) on this machine, to place it again on every start`,
      defaultUri: vscode.Uri.file(root),
    });
    if (folder) await robots.keep(ns, folder);
  });
  cmd("fwSim.reloadInstance", "reload robot", async (item?: InstanceItem) => {
    const ns = await nsOf(item);
    if (ns) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Reloading ${ns}` }, () => robots.reload(ns));
  });
  cmd("fwSim.openSettings", "settings", async () => {
    await vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${ctx.extension.id}`);
  });

  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (!e.affectsConfiguration(SECTION)) return;
    void ctl.refresh();
    if (ctl.state.phase === "running") {
      void vscode.window.showInformationMessage("fw sim: the new settings apply when the world restarts.", "Restart")
        .then((p) => p && vscode.commands.executeCommand("fwSim.restart"));
    }
  }));

  void ctl.refresh().then(offerLegacy);
  // the VS Code tests (test/vscode) reach the parts through this; nothing else gets it. An installed
  // .vsix runs in production mode: its test run (FW_SIM_VSIX) sets FW_SIM_TEST_API in the extension host
  if (ctx.extensionMode === vscode.ExtensionMode.Test || process.env.FW_SIM_TEST_API === "1") return { ctl, robots, views, viewers, bar, ui };
  return undefined;
}

export function deactivate() {}
