// Remote runtime: connects to an already-running fw_world server on another host/port.

import { ChildProcess } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import { effectiveAssetsRoot } from "../assets/store";
import { IN_CONTAINER, robotDir, WorldRun } from "../docker";
import { WorldConfig } from "../settings";
import { AssetScope } from "../shared/types";
import { RuntimeEndpoint, RuntimeInspection, RuntimeStartInfo, SimulatorRuntime } from "./types";

function probeTcp(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    s.once("connect", () => {
      clearTimeout(timer);
      done(!(s.localPort === s.remotePort && s.localAddress === s.remoteAddress));
    });
    s.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

export class RemoteRuntime implements SimulatorRuntime {
  readonly kind = "remote" as const;
  readonly label = "Remote Server";
  readonly usesDocker = false;
  readonly requiresRobotsRoot = false;

  endpoint(config: WorldConfig): RuntimeEndpoint {
    return { host: config.remoteHost || "127.0.0.1", port: config.controlPort };
  }

  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
    return `${robotDir(robotName)}/${path.relative(hostRobotFolder, hostRobotYaml)}`;
  }

  mapAssetPath(hostPath: string, scope: AssetScope, worldFolder: string, globalAssetsRoot: string): string {
    const base = scope === "project" ? path.resolve(worldFolder) : path.resolve(effectiveAssetsRoot(globalAssetsRoot));
    const rel = path.relative(base, path.resolve(hostPath)).split(path.sep).join("/");
    return `${scope === "project" ? IN_CONTAINER.scene : IN_CONTAINER.assets}/${rel}`;
  }

  mapSceneFile(relOrAbsPath: string, worldFolder: string): string {
    if (path.isAbsolute(relOrAbsPath)) return relOrAbsPath;
    const rel = path
      .relative(path.resolve(worldFolder), path.resolve(worldFolder, relOrAbsPath))
      .split(path.sep)
      .join("/");
    return `${IN_CONTAINER.scene}/${rel}`;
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
