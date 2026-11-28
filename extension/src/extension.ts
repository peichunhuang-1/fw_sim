// fw sim: the world side of the fw simulator protocol. Runs Isaac Sim headless in docker and
// manages it from VS Code: pull the image, start / stop the world, its settings and its log;
// import robots (a folder with robot.yaml at its root) into the world; see who has connected.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig, SECTION } from "./config";
import { RootProblem } from "./docker";
import { Robots } from "./robots";
import { nextNs, loadRobotFolder, NAME, ROBOT_NAME_RULE } from "./robot_yaml";
import { InstanceItem, InstancesView } from "./views/instances_view";
import { LaunchesView } from "./views/launches_view";
import { WorldView, secs } from "./views/world_view";
import { WorldController } from "./world_controller";

/** The dialogs the commands open: fields so the VS Code tests (test/vscode) can answer them. */
export const ui = {
  pickFolder: async (o: vscode.OpenDialogOptions): Promise<string | undefined> => (await vscode.window.showOpenDialog(o))?.[0]?.fsPath,
  ask: (o: vscode.InputBoxOptions): Thenable<string | undefined> => vscode.window.showInputBox(o),
  confirm: (text: string, yes: string): Thenable<string | undefined> => vscode.window.showWarningMessage(text, { modal: true }, yes),
};

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("fw sim");
  const ctl = new WorldController(path.join(ctx.extensionPath, "dist", "world"), out);
  ctx.subscriptions.push(out, { dispose: () => ctl.dispose() });

  // the world is one per machine, so the robots in it are remembered per machine, not per workspace
  const robots = new Robots(ctl, ctx.globalState);
  const views = { world: new WorldView(ctl), instances: new InstancesView(ctl, robots), launches: new LaunchesView(ctl) };
  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider("fwSim.world", views.world),
    vscode.window.registerTreeDataProvider("fwSim.instances", views.instances),
    vscode.window.registerTreeDataProvider("fwSim.launches", views.launches),
  );
  ctl.on("attached", async () => {
    const failed = await robots.sync();
    for (const f of failed) out.appendLine(`could not place ${f.text}`);
    if (failed.length) {
      const set = "Set robots root…";
      const root = failed.some((f) => f.root); // e.g. a remembered robot outside the robots root
      const pick = await vscode.window.showWarningMessage(
        `fw sim: ${failed.length} robot(s) could not be placed in the world: ${failed[0].text}`, ...(root ? [set] : []), "Show log");
      if (pick === set) await run("robots root", setRoot)();
      else if (pick) out.show(true);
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
      const set = "Set robots root…", restart = "Restart the world";
      const actions = e instanceof RootProblem ? [...(e.restart ? [restart] : []), set] : [];
      const pick = await vscode.window.showErrorMessage(`fw sim: ${what}: ${msg}`, ...actions, "Show log");
      if (pick === set) {
        if (await setRoot()) await run(what, f)(...args); // again, with the root
      } else if (pick === restart) {
        await run("restart", async () => { await ctl.stop(); await ctl.start(); })();
      } else if (pick) out.show(true);
    }
  };
  const cmd = (id: string, what: string, f: (...args: any[]) => Promise<unknown>) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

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
  const nsOf = async (item?: InstanceItem) => item?.ns ?? await vscode.window.showQuickPick(robots.saved.map((s) => s.ns), { title: "Instance" });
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

  void ctl.refresh();
  // the VS Code tests (test/vscode) reach the parts through this; nothing else gets it. An installed
  // .vsix runs in production mode: its test run (FW_SIM_VSIX) sets FW_SIM_TEST_API in the extension host
  if (ctx.extensionMode === vscode.ExtensionMode.Test || process.env.FW_SIM_TEST_API === "1") return { ctl, robots, views, bar, ui };
  return undefined;
}

export function deactivate() {}
