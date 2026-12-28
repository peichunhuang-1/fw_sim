// The world's settings, read from VS Code (fwSim.*); their shape, defaults and checks are settings.ts.

import * as vscode from "vscode";
import { robotsDir } from "./assets_dir";
import { DEFAULTS, type WorldConfig } from "./settings";
import { expandHome } from "./shared/paths";

export const SECTION = "fwSim";

export function readConfig(): WorldConfig {
  const c = vscode.workspace.getConfiguration(SECTION);
  const get = <K extends keyof WorldConfig>(key: K): WorldConfig[K] => c.get<WorldConfig[K]>(key, DEFAULTS[key]);
  const domain = get("rosDomainId");
  return {
    ...DEFAULTS,
    backend: get("backend"),
    pythonPath: expandHome(get("pythonPath")),
    remoteHost: get("remoteHost"),
    image: get("image"),
    containerName: get("containerName"),
    controlPort: get("controlPort"),
    viewPort: get("viewPort"),
    renderDt: get("renderDt"),
    rtf: get("rtf"),
    smoothViews: get("smoothViews"),
    startPaused: get("startPaused"),
    keepRunning: get("keepRunning"),
    cpuThreads: get("cpuThreads"),
    rosDomainId: typeof domain === "number" ? domain : null,
    rmw: get("rmw"),
    discoveryServer: get("discoveryServer"),
    env: get("env"),
    extraDockerArgs: get("extraDockerArgs"),
    robotsRoot: robotsDir(),
    assetsRoot: expandHome(get("assetsRoot")),
  };
}
