// The docker side of the world: pull the Isaac Sim image or build a backend's, run the world server in a container with
// the robots root mounted read-only, stop it, follow its log. Talks to the docker CLI; nothing here
// imports vscode, so the argument building is unit-tested (test/unit.test.ts).

import { ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { ROBOTS_ROOT } from "./shared/constants";
import { RootProblem } from "./shared/errors";
import { createLineSplitter } from "./shared/streams";
import { WorldConfig } from "./settings";

export { RootProblem };

/** Where things live inside the container. */
export const IN_CONTAINER = {
  world: "/fw_sim/world", // the world server's code (the extension's dist/world)
  robots: ROBOTS_ROOT, // the robots root, mounted read-only: /robots/<name> (robotDir)
  assets: "/assets/global", // global asset libraries, mounted read-only
  scene: "/scene", // the world's folder (its world.yaml and what it refers to), read-only
  isaac: "/isaac-sim",
};

/** The container's label that says whose world it is: the world's folder on this machine. */
export const WORLD_LABEL = "fw_sim.world";

/** The world a container is started with: its folder (mounted at /scene) and what the server builds, as JSON
 *  (world_file.ts wire; the server reads it from FW_SIM_WORLD, not an argument: Isaac's python.sh preloads libcarb,
 *  which reads the command line itself and crashed on the JSON there). */
export interface WorldRun {
  folder: string;
  json: string;
}

/** The robots root (fwSim.robotsRoot, one folder per robot, named as its robot.yaml's name) is
 *  mounted read-only at /robots, so a robot under it is at /robots/<name> in the world, the same
 *  path fw mounts the root at (plan D10). A robot folder outside the root is not placed. */
export const robotDir = (robotName: string) => `${IN_CONTAINER.robots}/${robotName}`;

/** docker --mount's value is CSV: a field with a comma or a quote is quoted, quotes doubled. */
function csvField(f: string): string {
  return /[",\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f;
}

/** The read-only bind mount of the robots root at /robots; none without a root. */
export function rootMount(root: string): string[] {
  if (!root) return [];
  return [
    "--mount",
    ["type=bind", `source=${path.resolve(root)}`, `target=${IN_CONTAINER.robots}`, "readonly"].map(csvField).join(","),
  ];
}

/** The read-only bind mount of the global asset libraries folder at /assets/global. */
export function assetsMount(assetsRoot: string): string[] {
  if (!assetsRoot) return [];
  return [
    "--mount",
    ["type=bind", `source=${path.resolve(assetsRoot)}`, `target=${IN_CONTAINER.assets}`, "readonly"]
      .map(csvField)
      .join(","),
  ];
}

/** A start with no shader cache yet compiles the RTX shaders on Kit's worker threads: at least this many then. */
export const COLD_START_THREADS = 8;
/** The volume that holds the shader cache: absent, the start is a cold one. */
export const SHADER_CACHE_VOLUME = "fw_sim_cache_kit";

/** Why a world's container died while booting, from its log, when Isaac crashed on the GPU: undefined otherwise.
 *  Seen on this kind of host (2026-11-28): the NVIDIA driver could not allocate host memory (NV_ERR_NO_MEMORY in
 *  the kernel log, then Xid 32) in Vulkan's start, when the host's memory is fragmented; the next start works. */
export function bootCrash(log: string): string | undefined {
  if (/GPU crash is detected/.test(log)) return "Isaac Sim's renderer crashed on the GPU while starting";
  if (/carb\.crashreporter[^\n]*\[crash\]|exit code 139/.test(log)) return "Isaac Sim crashed while starting";
  return undefined;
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
export function runArgs(
  c: WorldConfig,
  worldDir: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  root = "",
  world?: WorldRun,
): string[] {
  const env: Record<string, string> = {
    ACCEPT_EULA: "Y",
    PRIVACY_CONSENT: "Y",
    PYTHONPATH: IN_CONTAINER.world,
    // no Omniverse Hub (a local cache for omniverse:// assets, which the world never loads): without it omni.client
    // tries to launch one at every start and logs ~40 warnings in the first 11 s
    OMNICLIENT_HUB_MODE: "disabled",
    ...rosEnv(c, hostEnv),
  };
  const args = [
    "run",
    "-d",
    "--name",
    c.containerName,
    "--gpus",
    "all",
    "--network",
    "host",
    "--ipc",
    "host", // the protocol's advice for containers on one machine
    "--label",
    "fw_sim=world",
    ...(world ? ["--label", `${WORLD_LABEL}=${world.folder}`] : []),
    "-v",
    `${worldDir}:${IN_CONTAINER.world}:ro`,
    ...rootMount(root),
    ...assetsMount(c.assetsRoot),
    ...(world
      ? [
          "--mount",
          ["type=bind", `source=${path.resolve(world.folder)}`, `target=${IN_CONTAINER.scene}`, "readonly"]
            .map(csvField)
            .join(","),
        ]
      : []),
  ];
  if (world) env.FW_SIM_WORLD = world.json;
  for (const [vol, path] of Object.entries(CACHE_VOLUMES)) args.push("-v", `${vol}:${path}:rw`);
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  args.push(...c.extraDockerArgs);
  args.push("--entrypoint", `${IN_CONTAINER.isaac}/python.sh`, c.image);
  args.push(
    "-m",
    "fw_world.main",
    "--port",
    String(c.controlPort),
    "--view-port",
    String(c.viewPort),
    "--render-dt",
    String(c.renderDt),
    "--rtf",
    String(c.rtf),
    "--cpu-threads",
    String(c.cpuThreads),
  );
  if (c.startPaused) args.push("--paused");
  return args;
}

/** `docker run` arguments for a lightweight per-backend container (e.g. fw-sim-mujoco:humble, fw-sim-genesis:humble). */
export function backendContainerRunArgs(
  c: WorldConfig,
  image: string,
  worldDir: string,
  opts: {
    gpu?: boolean;
    root?: string;
    world?: WorldRun;
    hostEnv?: NodeJS.ProcessEnv;
    volumes?: Record<string, string>; // named volume -> path in the container
  } = {},
): string[] {
  const env: Record<string, string> = {
    PYTHONPATH: IN_CONTAINER.world,
    ...rosEnv(c, opts.hostEnv ?? process.env),
  };
  delete env.LD_LIBRARY_PATH; // non-Isaac containers use standard /opt/ros/humble libs
  const args = [
    "run",
    "-d",
    "--name",
    c.containerName,
    ...(opts.gpu ? ["--gpus", "all"] : []),
    "--network",
    "host",
    "--ipc",
    "host",
    "--label",
    "fw_sim=world",
    ...(opts.world ? ["--label", `${WORLD_LABEL}=${opts.world.folder}`] : []),
    "-v",
    `${worldDir}:${IN_CONTAINER.world}:ro`,
    ...rootMount(opts.root ?? ""),
    ...assetsMount(c.assetsRoot),
    ...(opts.world
      ? [
          "--mount",
          ["type=bind", `source=${path.resolve(opts.world.folder)}`, `target=${IN_CONTAINER.scene}`, "readonly"]
            .map(csvField)
            .join(","),
        ]
      : []),
  ];
  if (opts.world) env.FW_SIM_WORLD = opts.world.json;
  for (const [vol, p] of Object.entries(opts.volumes ?? {})) args.push("-v", `${vol}:${p}:rw`);
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  args.push(...c.extraDockerArgs);
  args.push(
    image,
    "--port",
    String(c.controlPort),
    "--view-port",
    String(c.viewPort),
    "--render-dt",
    String(c.renderDt),
    "--rtf",
    String(c.rtf),
  );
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

/** Follows `docker build --progress=plain` output and counts the Dockerfile's finished steps ("#7 [3/6] RUN ..."). */
export class BuildTracker {
  private step = 0;
  private steps = 0;

  feed(line: string): PullProgress {
    const m = /^#\d+ \[(?:[\w-]+ )?(\d+)\/(\d+)\]/.exec(line.trim());
    if (m) {
      this.step = Math.max(this.step, Number(m[1]) - 1);
      this.steps = Number(m[2]);
    }
    return { layers: this.steps, done: this.step, line: line.trim() };
  }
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
      let stdout = "";
      let stderr = "";
      const splitter = onLine ? createLineSplitter(onLine, true) : undefined;
      p.stdout.setEncoding("utf8").on("data", (d: string) => {
        stdout += d;
        splitter?.feed(d);
      });
      p.stderr.setEncoding("utf8").on("data", (d: string) => {
        stderr += d;
        splitter?.feed(d);
      });
      const abort = () => p.kill("SIGINT");
      signal?.addEventListener("abort", abort);
      p.on("error", (e) => reject(new Error(`cannot run ${this.bin}: ${e.message}`)));
      p.on("close", (code) => {
        signal?.removeEventListener("abort", abort);
        splitter?.flush();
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

  async volumeExists(name: string): Promise<boolean> {
    return (await this.run(["volume", "inspect", "--format", "{{.Name}}", name])).code === 0;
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

  /** Builds `tag` from `dockerfile` with `context` as the build context. */
  async build(
    tag: string,
    dockerfile: string,
    context: string,
    onLine: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const r = await this.run(["build", "--progress=plain", "-f", dockerfile, "-t", tag, context], onLine, signal);
    if (signal?.aborted) throw new Error("build cancelled");
    if (r.code !== 0) {
      const tail = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ");
      throw new Error(`docker build ${tag}: ${tail}`);
    }
  }

  async state(name: string): Promise<ContainerState> {
    const r = await this.run(["container", "inspect", "--format", "{{.State.Status}}", name]);
    return r.code === 0 ? (r.stdout.trim() as ContainerState) : "none";
  }

  async start(c: WorldConfig, worldDir: string, root = "", world?: WorldRun): Promise<string> {
    if ((await this.state(c.containerName)) !== "none") await this.remove(c.containerName);
    await this.ok(prepareArgs(c.image), "preparing the cache volumes");
    return this.ok(runArgs(c, worldDir, process.env, root, world), "docker run");
  }

  /** Runs a world container from `docker run` arguments, after removing any container of the same name. */
  async runWorld(name: string, args: string[]): Promise<string> {
    if ((await this.state(name)) !== "none") await this.remove(name);
    return this.ok(args, "docker run");
  }

  /** The world's folder a container was started with (its WORLD_LABEL), or "" (none, or started without one). */
  async worldOf(name: string): Promise<string> {
    const r = await this.run(["container", "inspect", "--format", `{{index .Config.Labels "${WORLD_LABEL}"}}`, name]);
    return r.code === 0 ? r.stdout.trim().replace(/^<no value>$/, "") : "";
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

  /** Follows the container's log until it exits or `stop()` is called on the returned process. */
  follow(name: string, onLine: (line: string) => void, since?: string): ChildProcess {
    const args = ["logs", "-f", ...(since ? ["--since", since] : []), name];
    const p = spawn(this.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const splitter = createLineSplitter(onLine);
    p.stdout.setEncoding("utf8").on("data", (d: string) => splitter.feed(d));
    p.stderr.setEncoding("utf8").on("data", (d: string) => splitter.feed(d));
    return p;
  }

  /** The last `lines` lines of the container's log (stdout and stderr). */
  async logTail(name: string, lines = 400): Promise<string> {
    const r = await this.run(["logs", "--tail", String(lines), name]);
    return r.stdout + r.stderr;
  }

  async exitInfo(name: string): Promise<string> {
    const r = await this.run(["container", "inspect", "--format", "{{.State.ExitCode}} {{.State.Error}}", name]);
    return r.stdout.trim();
  }
}
