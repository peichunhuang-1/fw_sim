// Status bar item and VS Code context keys reflecting WorldController state.

import * as vscode from "vscode";
import { formatSeconds } from "../shared/format";
import { lateText, unratedText, waitingText } from "../world_client";
import { type WorldController } from "../world_controller";

export function createStatusBar(ctl: WorldController): vscode.StatusBarItem {
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  bar.command = "fwSim.showLog";
  const paint = () => {
    const s = ctl.state;
    const tag = s.backend === "isaac" ? "" : ` [${s.backend}]`;
    if (s.phase === "running" && s.compiling) {
      bar.text = `$(loading~spin) sim${tag} compiling shaders (first time)`;
    } else if (s.phase === "running" && s.status) {
      bar.text = `$(globe) sim${tag} ${s.status.paused ? "paused" : waitingText(s.status) || `${s.status.rtf.toFixed(2)}×`} ${formatSeconds(s.status.t_ns)}`;
    } else {
      bar.text = `$(globe) sim${tag} ${s.phase === "no-image" ? "no image" : s.phase}`;
    }
    const notes = [`fw sim (${s.backendLabel}): ${s.phase}`, lateText(s.status), unratedText(s.status)];
    bar.tooltip = s.detail ?? notes.filter(Boolean).join("\n");
    void vscode.commands.executeCommand("setContext", "fwSim.phase", s.phase);
    void vscode.commands.executeCommand("setContext", "fwSim.paused", !!s.status?.paused);
    void vscode.commands.executeCommand("setContext", "fwSim.world", s.worldFile ? "found" : "none");
  };
  ctl.on("change", paint);
  const origDispose = bar.dispose.bind(bar);
  bar.dispose = () => {
    ctl.off("change", paint);
    origDispose();
  };
  paint();
  bar.show();
  return bar;
}
