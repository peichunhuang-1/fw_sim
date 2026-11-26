// fw sim: the world side of the fw simulator protocol. Runs Isaac Sim headless in docker and
// manages it from VS Code: pull the image, start / stop the world, its settings and its log.

import * as path from "node:path";
import * as vscode from "vscode";
import { SECTION } from "./config";
import { WorldView, secs } from "./views/world_view";
import { WorldController } from "./world_controller";

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("fw sim");
  const ctl = new WorldController(path.join(ctx.extensionPath, "dist", "world"), out);
  ctx.subscriptions.push(out, { dispose: () => ctl.dispose() });

  ctx.subscriptions.push(vscode.window.registerTreeDataProvider("fwSim.world", new WorldView(ctl)));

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

  const run = (what: string, f: () => Promise<unknown>) => async () => {
    try {
      await f();
    } catch (e) {
      const msg = (e as Error).message;
      out.appendLine(`${what}: ${msg}`);
      const pick = await vscode.window.showErrorMessage(`fw sim: ${what}: ${msg}`, "Show log");
      if (pick) out.show(true);
    }
  };
  const cmd = (id: string, what: string, f: () => Promise<unknown>) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

  cmd("fwSim.pullImage", "pull", () => ctl.pull());
  cmd("fwSim.start", "start", async () => { out.show(true); await ctl.start(); });
  cmd("fwSim.stop", "stop", () => ctl.stop());
  cmd("fwSim.restart", "restart", async () => { await ctl.stop(); await ctl.start(); });
  cmd("fwSim.pause", "pause", () => ctl.request("pause"));
  cmd("fwSim.resume", "resume", () => ctl.request("resume"));
  cmd("fwSim.refresh", "refresh", () => ctl.refresh());
  cmd("fwSim.showLog", "log", async () => out.show());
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
