// Docker-backed runtimes implementing SimulatorRuntime: Isaac Sim (a pulled NVIDIA image) and MuJoCo / Genesis
// (an image built here from the extension's Dockerfile). Every world container carries ROS 2 Humble, so the
// world is on the same DDS graph as the fw launches without ROS on the host.

import { type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultAssetsRoot, effectiveAssetsRoot } from "../assets/store";
import { defaultOmniPerceptionDir } from "../omniperception";
import { backendContainerRunArgs, bootCrash, BuildTracker, COLD_START_THREADS, Docker, rosEnv } from "../docker";
import { type WorldConfig } from "../settings";
import { GENESIS_BOOT_TIMEOUT_MS, IN_CONTAINER } from "../shared/constants";
import { errorMessage } from "../shared/format";
import { mapContainerAssetPath, mapContainerRobotYaml, mapContainerSceneFile, realPath } from "../shared/paths";
import { type AssetScope, type PullProgress, type WorldRun } from "../shared/types";
import { type LocalBackendKind } from "./env_manager";
import { type RuntimeEndpoint, type RuntimeInspection, type RuntimeStartInfo, type SimulatorRuntime } from "./types";

const ISAAC_BOOT_TIMEOUT_MS = 10 * 60 * 1000; // first start compiles RTX shaders: minutes
const MUJOCO_BOOT_TIMEOUT_MS = 60_000;

/** The global assets root to mount: the setting, else the default folder when it exists. */
function withAssetsRoot(c: WorldConfig): WorldConfig {
  return !c.assetsRoot && fs.existsSync(defaultAssetsRoot()) ? { ...c, assetsRoot: defaultAssetsRoot() } : c;
}

/** Ensures the shared host OmniPerception cache directory exists so bind-mounting it `:ro` into containers also
 *  exposes scan tables downloaded later (e.g. when a Livox robot is added while paused). */
function ensureHostOmniPerceptionDir(): string {
  const dir = defaultOmniPerceptionDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return fs.existsSync(dir) ? dir : "";
  }
}

/** What every world container shares: the paths it sees (/robots, /scene, /assets/global), one container per
 *  fwSim.containerName labelled with its world's folder, its log. */
abstract class DockerWorldRuntime implements SimulatorRuntime {
  abstract readonly kind: SimulatorRuntime["kind"];
  abstract readonly label: string;
  abstract readonly prepareVerb: "pull" | "build";
  readonly usesDocker = true;
  readonly requiresRobotsRoot = true;

  constructor(readonly docker = new Docker()) {}

  /** The image the world runs in. */
  abstract image(config: WorldConfig, worldDir?: string): string;

