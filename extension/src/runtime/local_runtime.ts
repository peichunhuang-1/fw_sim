// Local Python process runtime: runs `python -m fw_world --backend <mock|genesis|mujoco>` without Docker.
// Automatically resolves isolated per-backend virtualenvs (~/.local/share/fw_sim/envs/<backend>)
// and supports one-click `prepare()` installation from bundled `world/requirements/<backend>.txt`.

import { ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PullProgress, WorldRun } from "../docker";
import { WorldConfig } from "../settings";
import { createLineSplitter } from "../shared/streams";
import { AssetScope, BackendKind } from "../shared/types";
import {
  checkBackendImports,
  defaultEnvsRoot,
  installBackendEnv,
  LocalBackendKind,
  managedPythonPath,
} from "./env_manager";
import { RuntimeEndpoint, RuntimeInspection, RuntimeStartInfo, SimulatorRuntime } from "./types";

const LOCAL_BOOT_TIMEOUT_MS = 60_000;
const GENESIS_BOOT_TIMEOUT_MS = 5 * 60_000; // first launch compiles Metal/CUDA kernels (~1-2 min)

export function resolvePythonBin(
  config: WorldConfig,
  worldDir: string,
  backend?: LocalBackendKind,
  envsRoot = defaultEnvsRoot(),
): string {
  if (config.pythonPath) return config.pythonPath;
  if (backend) {
    const managed = managedPythonPath(backend, envsRoot);
    if (fs.existsSync(managed)) return managed;
  }
  const repoVenv = path.resolve(worldDir, "..", ".venv", "bin", "python");
  if (fs.existsSync(repoVenv)) return repoVenv;
  const extVenv = path.resolve(worldDir, "..", "..", ".venv", "bin", "python");
  if (fs.existsSync(extVenv)) return extVenv;
  return "python3";
}

export function localProcessArgs(config: WorldConfig, backend: BackendKind, noRos = false): string[] {
  const args = [
    "-m",
    "fw_world",
    "--backend",
    backend,
    "--host",
    "127.0.0.1",
    "--port",
    String(config.controlPort),
    "--view-port",
    String(config.viewPort),
    "--render-dt",
    String(config.renderDt),
    "--rtf",
    String(config.rtf),
  ];
  if (config.startPaused) args.push("--paused");
  if (noRos) args.push("--no-ros");
  return args;
}

export class LocalProcessRuntime implements SimulatorRuntime {
  readonly usesDocker = false;
  readonly requiresRobotsRoot = true;
  private proc: ChildProcess | undefined;
  private lastExit = "";
  private activeRobotsRoot: string | undefined;

  constructor(
    readonly kind: LocalBackendKind,
    private readonly noRos = false,
  ) {}

  get label(): string {
    const names: Record<LocalBackendKind, string> = {
      genesis: "Genesis (Local Python)",
      mujoco: "MuJoCo (Local Python)",
      mock: "Mock (Local Headless)",
    };
    return names[this.kind];
  }

  endpoint(config: WorldConfig): RuntimeEndpoint {
    return { host: "127.0.0.1", port: config.controlPort };
  }

  mapRobotYaml(_robotName: string, hostRobotYaml: string, _hostRobotFolder: string): string {
    return path.resolve(hostRobotYaml);
  }

  mapAssetPath(hostPath: string, _scope: AssetScope, _worldFolder: string, _globalAssetsRoot: string): string {
    return path.resolve(hostPath);
  }

  mapSceneFile(relOrAbsPath: string, worldFolder: string): string {
    return path.isAbsolute(relOrAbsPath) ? path.resolve(relOrAbsPath) : path.resolve(worldFolder, relOrAbsPath);
  }

