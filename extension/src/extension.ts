// fw sim: the world side of the fw simulator protocol. Runs Isaac Sim headless in docker and
// manages it from VS Code: pull the image, start / stop the world, its settings and its log;
// import robots (a folder with robot.yaml at its root) into the world; see who has connected.

import * as path from "node:path";
import * as vscode from "vscode";
import { SECTION } from "./config";
import { Robots } from "./robots";
import { nextNs, loadRobotFolder, NAME } from "./robot_yaml";
import { InstanceItem, InstancesView } from "./views/instances_view";
import { LaunchesView } from "./views/launches_view";
import { WorldView, secs } from "./views/world_view";
import { WorldController } from "./world_controller";

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("fw sim");
  const ctl = new WorldController(path.join(ctx.extensionPath, "dist", "world"), out);
  ctx.subscriptions.push(out, { dispose: () => ctl.dispose() });

  // the world is one per machine, so the robots in it are remembered per machine, not per workspace
  const robots = new Robots(ctl, ctx.globalState);
  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider("fwSim.world", new WorldView(ctl)),
    vscode.window.registerTreeDataProvider("fwSim.instances", new InstancesView(ctl, robots)),
    vscode.window.registerTreeDataProvider("fwSim.launches", new LaunchesView(ctl)),
  );
  ctl.on("attached", async () => {
    const failed = await robots.sync();
    for (const f of failed) out.appendLine(`could not place ${f}`);
    if (failed.length) {
      const pick = await vscode.window.showWarningMessage(`fw sim: ${failed.length} robot(s) could not be placed in the world.`, "Show log");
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
  };
  ctl.on("change", paint);
  paint();
  bar.show();
  ctx.subscriptions.push(bar);

  const run = (what: string, f: (...args: any[]) => Promise<unknown>) => async (...args: any[]) => {
    try {
      await f(...args);
    } catch (e) {
      const msg = (e as Error).message;
      out.appendLine(`${what}: ${msg}`);
      const pick = await vscode.window.showErrorMessage(`fw sim: ${what}: ${msg}`, "Show log");
      if (pick) out.show(true);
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
  cmd("fwSim.addRobot", "import robot", async () => {
    const pick = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: "Import robot", title: "A robot repository: a folder with robot.yaml at its root",
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    if (!pick?.[0]) return;
    const folder = pick[0].fsPath;
    const robot = loadRobotFolder(folder); // report a bad robot.yaml before asking anything else
    const used = new Set([...robots.saved.map((s) => s.ns), ...ctl.state.instances.map((i) => i.ns)]);
    const ns = await vscode.window.showInputBox({
      title: `Instance name for ${robot.name}`, prompt: "Its ROS namespace: topics are /<name>/<sensor> and /<name>/<actuator>/cmd",
      value: nextNs(used),
      validateInput: (v) => !NAME.test(v) ? "use only [a-z0-9_]" : used.has(v) ? `${v} already exists` : undefined,
    });
    if (!ns) return;
    const others = robots.sameKind(robot.name);
    if (others.length) {
      const go = await vscode.window.showWarningMessage(
        `There is already a ${robot.name} in the world (${others.join(", ")}). With two, a graph that names only ` +
        `the robot is refused: it must name the instance, with sim: { instance: ${ns} } or fw launch --instance ${ns}.`,
        { modal: true }, "Import anyway");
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
    const pick = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Keep",
      title: `The folder of ${inst?.robot ?? "the robot"} (${ns}) on this machine, to place it again on every start`,
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    if (pick?.[0]) await robots.keep(ns, pick[0].fsPath);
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
}

export function deactivate() {}