  endpoint(config: WorldConfig): RuntimeEndpoint {
    return { host: "127.0.0.1", port: config.controlPort };
  }

  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
    return mapContainerRobotYaml(robotName, hostRobotYaml, hostRobotFolder);
  }

  mapAssetPath(hostPath: string, scope: AssetScope, worldFolder: string, globalAssetsRoot: string): string {
    return mapContainerAssetPath(hostPath, scope, worldFolder, effectiveAssetsRoot(globalAssetsRoot));
  }

  mapSceneFile(relOrAbsPath: string, worldFolder: string): string {
    return mapContainerSceneFile(relOrAbsPath, worldFolder);
  }

  async inspect(config: WorldConfig, myWorldFolder: string, worldDir = ""): Promise<RuntimeInspection> {
    try {
      await this.docker.version();
    } catch (e) {
      return {
        available: false,
        needsPrepare: false,
        running: false,
        containerState: "none",
        detail: errorMessage(e),
      };
    }
    const [imagePresent, containerState] = await Promise.all([
      this.docker.imageExists(this.image(config, worldDir)),
      this.docker.state(config.containerName),
    ]);
    if (containerState === "running") {
      const of = await this.docker.worldOf(config.containerName);
      if (of && realPath(of) !== realPath(myWorldFolder)) {
        return {
          available: true,
          needsPrepare: !imagePresent,
          running: false,
          containerState,
          elsewhereFolder: of,
          detail: `the world of ${of} is running (started from another window, which may be closed): stop it to start this one`,
        };
      }
      return { available: true, needsPrepare: !imagePresent, running: true, containerState };
    }
    return { available: true, needsPrepare: !imagePresent, running: false, containerState };
  }

  abstract checkPrerequisites(config: WorldConfig): Promise<void>;

  abstract start(
    config: WorldConfig,
    worldDir: string,
    robotsRoot: string,
    world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo>;

  async stop(config: WorldConfig): Promise<void> {
    await this.docker.stop(config.containerName, 15);
  }

  async isRunning(config: WorldConfig): Promise<boolean> {
    return (await this.docker.state(config.containerName)) === "running";
  }

  followLogs(config: WorldConfig, onLine: (line: string) => void, since?: string): ChildProcess {
    return this.docker.follow(config.containerName, onLine, since);
  }

  async mountedRobotsRoot(config: WorldConfig): Promise<string | undefined> {
    const m = await this.docker.mounts(config.containerName);
    return [...m].find(([, d]) => d === IN_CONTAINER.robots)?.[0];
  }

  async exitInfo(config: WorldConfig): Promise<string> {
    return this.docker.exitInfo(config.containerName);
  }
}

export class DockerIsaacRuntime extends DockerWorldRuntime {
  readonly kind = "isaac" as const;
  readonly label = "Isaac Sim (Docker)";
  readonly prepareVerb = "pull" as const;

  image(config: WorldConfig): string {
    return config.image;
  }

  async checkPrerequisites(_config: WorldConfig): Promise<void> {
    if (!(await this.docker.hasGpuRuntime())) {
      throw new Error("docker has no nvidia runtime: install the NVIDIA Container Toolkit");
    }
  }

  async shadersPending(config: WorldConfig): Promise<boolean> {
    return !(await this.docker.shadersDone(config.image));
  }

  async noteShadersDone(config: WorldConfig): Promise<void> {
    await this.docker.noteShadersDone(config.image);
  }

  async prepare(config: WorldConfig, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    await this.docker.pull(config.image, onProgress, signal);
  }

  async start(
    config: WorldConfig,
    worldDir: string,
    robotsRoot: string,
    world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo> {
    const env = rosEnv(config);
    onLog(
      `starting ${config.containerName} from ${config.image} (ROS_DOMAIN_ID=${env.ROS_DOMAIN_ID}, ${env.RMW_IMPLEMENTATION})`,
    );
    let run = withAssetsRoot(config);
    if (config.cpuThreads < COLD_START_THREADS && (await this.shadersPending(config))) {
      run = { ...run, cpuThreads: COLD_START_THREADS };
      onLog(
        `the RTX shaders are not compiled yet: this start compiles them (minutes) on ${COLD_START_THREADS} threads; ` +
          `later starts use fwSim.cpuThreads (${config.cpuThreads})`,
      );
    }
    const since = new Date().toISOString();
    await this.docker.start(run, worldDir, robotsRoot, world, ensureHostOmniPerceptionDir());
    const logProcess = this.followLogs(config, onLog, since);
    return {
      detail: "Isaac Sim is booting",
      bootTimeoutMs: ISAAC_BOOT_TIMEOUT_MS,
      logProcess,
      detectBootCrash: async () =>
        (await this.docker.state(config.containerName)) !== "running"
          ? bootCrash(await this.docker.logTail(config.containerName).catch(() => ""))
          : undefined,
    };
  }
}

/** Where the backend images' Dockerfiles are: dist/docker, next to the world server's code (dist/world). */
export function dockerfileOf(kind: DockerBackendKind, worldDir: string): string {
  return path.join(worldDir, "..", "docker", `Dockerfile.${kind}`);
}

export type DockerBackendKind = Exclude<LocalBackendKind, "mock">;

/** The image a backend runs in: fw-sim-<kind>:humble-<hash of its Dockerfile and requirements>, so a change to
 *  either asks for a new build, and an extension update with the same ones keeps the image. */
export function backendImage(kind: DockerBackendKind, worldDir: string): string {
  const h = createHash("sha256");
  for (const f of [
    dockerfileOf(kind, worldDir),
    path.join(worldDir, "requirements", "base.txt"),
    path.join(worldDir, "requirements", `${kind}.txt`),
  ]) {
    h.update(fs.existsSync(f) ? fs.readFileSync(f) : "");
  }
  return `fw-sim-${kind}:humble-${h.digest("hex").slice(0, 12)}`;
}

/** MuJoCo (CPU, software rendering) or Genesis (CUDA) in an image built from the extension's Dockerfile, with
 *  ROS 2 Humble in it. The world server's code is mounted from the extension, as for Isaac. */
export class DockerBackendRuntime extends DockerWorldRuntime {
  readonly prepareVerb = "build" as const;