  async inspect(config: WorldConfig, _myWorldFolder: string, worldDir = ""): Promise<RuntimeInspection> {
    const running = this.alive();
    if (running) {
      return { available: true, needsPrepare: false, running: true, containerState: "running" };
    }
    const python = resolvePythonBin(config, worldDir, this.kind);
    const check = await checkBackendImports(python, this.kind);
    if (!check.ok) {
      return {
        available: true,
        needsPrepare: true,
        running: false,
        containerState: "none",
        detail: `${this.label}: missing ${check.missing.join(", ")} in ${python} (click Prepare / Install)`,
      };
    }
    return { available: true, needsPrepare: false, running: false, containerState: "none" };
  }

  async checkPrerequisites(_config: WorldConfig): Promise<void> {
    // Package availability is verified in inspect()/prepare() before launch.
  }

  async prepare(
    _config: WorldConfig,
    onProgress: (p: PullProgress) => void,
    signal?: AbortSignal,
    worldDir = "",
  ): Promise<void> {
    if (!worldDir) throw new Error("worldDir is required to locate backend requirements files");
    await installBackendEnv(this.kind, worldDir, onProgress, signal);
  }

  async start(
    config: WorldConfig,
    worldDir: string,
    robotsRoot: string,
    world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo> {
    await this.stop(config);
    const python = resolvePythonBin(config, worldDir, this.kind);
    const args = localProcessArgs(config, this.kind, this.noRos);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NO_COLOR: "1",
      ...config.env,
      PYTHONPATH: process.env.PYTHONPATH ? `${worldDir}${path.delimiter}${process.env.PYTHONPATH}` : worldDir,
      FW_SIM_WORLD: world.json,
    };
    if (config.rosDomainId !== null) env.ROS_DOMAIN_ID = String(config.rosDomainId);
    if (config.rmw) env.RMW_IMPLEMENTATION = config.rmw;
    if (config.discoveryServer) env.ROS_DISCOVERY_SERVER = config.discoveryServer;

    this.lastExit = "";
    this.activeRobotsRoot = robotsRoot || undefined;
    onLog(`starting local ${this.kind} server: ${python} ${args.join(" ")}`);
    const proc = spawn(python, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;

    const stdoutSplitter = createLineSplitter(onLog);
    const stderrSplitter = createLineSplitter(onLog);
    proc.stdout?.setEncoding("utf8").on("data", (d: string) => stdoutSplitter.feed(d));
    proc.stderr?.setEncoding("utf8").on("data", (d: string) => stderrSplitter.feed(d));
    proc.on("error", (err) => {
      this.lastExit = err.message;
      onLog(`local ${this.kind} process error: ${err.message}`);
    });
    proc.on("close", (code, sig) => {
      stdoutSplitter.flush();
      stderrSplitter.flush();
      this.lastExit = sig ? `signal ${sig}` : `exit code ${code ?? 1}`;
      if (this.proc === proc) this.proc = undefined;
    });

    return {
      detail:
        this.kind === "genesis"
          ? `${this.label} is starting (first launch compiles GPU kernels: ~1-2 min)…`
          : `${this.label} is starting…`,
      bootTimeoutMs: this.kind === "genesis" ? GENESIS_BOOT_TIMEOUT_MS : LOCAL_BOOT_TIMEOUT_MS,
      logProcess: proc,
    };
  }

  async stop(_config: WorldConfig): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.activeRobotsRoot = undefined;
    if (!proc || proc.exitCode !== null || proc.killed) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, 3000);
      proc.once("close", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private alive(): boolean {
    return !!this.proc && this.proc.exitCode === null && !this.proc.killed;
  }

  async isRunning(_config: WorldConfig): Promise<boolean> {
    return this.alive();
  }

  followLogs(_config: WorldConfig, _onLine: (line: string) => void, _since?: string): ChildProcess | undefined {
    return this.proc;
  }

  async mountedRobotsRoot(config: WorldConfig): Promise<string | undefined> {
    return this.activeRobotsRoot ?? (config.robotsRoot || undefined);
  }

  async exitInfo(_config: WorldConfig): Promise<string> {
    return this.lastExit;
  }

  dispose(): void {
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.proc = undefined;
  }
}
