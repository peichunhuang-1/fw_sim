// The docker side of the world: pull the Isaac Sim image, run the world server in a container,
// stop it, follow its log, mount (or copy) robot repositories into it. Talks to the docker CLI; nothing
// here imports vscode, so the argument building is unit-tested (test/unit.ts).

import { ChildProcess, spawn } from "node:child_process";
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
  sensorQos: "reliable" | "best_effort"; // the sensor and truth publishers (lockstep: always reliable)
  mode: "realtime" | "lockstep";
  rosDomainId: number | null; // null: the extension host's ROS_DOMAIN_ID, else 0
  rmw: string;
  discoveryServer: string;
  env: Record<string, string>;
  extraDockerArgs: string[];
  robotsRoot: string; // host folder of the robot repositories, mounted at /robots; "": none
  geoOrigin: { lat: number; lon: number; alt: number }; // WGS84 point of the world's (0, 0, 0): gps
}

/** "~" and "~/x" are the user's home; an empty setting stays empty (no root). */
export function expandHome(p: string, home = os.homedir()): string {
  p = (p || "").trim();
  if (!p) return "";
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return path.resolve(p);
}

/** Where things live inside the container. */
export const IN_CONTAINER = {
  world: "/fw_sim/world",
  robots: "/robots", // the robots root, mounted read-only: /robots/<name> (robotDir)
  scratch: "/tmp/fw_sim", // the world's own files (USD from URDF, copies): the image user's
  copies: "/tmp/fw_sim/robots", // robot folders outside the root, copied in
  isaac: "/isaac-sim",
};

/** The robots root (fwSim.robotsRoot, one folder per robot, named as its robot.yaml's name) is
 *  mounted read-only at /robots, so a robot under it is at /robots/<name> in the world, the same
 *  path fw mounts the root at (plan D10). A robot folder outside the root is copied to
 *  /tmp/fw_sim/robots/<name> instead (a path only the world has). */
export const robotDir = (robotName: string) => `${IN_CONTAINER.robots}/${robotName}`;
export const copyDir = (robotName: string) => `${IN_CONTAINER.copies}/${robotName}`;

