// The world's settings (fwSim.*) as the extension uses them: their shape, their defaults and their
// checks. Nothing here imports vscode (config.ts reads them from VS Code), so the unit tests hold the
// defaults to package.json's and check the problems (test/unit.test.ts).

import { type BackendKind } from "./shared/types";

export const BACKEND_KINDS: readonly BackendKind[] = ["isaac", "genesis", "mujoco", "mock", "remote"];
export const RMW_KINDS = ["rmw_cyclonedds_cpp", "rmw_fastrtps_cpp"] as const;

export interface WorldConfig {
  backend: BackendKind; // simulator backend & runtime provider
  pythonPath: string; // local python executable for genesis / mujoco / mock ("": auto-detect)
  remoteHost: string; // host for remote backend
  image: string;
  containerName: string;
  controlPort: number;
  viewPort: number; // the first of the views' stream ports (8: one per open view)
  renderDt: number;
  rtf: number;
  smoothViews: boolean; // Isaac, lockstep: views render between the robot cameras' renders too
  startPaused: boolean;
  keepRunning: boolean; // the world runs on without a window (else it ends ALONE_LIMIT_S after the last one)
  cpuThreads: number; // Kit's worker threads (carb.tasking, TBB)
  rosDomainId: number | null; // null: the extension host's ROS_DOMAIN_ID, else 0
  rmw: string;
  discoveryServer: string;
  env: Record<string, string>;
  extraDockerArgs: string[];
  robotsRoot: string; // not a setting: the assets folder's robots/ (assets_dir.ts), mounted at /robots
  assetsRoot: string; // host folder of global asset libraries, mounted at /assets/global; "": default ~/.local/share/fw_sim/libraries
}

/** Each setting's default: package.json declares the same (a unit test compares them). */
export const DEFAULTS: WorldConfig = {
  backend: "isaac",
  pythonPath: "",
  remoteHost: "127.0.0.1",
  image: "nvcr.io/nvidia/isaac-sim:6.1.0",
  containerName: "fw_sim_world",
  controlPort: 47811,
  viewPort: 47820,
  renderDt: 0,
  rtf: 1,
  smoothViews: false,
  startPaused: false,
  keepRunning: false,
  cpuThreads: 1,
  rosDomainId: null,
  rmw: "rmw_cyclonedds_cpp", // fw's default (Humble's Fast DDS can crash when processes stop at once)
  discoveryServer: "",
  env: {},
  extraDockerArgs: [],
  robotsRoot: "", // not a setting: readConfig fills it in (assets_dir.ts)
  assetsRoot: "", // empty: defaults to ~/.local/share/fw_sim/libraries
};

/** Problems with the settings, before docker is asked anything. */
export function configProblems(c: WorldConfig): string[] {
  const out: string[] = [];
  if (!BACKEND_KINDS.includes(c.backend)) {
    out.push(`fwSim.backend must be one of ${BACKEND_KINDS.join(", ")}`);
  }
  if (c.renderDt < 0) {
    out.push("fwSim.renderDt must be 0 (on demand) or a number of seconds (at least the world's physics_dt)");
  }
  if (!(Number.isInteger(c.cpuThreads) && c.cpuThreads >= 1)) {
    out.push("fwSim.cpuThreads must be an integer of at least 1");
  }
  if (c.rtf < 0) {
    out.push("fwSim.rtf must be 0 (as fast as possible) or positive");
  }
  if (!(Number.isInteger(c.controlPort) && c.controlPort >= 1024 && c.controlPort <= 65535)) {
    out.push("fwSim.controlPort must be a port in 1024–65535");
  }
  if (!(Number.isInteger(c.viewPort) && c.viewPort >= 1024 && c.viewPort <= 65528)) {
    out.push("fwSim.viewPort must be a port in 1024–65528 (it and the 7 after it)");
  }
  if (!RMW_KINDS.includes(c.rmw as (typeof RMW_KINDS)[number])) {
    out.push(`fwSim.rmw must be one of ${RMW_KINDS.join(", ")}`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(c.containerName)) {
    out.push("fwSim.containerName is not a valid container name");
  }
  if (c.rosDomainId !== null && !(Number.isInteger(c.rosDomainId) && c.rosDomainId >= 0 && c.rosDomainId <= 232)) {
    out.push("fwSim.rosDomainId must be an integer 0–232");
  }
  return out;
}
