// Remote runtime: connects to an already-running fw_world server on another host/port.

import { type ChildProcess } from "node:child_process";
import { effectiveAssetsRoot } from "../assets/store";
import { type WorldConfig } from "../settings";
import { probeTcp } from "../shared/net";
import { mapContainerAssetPath, mapContainerRobotYaml, mapContainerSceneFile } from "../shared/paths";
import { type AssetScope, type WorldRun } from "../shared/types";
import { type RuntimeEndpoint, type RuntimeInspection, type RuntimeStartInfo, type SimulatorRuntime } from "./types";

export class RemoteRuntime implements SimulatorRuntime {
  readonly kind = "remote" as const;
  readonly label = "Remote Server";
  readonly usesDocker = false;
  readonly requiresRobotsRoot = false;

  endpoint(config: WorldConfig): RuntimeEndpoint {
    return { host: config.remoteHost || "127.0.0.1", port: config.controlPort };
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

  async inspect(config: WorldConfig, _myWorldFolder: string): Promise<RuntimeInspection> {
    const ep = this.endpoint(config);
    const reachable = await probeTcp(ep.host, ep.port);
    return {
      available: true,
      needsPrepare: false,
      running: reachable,
      containerState: reachable ? "running" : "none",
      detail: reachable ? undefined : `remote server not reachable at ${ep.host}:${ep.port}`,
    };
  }

  async checkPrerequisites(config: WorldConfig): Promise<void> {
    if (!config.remoteHost.trim()) {
      throw new Error("fwSim.remoteHost must be set when using the remote backend");
    }
  }

  async start(
    config: WorldConfig,
    _worldDir: string,
    _robotsRoot: string,
    _world: WorldRun,
    onLog: (line: string) => void,
  ): Promise<RuntimeStartInfo> {
    const ep = this.endpoint(config);
    onLog(`connecting to remote fw_sim server at ${ep.host}:${ep.port}`);
    return {
      detail: `connecting to remote server ${ep.host}:${ep.port}`,
      bootTimeoutMs: 15_000,
    };
  }

  async stop(_config: WorldConfig): Promise<void> {
    // Remote server lifecycle is managed externally; stopping only disconnects the client.
  }

  async isRunning(config: WorldConfig): Promise<boolean> {
    const ep = this.endpoint(config);
    return probeTcp(ep.host, ep.port);
  }

  followLogs(_config: WorldConfig, _onLine: (line: string) => void, _since?: string): ChildProcess | undefined {
    return undefined;
  }

  async mountedRobotsRoot(_config: WorldConfig): Promise<string | undefined> {
    return undefined;
  }
}
