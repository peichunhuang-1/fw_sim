// Owns the world's lifecycle as the extension sees it: delegates runtime management to SimulatorRuntime
// (Docker Isaac Sim, Local Python Genesis/MuJoCo/Mock, or Remote Server) and talks Control Protocol v2 over TCP.

import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { resolveAsset } from "./assets/store";
import { readConfig } from "./config";
import { ContainerState, Docker } from "./docker";
import { checkRobotFolder, checkRoot } from "./robot_root";
import { loadRobotFolder } from "./robot_yaml";
import { createRuntime } from "./runtime/registry";
import { SessionRegistry } from "./runtime/session_registry";
import { SimulatorRuntime } from "./runtime/types";
import { configProblems, WorldConfig } from "./settings";
import { WorldProblem } from "./shared/errors";
import { stripAnsi } from "./shared/streams";
import { BackendCapabilities, BackendKind, DEFAULT_CAPABILITIES, World, WorldIR } from "./shared/types";
import { InstanceSummary, Participants, WorldClient, WorldEvent, WorldStatus } from "./world_client";
import { loadWorld, locateWorld, wire, worldKey } from "./world_file";

export { checkRoot } from "./robot_root";
export { WorldProblem };

/** "elsewhere": the world running on this machine is another folder's (another window's): one world at a time. */
export type Phase =
  "unknown" | "no-image" | "pulling" | "stopped" | "starting" | "running" | "stopping" | "failed" | "elsewhere";

export interface ControllerState {
  phase: Phase;
  detail?: string; // what is going on, or why it failed
  backend: BackendKind;
  backendLabel: string;
  usesDocker: boolean;
  capabilities: BackendCapabilities;
  image: string;
  imagePresent: boolean;
  container: ContainerState;
  status?: WorldStatus;
  world?: Record<string, unknown>;
  instances: InstanceSummary[];
  participants: Participants;
  config: WorldConfig;
  worldFile?: string; // this window's world.yaml
  worldProblem?: string; // why it has none
  worldCandidates: string[]; // the world.yaml files of its folders
  started?: World; // the world as it was when the world started (what a running world was built from)
  applied?: string; // worldKey of what the running world has: world.yaml as it started, or as last applied
  worldChanged: boolean; // world.yaml changed while the world ran: applied at the next pause
}

export class WorldController extends EventEmitter {
  readonly docker = new Docker();
  readonly sessions = new SessionRegistry();
  private runtime: SimulatorRuntime;
  private client: WorldClient | undefined;
  private logProc: ChildProcess | undefined;
  private stopping = false;
  state: ControllerState;

  /** world.yaml picked when several of the window's folders have one (for this session) */
  chosen: string | undefined;

  constructor(
    private readonly worldDir: string,
    private readonly out: vscode.OutputChannel,
    private readonly folders: () => string[] = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    runtimeOverride?: SimulatorRuntime,
  ) {
    super();
    const config = readConfig();
    this.runtime = runtimeOverride ?? createRuntime(config.backend, this.docker);
    this.state = {
      phase: "unknown",
      backend: this.runtime.kind,
      backendLabel: this.runtime.label,
      usesDocker: this.runtime.usesDocker,
      capabilities: DEFAULT_CAPABILITIES,
      image: this.runtime.image?.(config, worldDir) ?? config.image,
      imagePresent: false,
      container: "none",
      config,
      instances: [],
      participants: { launches: [], refused: [] },
      worldCandidates: [],
      worldChanged: false,
    };
  }

  get activeRuntime(): SimulatorRuntime {
    return this.runtime;
  }

  get capabilities(): BackendCapabilities {
    return this.state.status?.capabilities ?? this.state.capabilities;
  }

  private syncRuntime(config: WorldConfig): SimulatorRuntime {
    if (this.runtime.kind !== config.backend) {
      this.runtime.dispose?.();
      this.runtime = createRuntime(config.backend, this.docker);
    }
    return this.runtime;
  }

