import * as vscode from "vscode";
import { expandHome, WorldConfig } from "./docker";

export const SECTION = "fwSim";

export function readConfig(): WorldConfig {
  const c = vscode.workspace.getConfiguration(SECTION);
  const domain = c.get<number | null>("rosDomainId", null);
  return {
    image: c.get("image", "nvcr.io/nvidia/isaac-sim:6.1.0"),
    containerName: c.get("containerName", "fw_sim_world"),
    worldName: c.get("worldName", "fw_sim"),
    controlPort: c.get("controlPort", 47811),
    physicsDt: c.get("physicsDt", 0.002),
    renderDt: c.get("renderDt", 0),
    rtf: c.get("rtf", 1),
    startPaused: c.get("startPaused", false),
    cpuThreads: c.get("cpuThreads", 4),
    sensorQos: c.get<string>("sensorQos", "reliable") === "best_effort" ? "best_effort" : "reliable",
    mode: c.get<string>("mode", "realtime") === "lockstep" ? "lockstep" : "realtime",
    rosDomainId: typeof domain === "number" ? domain : null,
    rmw: c.get("rmw", "rmw_fastrtps_cpp"),
    discoveryServer: c.get("discoveryServer", ""),
    env: c.get<Record<string, string>>("env", {}),
    extraDockerArgs: c.get<string[]>("extraDockerArgs", []),
    robotsRoot: expandHome(c.get<string>("robotsRoot", "~/robots")),
    geoOrigin: { ...GEO_ORIGIN, ...c.get<Partial<WorldConfig["geoOrigin"]>>("geoOrigin", {}) },
  };
}


/** Problems with the settings, before docker is asked anything. */
export const GEO_ORIGIN = { lat: 47.3977, lon: 8.5456, alt: 488.0 };

export function configProblems(c: WorldConfig): string[] {
  const out: string[] = [];
  const g = c.geoOrigin, num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
  if (!num(g.lat) || !num(g.lon) || !num(g.alt) || Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180) {
    out.push("fwSim.geoOrigin must be {lat in [-90, 90], lon in [-180, 180], alt in m}");
  }
  if (!(c.physicsDt > 0)) out.push("fwSim.physicsDt must be positive");
  if (c.renderDt < 0 || (c.renderDt > 0 && c.renderDt < c.physicsDt)) out.push("fwSim.renderDt must be 0 (on demand) or at least fwSim.physicsDt");
  if (!(Number.isInteger(c.cpuThreads) && c.cpuThreads >= 2)) out.push("fwSim.cpuThreads must be an integer of at least 2");
  if (c.rtf < 0) out.push("fwSim.rtf must be 0 (as fast as possible) or positive");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(c.containerName)) out.push("fwSim.containerName is not a valid container name");
  if (c.rosDomainId !== null && !(Number.isInteger(c.rosDomainId) && c.rosDomainId >= 0 && c.rosDomainId <= 232)) {
    out.push("fwSim.rosDomainId must be an integer 0–232");
  }
  return out;
}
