// SimulatorRuntime abstraction: decouples WorldController from Docker / Isaac Sim.
// Nothing here imports vscode so every runtime can be unit-tested in plain Node.

import { type ChildProcess } from "node:child_process";
import { type WorldConfig } from "../settings";
import {
  type AssetScope,
  type BackendKind,
  type ContainerState,
  type PullProgress,
  type WorldRun,
} from "../shared/types";

export interface RuntimeEndpoint {
  host: string;
  port: number;
}

export interface RuntimeInspection {
  available: boolean;
  needsPrepare: boolean;
  running: boolean;
  containerState: ContainerState;
  elsewhereFolder?: string;
  detail?: string;
}

export interface RuntimeStartInfo {
  detail: string;
  bootTimeoutMs: number;
  logProcess?: ChildProcess;
  detectBootCrash?: () => Promise<string | undefined>;
}

export interface SimulatorRuntime {
  readonly kind: BackendKind;
  readonly label: string;
  readonly usesDocker: boolean;
  readonly requiresRobotsRoot: boolean;

  /** Docker runtimes: how prepare() gets the image (pull it, or build it here). */
  readonly prepareVerb?: "pull" | "build";

  /** Docker runtimes: the image the world runs in. `worldDir` is the world server's code (dist/world). */
  image?(config: WorldConfig, worldDir?: string): string;

  endpoint(config: WorldConfig): RuntimeEndpoint;

  /** Maps a host robot.yaml path to the path the backend process can open. */
  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string;

  /** Maps a resolved asset model file (from project or global scope) to a path the backend process can open. */
  mapAssetPath(hostPath: string, scope: AssetScope, worldFolder: string, globalAssetsRoot: string): string;

  /** Maps a `file:` path from world.yaml (relative to worldFolder or absolute) to a path the backend can open. */
  mapSceneFile(relOrAbsPath: string, worldFolder: string): string;

  inspect(config: WorldConfig, myWorldFolder: string, worldDir?: string): Promise<RuntimeInspection>;

  checkPrerequisites(config: WorldConfig): Promise<void>;

  prepare?(
    config: WorldConfig,
    onProgress: (p: PullProgress) => void,
    signal?: AbortSignal,
    worldDir?: string,
  ): Promise<void>;

  start(
    config: WorldConfig,
    worldDir: string,
    robotsRoot: string,
    world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo>;

  stop(config: WorldConfig): Promise<void>;

  isRunning(config: WorldConfig): Promise<boolean>;

  followLogs(config: WorldConfig, onLine: (line: string) => void, since?: string): ChildProcess | undefined;

  /** Returns the host robots root currently mounted/active in the running world, if applicable. */
  mountedRobotsRoot(config: WorldConfig): Promise<string | undefined>;

  /** Whether the first pictures have shaders to compile: minutes in which the world answers nothing. */
  shadersPending?(config: WorldConfig): Promise<boolean>;

  /** Pictures came: the shaders are compiled, and later starts need not wait for them. */
  noteShadersDone?(config: WorldConfig): Promise<void>;

  exitInfo?(config: WorldConfig): Promise<string>;

  dispose?(): void;
}