  /** Maps a host robot.yaml path to the path readable by the active simulator runtime. */
  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
    return this.runtime.mapRobotYaml(robotName, hostRobotYaml, hostRobotFolder);
  }

  /** Compiles a World into a WorldIR with robot, asset, and file paths mapped for the active runtime. */
  compileWorldIR(world: World, robotsRoot: string, assetsRoot = this.state.config.assetsRoot): WorldIR {
    return wire(
      world,
      (name) => {
        const folder = path.join(robotsRoot, name);
        const file = path.join(folder, "robot.yaml");
        return this.mapRobotYaml(name, file, folder);
      },
      (ref) => {
        const resolved = resolveAsset(ref, world.folder, assetsRoot);
        return {
          file: this.runtime.mapAssetPath(resolved.modelPath, resolved.scope, world.folder, assetsRoot),
          collision: resolved.manifest.collision,
          static: resolved.manifest.static,
          mass: resolved.manifest.mass,
        };
      },
      (relOrAbs) => this.runtime.mapSceneFile(relOrAbs, world.folder),
    ) as unknown as WorldIR;
  }

  /** Looks for this window's world (world.yaml at the root of one of its folders). */
  locate(): string | undefined {
    const r = locateWorld(this.folders(), this.chosen);
    const s = this.state;
    // only on a change: the views ask for the world while they list, and a change makes them list again
    if (
      s.worldFile !== r.file ||
      s.worldProblem !== r.problem ||
      JSON.stringify(s.worldCandidates) !== JSON.stringify(r.candidates)
    ) {
      this.set({ worldFile: r.file, worldProblem: r.problem, worldCandidates: r.candidates });
    }
    return r.file;
  }

  /** This window's world.yaml; a WorldProblem when it has none (or several, none picked). */
  worldFile(): string {
    const f = this.locate();
    if (!f) throw new WorldProblem(this.state.worldProblem ?? "no world", this.state.worldCandidates);
    return f;
  }

  noteWorldChanged(changed: boolean) {
    this.set({ worldChanged: changed });
  }

  /** The running world has `w` now (world.yaml applied at a pause). */
  noteApplied(w: World) {
    this.set({ applied: worldKey(w), worldChanged: false });
  }

  private set(patch: Partial<ControllerState>) {
    this.state = { ...this.state, ...patch };
    this.emit("change", this.state);
  }

  log(text: string) {
    this.out.appendLine(stripAnsi(text));
  }

  /** Inspects the active runtime: availability, image/process state; attaches if already running. */
  async refresh(): Promise<void> {
    const config = readConfig();
    const rt = this.syncRuntime(config);
    this.set({
      config,
      backend: rt.kind,
      backendLabel: rt.label,
      usesDocker: rt.usesDocker,
      image: rt.image?.(config, this.worldDir) ?? config.image,
    });
    this.locate();
    const mine = this.state.worldFile ? path.dirname(this.state.worldFile) : "";
    const info = await rt.inspect(config, mine, this.worldDir);
    if (!info.available) {
      this.set({ phase: "failed", detail: info.detail, imagePresent: false, container: info.containerState });
      return;
    }
    this.set({ imagePresent: !info.needsPrepare, container: info.containerState });
    if (!info.running) this.set({ instances: [], participants: { launches: [], refused: [] } });
    if (["pulling", "starting", "stopping"].includes(this.state.phase)) return;
    if (info.elsewhereFolder) {
      this.client?.close();
      this.client = undefined;
      this.set({
        phase: "elsewhere",
        status: undefined,
        instances: [],
        participants: { launches: [], refused: [] },
        detail: info.detail,
      });
      return;
    }
    if (info.running) {
      if (!this.client?.connected) await this.attach(30_000);
      return;
    }
    this.set({
      phase: info.needsPrepare ? "no-image" : "stopped",
      detail: info.detail,
      status: undefined,
    });
  }

  async pull(): Promise<void> {
    const config = readConfig();
    const rt = this.syncRuntime(config);
    if (!rt.prepare) {
      this.log(`${rt.label} does not require environment preparation.`);
      return;
    }
    const image = rt.image?.(config, this.worldDir) ?? config.image;
    const building = rt.prepareVerb === "build";
    const actionLabel = rt.usesDocker
      ? `${building ? "Building" : "Pulling"} ${image}`
      : `Installing ${rt.label} environment`;
    this.set({ phase: "pulling", detail: actionLabel });
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: actionLabel, cancellable: true },
        async (progress, token) => {
          const ac = new AbortController();
          token.onCancellationRequested(() => ac.abort());
          let last = 0;
          await rt.prepare!(
            config,
            (p) => {
              this.log(p.line);
              if (p.layers) {
                const pct = Math.floor((100 * p.done) / p.layers);
                progress.report({
                  increment: pct - last,
                  message: rt.usesDocker ? `${p.done}/${p.layers} ${building ? "steps" : "layers"}` : p.line,
                });
                last = pct;
              }
            },
            ac.signal,
            this.worldDir,
          );
        },
      );
      this.log(rt.usesDocker ? `${building ? "built" : "pulled"} ${image}` : `prepared ${rt.label} environment`);
    } catch (e) {
      this.set({ phase: "failed", detail: (e as Error).message });
      throw e;
    } finally {
      if (this.state.phase === "pulling") this.set({ phase: "unknown" });
      await this.refresh();
    }
  }

  async start(): Promise<void> {
    const config = readConfig();
    const problems = configProblems(config);
    if (problems.length) throw new Error(problems.join("; "));
    const rt = this.syncRuntime(config);
    await rt.checkPrerequisites(config);
    if (rt.prepare) {
      const info = await rt.inspect(config, "", this.worldDir);
      if (info.needsPrepare) {
        const building = rt.prepareVerb === "build";
        const prompt = rt.usesDocker
          ? building
            ? `The ${rt.label} image is not built yet (the first build takes a few minutes).`
            : `The image ${config.image} is not here yet.`
          : `The ${rt.label} environment is not installed yet (${info.detail ?? "missing packages"}).`;
        const btn = rt.usesDocker ? (building ? "Build it" : "Pull it") : "Install it";
        const pick = await vscode.window.showWarningMessage(prompt, btn);
        if (pick !== btn) return;
        await this.pull();
      }
    }
    const world = loadWorld(this.worldFile());
    if (config.renderDt && config.renderDt < world.physicsDt) {
      throw new Error(
        `fwSim.renderDt (${config.renderDt} s) must be 0 (on demand) or at least the world's physics_dt (${world.physicsDt} s)`,
      );
    }
    if (rt.requiresRobotsRoot) {
      checkRoot(config.robotsRoot);
      for (const [ns, r] of Object.entries(world.robots)) {
        const folder = path.join(config.robotsRoot, r.robot);
        if (!fs.existsSync(path.join(folder, "robot.yaml"))) {
          throw new Error(
            `${world.file}: ${ns} is a ${r.robot}, but the robots root ${config.robotsRoot} has no ${r.robot}/robot.yaml`,
          );
        }
        checkRobotFolder(loadRobotFolder(folder), folder, config.robotsRoot);
      }
    }
    const worldIR = this.compileWorldIR(world, config.robotsRoot, config.assetsRoot);
    const runWorld = { folder: world.folder, json: JSON.stringify(worldIR) };
    this.set({
      phase: "starting",
      detail: `starting ${rt.label}`,
      config,
      backend: rt.kind,
      backendLabel: rt.label,
      usesDocker: rt.usesDocker,
      started: world,
      applied: worldKey(world),
      worldChanged: false,
    });
    for (let attempt = 1; ; attempt++) {
      let startInfo;
      try {
        startInfo = await rt.start(config, this.worldDir, config.robotsRoot, runWorld, (line) => this.log(line));
        if (startInfo.logProcess) {
          this.logProc?.kill();
          this.logProc = startInfo.logProcess;
          startInfo.logProcess.on("close", () => {
            if (this.logProc === startInfo!.logProcess) this.logProc = undefined;
          });
        }
        this.set({ container: "running", detail: startInfo.detail });
        await this.attach(startInfo.bootTimeoutMs);
        const ep = rt.endpoint(config);
        this.sessions.register({
          id: world.folder,
          worldFolder: world.folder,
          backend: rt.kind,
          host: ep.host,
          controlPort: ep.port,
          viewPort: config.viewPort,
        });
        return;
      } catch (e) {
        const crash = startInfo?.detectBootCrash ? await startInfo.detectBootCrash() : undefined;
        if (crash && attempt === 1 && !this.stopping) {
          this.log(`${crash} (it does so now and then when the host's memory is fragmented); starting it once more`);
          this.set({ detail: `${crash}: starting it once more` });
          continue;
        }
        const info = rt.exitInfo ? await rt.exitInfo(config).catch(() => "") : "";
        this.set({
          phase: "failed",
          detail:
            (e as Error).message +
            (crash ? ` (${crash})` : "") +
            (info ? ` (${rt.usesDocker ? "container" : "process"} exit: ${info})` : ""),
        });
        throw e;
      }
    }
  }

  /** The host folder the running world has as its robots root, or undefined. */
  async mountedRoot(): Promise<string | undefined> {
    return this.runtime.mountedRobotsRoot(this.state.config);
  }

  private async attach(timeoutMs: number): Promise<void> {
    const config = this.state.config;
    const rt = this.runtime;
    if (!this.logProc) {
      const lp = rt.followLogs(config, (l) => this.log(l), new Date().toISOString());
      if (lp) {
        this.logProc = lp;
        lp.on("close", () => {
          if (this.logProc === lp) this.logProc = undefined;
        });
      }
    }
    const ep = rt.endpoint(config);
    const client = new WorldClient(ep.host, ep.port);
    let gone = false;
    const watch = setInterval(async () => {
      gone = !(await rt.isRunning(config));
    }, 2000);
    try {
      await client.connectWithin(timeoutMs, () => gone || this.stopping);
    } finally {
      clearInterval(watch);
    }
    if (gone)
      throw new Error(
        `the ${rt.usesDocker ? "container" : "server process"} stopped while the world was booting; see the fw sim log`,
      );
    this.client = client;
    client.on("event", (e: WorldEvent) => this.onEvent(e));
    client.on("close", () => {
      this.client = undefined;
      if (!this.stopping) {
        this.set({ phase: "failed", detail: "lost the connection to the world server" });
        void this.refresh();
      }
    });
    const status = await client.status();
    if (!this.state.started && this.state.worldFile) {
      try {
        const w = loadWorld(this.state.worldFile);
        this.set({ started: w, applied: worldKey(w) });
      } catch {
        /* reported at Start */
      }
    }
    this.set({
      phase: "running",
      detail: undefined,
      status,
      capabilities: status.capabilities ?? DEFAULT_CAPABILITIES,
      instances: status.instances,
      participants: { launches: status.launches, refused: status.refused },
    });
    this.emit("attached", status);
  }

  private onEvent(e: WorldEvent) {
    if (e.event === "log") return; // stdout/container log already carries the same line
    if (e.event === "view") {
      this.emit("view", e);
      return;
    }
    if (e.event === "world") this.set({ world: e.world, instances: e.instances });
    if (e.event === "participants") this.set({ participants: { launches: e.launches, refused: e.refused } });
    if ((e.event === "reset" || e.event === "start") && this.state.status) {
      this.set({
        status: { ...this.state.status, epoch: e.epoch, ...(e.event === "start" ? { k: 0, t_ns: 0 } : {}) },
      });
    }
    if (e.event === "tick" && e.views) this.emit("viewStats", e.views);
    if (e.event === "tick" && this.state.status) {
      this.set({ status: { ...this.state.status, k: e.k, t_ns: e.t_ns, rtf: e.rtf, paused: e.paused } });
    }
  }

  async stop(): Promise<void> {
    const config = this.state.config;
    const rt = this.runtime;
    this.stopping = true;
    this.set({ phase: "stopping", detail: "stopping the world" });
    try {
      if (this.client?.connected && rt.kind !== "remote") {
        await this.client.request("quit", {}, 3000).catch(() => undefined);
      }
      this.client?.close();
      this.client = undefined;
      await rt.stop(config);
      if (this.state.worldFile) this.sessions.unregister(path.dirname(this.state.worldFile));
      this.log(`stopped ${rt.usesDocker ? config.containerName : rt.label}`);
    } finally {
      this.stopping = false;
      if (rt.usesDocker) this.logProc?.kill();
      this.logProc = undefined;
      this.set({
        phase: "unknown",
        status: undefined,
        world: undefined,
        instances: [],
        participants: { launches: [], refused: [] },
      });
      await this.refresh();
    }
  }

  get running(): boolean {
    return this.state.phase === "running" && !!this.client?.connected;
  }

  async request(cmd: string, fields: Record<string, unknown> = {}, timeoutMs = 10000) {
    if (!this.client?.connected) throw new Error("the world is not running");
    const r = await this.client.request<WorldStatus>(cmd, fields, timeoutMs);
    if ("mode" in r && r.mode) this.set({ status: r, capabilities: r.capabilities ?? this.state.capabilities });
    // where the free views are once world.yaml's views changed: a changed one is back at world.yaml's pose
    const cameras = (r as { cameras?: unknown }).cameras;
    if (cmd === "set_views" && cameras) this.emit("cameras", cameras);
    return r;
  }

  dispose() {
    this.client?.close();
    this.logProc?.kill();
    this.runtime.dispose?.();
  }
}
