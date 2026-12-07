// Docker-backed Isaac Sim runtime implementing SimulatorRuntime.

import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultAssetsRoot, effectiveAssetsRoot } from "../assets/store";
import {
  bootCrash,
  COLD_START_THREADS,
  Docker,
  IN_CONTAINER,
  PullProgress,
  robotDir,
  rosEnv,
  SHADER_CACHE_VOLUME,
  WorldRun,
} from "../docker";
import { WorldConfig } from "../settings";
import { realPath } from "../shared/paths";
import { AssetScope } from "../shared/types";
import { RuntimeEndpoint, RuntimeInspection, RuntimeStartInfo, SimulatorRuntime } from "./types";

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

const ISAAC_BOOT_TIMEOUT_MS = 10 * 60 * 1000; // first start compiles RTX shaders: minutes

export class DockerIsaacRuntime implements SimulatorRuntime {
  readonly kind = "isaac" as const;
  readonly label = "Isaac Sim (Docker)";
  readonly usesDocker = true;
  readonly requiresRobotsRoot = true;

  constructor(readonly docker = new Docker()) {}

  endpoint(config: WorldConfig): RuntimeEndpoint {
    return { host: "127.0.0.1", port: config.controlPort };
  }

  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
    return `${robotDir(robotName)}/${toPosix(path.relative(hostRobotFolder, hostRobotYaml))}`;
  }

  mapAssetPath(hostPath: string, scope: AssetScope, worldFolder: string, globalAssetsRoot: string): string {
    if (scope === "project") {
      const rel = path.relative(path.resolve(worldFolder), path.resolve(hostPath));
      return `${IN_CONTAINER.scene}/${toPosix(rel)}`;
    }
    const base = effectiveAssetsRoot(globalAssetsRoot);
    const rel = path.relative(path.resolve(base), path.resolve(hostPath));
    return `${IN_CONTAINER.assets}/${toPosix(rel)}`;
  }

  mapSceneFile(relOrAbsPath: string, worldFolder: string): string {
    const abs = path.isAbsolute(relOrAbsPath) ? path.resolve(relOrAbsPath) : path.resolve(worldFolder, relOrAbsPath);
    const rel = path.relative(path.resolve(worldFolder), abs);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return `${IN_CONTAINER.scene}/${toPosix(rel)}`;
    }
    return relOrAbsPath;
  }

  async inspect(config: WorldConfig, myWorldFolder: string): Promise<RuntimeInspection> {
    try {
      await this.docker.version();
    } catch (e) {
      return {
        available: false,
        needsPrepare: false,
        running: false,
        containerState: "none",
        detail: (e as Error).message,
      };
    }
    const [imagePresent, containerState] = await Promise.all([
      this.docker.imageExists(config.image),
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
          detail: `the world of ${of} is running (another window's): stop it to start this one`,
        };
      }
      return { available: true, needsPrepare: !imagePresent, running: true, containerState };
    }
    return { available: true, needsPrepare: !imagePresent, running: false, containerState };
  }

  async checkPrerequisites(_config: WorldConfig): Promise<void> {
    if (!(await this.docker.hasGpuRuntime())) {
      throw new Error("docker has no nvidia runtime: install the NVIDIA Container Toolkit");
    }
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
    let run = config;
    if (!run.assetsRoot && fs.existsSync(defaultAssetsRoot())) {
      run = { ...run, assetsRoot: defaultAssetsRoot() };
    }
    if (config.cpuThreads < COLD_START_THREADS && !(await this.docker.volumeExists(SHADER_CACHE_VOLUME))) {
      run = { ...run, cpuThreads: COLD_START_THREADS };
      onLog(
        `no shader cache yet: this first start compiles the RTX shaders (minutes) on ${COLD_START_THREADS} threads; ` +
          `later starts use fwSim.cpuThreads (${config.cpuThreads})`,
      );
    }
    const since = new Date().toISOString();
    await this.docker.start(run, worldDir, robotsRoot, world);
    const logProcess = this.followLogs(config, onLog, since);
    return {
      detail: "Isaac Sim is booting (the first start compiles shaders: minutes)",
      bootTimeoutMs: ISAAC_BOOT_TIMEOUT_MS,
      logProcess,
      detectBootCrash: async () =>
        (await this.docker.state(config.containerName)) !== "running"
          ? bootCrash(await this.docker.logTail(config.containerName).catch(() => ""))
          : undefined,
    };
  }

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