/** docker --mount's value is CSV: a field with a comma or a quote is quoted, quotes doubled. */
function csvField(f: string): string {
  return /[",\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f;
}

/** The read-only bind mount of the robots root at /robots; none without a root. */
export function rootMount(root: string): string[] {
  if (!root) return [];
  return ["--mount", ["type=bind", `source=${path.resolve(root)}`, `target=${IN_CONTAINER.robots}`, "readonly"].map(csvField).join(",")];
}

/** Docker volumes that keep Isaac's shader and asset caches between runs (a cold start is minutes). */
export const CACHE_VOLUMES: Record<string, string> = {
  fw_sim_cache_main: "/isaac-sim/.cache",
  fw_sim_cache_compute: "/isaac-sim/.nv/ComputeCache",
  fw_sim_cache_logs: "/isaac-sim/.nvidia-omniverse/logs",
  fw_sim_cache_config: "/isaac-sim/.nvidia-omniverse/config",
  fw_sim_cache_data: "/isaac-sim/.local/share/ov/data",
  fw_sim_cache_pkg: "/isaac-sim/.local/share/ov/pkg",
  // Kit's shader caches (nv_shadercache, DerivedDataCache) live here, not under $HOME: without a
  // volume every new container compiles the RTX shaders again, at full CPU for minutes
  fw_sim_cache_kit: "/isaac-sim/kit/cache",
};

export function rosEnv(c: WorldConfig, hostEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const domain = c.rosDomainId ?? (hostEnv.ROS_DOMAIN_ID ? Number(hostEnv.ROS_DOMAIN_ID) : 0);
  const env: Record<string, string> = {
    ROS_DISTRO: "humble",
    RMW_IMPLEMENTATION: c.rmw,
    ROS_DOMAIN_ID: String(domain),
    // Isaac 6.x bundled Humble libraries (the image is Ubuntu 24.04: python.sh would pick Jazzy otherwise)
    LD_LIBRARY_PATH: `${IN_CONTAINER.isaac}/exts/isaacsim.ros2.core/humble/lib`,
  };
  if (c.discoveryServer) env.ROS_DISCOVERY_SERVER = c.discoveryServer;
  // Fast DDS over UDP only: its shared memory does not cross users (world 1234, fw the host user)
  if (c.rmw === "rmw_fastrtps_cpp") env.FASTRTPS_DEFAULT_PROFILES_FILE = `${IN_CONTAINER.world}/fastdds_udp.xml`;
  return { ...env, ...c.env };
}

/** The `docker run` arguments for the world container. `worldDir` is the world server's source on the
 *  host; `root` the robots root to mount ("": none; the caller checks that it exists). */
export function runArgs(c: WorldConfig, worldDir: string, hostEnv: NodeJS.ProcessEnv = process.env, root = ""): string[] {
  const env = { ACCEPT_EULA: "Y", PRIVACY_CONSENT: "Y", PYTHONPATH: IN_CONTAINER.world, ...rosEnv(c, hostEnv) };
  const args = [
    "run", "-d", "--name", c.containerName,
    "--gpus", "all",
    "--network", "host", "--ipc", "host", // the protocol's advice for containers on one machine
    "--label", "fw_sim=world",
    "-v", `${worldDir}:${IN_CONTAINER.world}:ro`,
    ...rootMount(root),
  ];
  for (const [vol, path] of Object.entries(CACHE_VOLUMES)) args.push("-v", `${vol}:${path}:rw`);
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  args.push(...c.extraDockerArgs);
  args.push("--entrypoint", `${IN_CONTAINER.isaac}/python.sh`, c.image);
  args.push("-m", "fw_world.main",
    "--port", String(c.controlPort),
    "--name", c.worldName,
    "--dt", String(c.physicsDt),
    "--render-dt", String(c.renderDt),
    "--rtf", String(c.rtf),
    "--cpu-threads", String(c.cpuThreads),
    "--sensor-qos", c.sensorQos,
    "--mode", c.mode,
    "--geo-origin", `${c.geoOrigin.lat},${c.geoOrigin.lon},${c.geoOrigin.alt}`);
  if (c.startPaused) args.push("--paused");
  return args;
}

/** The image runs as isaac-sim (1234) and the cache paths do not exist in it, so a new named volume
 *  is root's: hand them to 1234 first, as root, in a container that only does that. */
export const ISAAC_UID = "1234:1234";
export function prepareArgs(image: string): string[] {
  const args = ["run", "--rm", "-u", "0", "--entrypoint", "chown"];
  for (const [vol, path] of Object.entries(CACHE_VOLUMES)) args.push("-v", `${vol}:${path}:rw`);
  return [...args, image, ISAAC_UID, ...Object.values(CACHE_VOLUMES)];
}

export type ContainerState = "none" | "running" | "exited" | "created" | "paused" | "restarting" | "dead" | "removing";

export interface PullProgress {
  layers: number;
  done: number;
  line: string;
}

/** Follows `docker pull` output (not a TTY: one line per layer event) and counts finished layers. */
export class PullTracker {
  private layers = new Set<string>();
  private finished = new Set<string>();

  feed(line: string): PullProgress {
    const m = /^([0-9a-f]{12}): (.*)$/.exec(line.trim());
    if (m) {
      const [, id, what] = m;
      this.layers.add(id);
      if (/^(Pull complete|Already exists)/.test(what)) this.finished.add(id);
    }
    return { layers: this.layers.size, done: this.finished.size, line: line.trim() };
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class Docker {
  constructor(private readonly bin = "docker") {}

  run(args: string[], onLine?: (line: string) => void, signal?: AbortSignal): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const p = spawn(this.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "", partial = "";
      const lines = (chunk: string) => {
        if (!onLine) return;
        const all = (partial + chunk).split(/\r?\n/);
        partial = all.pop() ?? "";
        all.filter((l) => l.trim()).forEach(onLine);
      };
      p.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; lines(d); });
      p.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; lines(d); });
      const abort = () => p.kill("SIGINT");
      signal?.addEventListener("abort", abort);
      p.on("error", (e) => reject(new Error(`cannot run ${this.bin}: ${e.message}`)));
      p.on("close", (code) => {
        signal?.removeEventListener("abort", abort);
        if (partial.trim() && onLine) onLine(partial);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }

  private async ok(args: string[], what: string): Promise<string> {
    const r = await this.run(args);
    if (r.code !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout.trim();
  }

  async version(): Promise<string> {
    return this.ok(["version", "--format", "{{.Server.Version}}"], "docker is not available");
  }

  async hasGpuRuntime(): Promise<boolean> {
    const r = await this.run(["info", "--format", "{{json .Runtimes}}"]);
    return r.code === 0 && r.stdout.includes("nvidia");
  }

  async imageExists(image: string): Promise<boolean> {
    return (await this.run(["image", "inspect", "--format", "{{.Id}}", image])).code === 0;
  }

  async pull(image: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const t = new PullTracker();
    const r = await this.run(["pull", image], (l) => onProgress(t.feed(l)), signal);
    if (signal?.aborted) throw new Error("pull cancelled");
    if (r.code !== 0) throw new Error(`docker pull ${image}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  }

  async state(name: string): Promise<ContainerState> {
    const r = await this.run(["container", "inspect", "--format", "{{.State.Status}}", name]);
    return r.code === 0 ? (r.stdout.trim() as ContainerState) : "none";
  }

  async start(c: WorldConfig, worldDir: string, root = ""): Promise<string> {
    if ((await this.state(c.containerName)) !== "none") await this.remove(c.containerName);
    await this.ok(prepareArgs(c.image), "preparing the cache volumes");
    return this.ok(runArgs(c, worldDir, process.env, root), "docker run");
  }

  /** The container's bind mounts: host folder -> path in the container. */
  async mounts(name: string): Promise<Map<string, string>> {
    const r = await this.run(["container", "inspect", "--format", "{{json .Mounts}}", name]);
    const out = new Map<string, string>();
    if (r.code !== 0) return out;
    for (const m of JSON.parse(r.stdout || "[]") as { Type: string; Source: string; Destination: string }[]) {
      if (m.Type === "bind") out.set(m.Source, m.Destination);
    }
    return out;
  }

  async stop(name: string, seconds = 10): Promise<void> {
    if ((await this.state(name)) === "running") await this.ok(["stop", "-t", String(seconds), name], "docker stop");
  }

  async remove(name: string): Promise<void> {
    await this.ok(["rm", "-f", name], "docker rm");
  }

  /** Copies a host folder into the container at `containerDir` (under /tmp/fw_sim/robots), replacing
   *  what was there (docker cp: the container need not restart). The copy is made as root (a copy
   *  made before may hold files of another owner), then /tmp/fw_sim, its robots/ and the copy are
   *  given to the container's user: the world runs as that user and writes /tmp/fw_sim/usd. */
  async copyInto(name: string, hostDir: string, containerDir: string): Promise<void> {
    const ids = await this.ok(["exec", name, "sh", "-c", 'echo "$(id -u):$(id -g)"'], "the container's user");
    const owner = ids.trim();
    if (!/^\d+:\d+$/.test(owner)) throw new Error(`the container's user: ${JSON.stringify(ids)}`);
    await this.ok(["exec", "-u", "0", name, "sh", "-c", 'set -e; rm -rf "$1"; mkdir -p "$1"; chown "$2" "$3" "$4"',
      "sh", containerDir, owner, IN_CONTAINER.scratch, IN_CONTAINER.copies], "mkdir in the container");
    await this.ok(["cp", `${hostDir}/.`, `${name}:${containerDir}`], "docker cp");
    await this.ok(["exec", "-u", "0", name, "chown", "-R", owner, containerDir], "chown in the container");
  }

  /** Follows the container's log until it exits or `stop()` is called on the returned process. */
  follow(name: string, onLine: (line: string) => void, since?: string): ChildProcess {
    const args = ["logs", "-f", ...(since ? ["--since", since] : []), name];
    const p = spawn(this.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let partial = "";
    const feed = (d: string) => {
      const all = (partial + d).split(/\r?\n/);
      partial = all.pop() ?? "";
      all.forEach(onLine);
    };
    p.stdout.setEncoding("utf8").on("data", feed);
    p.stderr.setEncoding("utf8").on("data", feed);
    return p;
  }

  async exitInfo(name: string): Promise<string> {
    const r = await this.run(["container", "inspect", "--format", "{{.State.ExitCode}} {{.State.Error}}", name]);
    return r.stdout.trim();
  }
}