  constructor(
    readonly kind: DockerBackendKind,
    docker = new Docker(),
  ) {
    super(docker);
  }

  get label(): string {
    return this.kind === "genesis" ? "Genesis (Docker)" : "MuJoCo (Docker)";
  }

  image(_config: WorldConfig, worldDir = ""): string {
    return backendImage(this.kind, worldDir);
  }

  async checkPrerequisites(_config: WorldConfig): Promise<void> {
    await this.docker.version();
    if (this.kind === "genesis" && !(await this.docker.hasGpuRuntime())) {
      throw new Error("docker has no nvidia runtime (Genesis needs CUDA): install the NVIDIA Container Toolkit");
    }
  }

  async prepare(
    config: WorldConfig,
    onProgress: (p: PullProgress) => void,
    signal?: AbortSignal,
    worldDir = "",
  ): Promise<void> {
    if (!worldDir) throw new Error("worldDir is required to build the image");
    const t = new BuildTracker();
    await this.docker.build(
      this.image(config, worldDir),
      dockerfileOf(this.kind, worldDir),
      worldDir,
      (l) => onProgress(t.feed(l)),
      signal,
    );
  }

  async start(
    config: WorldConfig,
    worldDir: string,
    robotsRoot: string,
    world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo> {
    const image = this.image(config, worldDir);
    const env = rosEnv(config);
    // MuJoCo works on CPU (OSMesa), but renders ~16x faster with GPU EGL when the host has nvidia-container-toolkit
    const useGpu = this.kind === "genesis" || (await this.docker.hasGpuRuntime());
    const extraEnv =
      this.kind === "mujoco" && useGpu ? { NVIDIA_DRIVER_CAPABILITIES: "all", MUJOCO_GL: "egl" } : undefined;
    const glNote = this.kind === "mujoco" ? `, ${useGpu ? "GPU EGL" : "CPU OSMesa"}` : "";
    onLog(
      `starting ${config.containerName} from ${image} (ROS_DOMAIN_ID=${env.ROS_DOMAIN_ID}, ${env.RMW_IMPLEMENTATION}${glNote})`,
    );
    const since = new Date().toISOString();
    await this.docker.runWorld(
      config.containerName,
      backendContainerRunArgs(withAssetsRoot(config), image, worldDir, {
        gpu: useGpu,
        root: robotsRoot,
        world,
        omniPerceptionDir: ensureHostOmniPerceptionDir(),
        extraEnv,
        volumes: this.kind === "genesis" ? { fw_sim_cache_genesis: "/root/.cache" } : {},
      }),
    );
    return {
      detail:
        this.kind === "genesis"
          ? `${this.label} is starting (first launch compiles GPU kernels: ~1-2 min)…`
          : `${this.label} is starting…`,
      bootTimeoutMs: this.kind === "genesis" ? GENESIS_BOOT_TIMEOUT_MS : MUJOCO_BOOT_TIMEOUT_MS,
      logProcess: this.followLogs(config, onLog, since),
    };
  }
}
