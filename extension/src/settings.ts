// The world's settings (fwSim.*) as the extension uses them: their shape, their defaults and their
// checks. Nothing here imports vscode (config.ts reads them from VS Code), so the unit tests hold the
// defaults to package.json's and check the problems (test/unit.test.ts).

import * as os from "node:os";
import * as path from "node:path";

export interface WorldConfig {
  image: string;
  containerName: string;
  worldName: string;
  controlPort: number;
  physicsDt: number;
  renderDt: number;
  rtf: number;
  startPaused: boolean;
  cpuThreads: number; // Kit's worker threads (carb.tasking, TBB)
  mode: "realtime" | "lockstep";
  rosDomainId: number | null; // null: the extension host's ROS_DOMAIN_ID, else 0
  rmw: string;
  discoveryServer: string;
  env: Record<string, string>;
  extraDockerArgs: string[];
  robotsRoot: string; // host folder of the robot repositories, mounted at /robots; "": none
  geoOrigin: { lat: number; lon: number; alt: number }; // WGS84 point of the world's (0, 0, 0): gps
}

/** The world's default WGS84 point of its (0, 0, 0); the world's own default (protocol.GEO_ORIGIN) is the same
 *  (tests/fixtures/contract.yaml). */
export const GEO_ORIGIN = { lat: 47.3977, lon: 8.5456, alt: 488.0 };

/** Each setting's default: package.json declares the same (a unit test compares them). */
export const DEFAULTS: WorldConfig = {
  image: "nvcr.io/nvidia/isaac-sim:6.1.0",
  containerName: "fw_sim_world",
  worldName: "fw_sim",
  controlPort: 47811,
  physicsDt: 0.002,
  renderDt: 0,
  rtf: 1,
  startPaused: false,
  cpuThreads: 4,
  mode: "realtime",
  rosDomainId: null,
  rmw: "rmw_fastrtps_cpp",
  discoveryServer: "",
  env: {},
  extraDockerArgs: [],
  robotsRoot: "", // required: no default folder (the user picks it)
  geoOrigin: GEO_ORIGIN,
};

/** "~" and "~/x" are the user's home; an empty setting stays empty (no root). */
export function expandHome(p: string, home = os.homedir()): string {
  p = (p || "").trim();
  if (!p) return "";
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return path.resolve(p);
}

/** Problems with the settings, before docker is asked anything. */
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
