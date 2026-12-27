// Owns the world's lifecycle as the extension sees it: delegates runtime management to SimulatorRuntime
// (Docker Isaac Sim, Local Python Genesis/MuJoCo/Mock, or Remote Server) and talks Control Protocol v2 over TCP.

import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as path from "node:path";
import * as vscode from "vscode";
import { assetInfos, listLibraries, resolveAsset } from "./assets/store";
import { readConfig } from "./config";
import { Docker } from "./docker";
import {
  ensureLivoxPatterns,
  type LivoxPatternName,
  missingLivoxPatterns,
  requiredLivoxPatterns,
} from "./omniperception";
import { checkWorldRobots, readableRobots } from "./robot_root";
import { createRuntime } from "./runtime/registry";
import { SessionRegistry } from "./runtime/session_registry";
import { type SimulatorRuntime } from "./runtime/types";
import { configProblems, type WorldConfig } from "./settings";
import { WorldProblem } from "./shared/errors";
import { errorMessage } from "./shared/format";
import { realPath } from "./shared/paths";
import { ALONE_LIMIT_S } from "./shared/constants";
import { stripAnsi } from "./shared/streams";
import {
  type BackendCapabilities,
  type BackendKind,
  type ContainerState,
  DEFAULT_CAPABILITIES,
  type Robot,
  type World,
} from "./shared/types";
import {
  type InstanceSummary,
  type Participants,
  WorldClient,
  type WorldEvent,
  type WorldStatus,
} from "./world_client";
import { loadWorld, locateWorld } from "./world/io";
import { expandWorld } from "./world/layout_expand";
import { type Compiled, wire, worldKey } from "./world/wire";
import { builtWorld, inStep } from "./world/world_sync";

/** "elsewhere": the world running on this machine is another folder's (another window's): one world at a time. */
export type Phase =
  "unknown" | "no-image" | "pulling" | "stopped" | "starting" | "running" | "stopping" | "failed" | "elsewhere";

/** While the first pictures compile their shaders the world answers nothing: how long a request waits then. */
const COMPILE_TIMEOUT_MS = 15 * 60 * 1000;
/** World ticks (one a second) with pictures in them before the shaders count as compiled: the first picture alone may
 *  come before the rest of them. */
const PICTURE_TICKS = 3;
/** How often a window looks whether another folder's world still runs. */
const ELSEWHERE_MS = 5000;
export const COMPILING_NOTE =
  "Compiling the shaders for the first pictures: several minutes, only the first time with this Isaac Sim image. " +
  "The world stands still and answers nothing meanwhile; Pause and Reset take effect once it is done.";

/** What the state says of a world that is not there. */
const NO_WORLD = { status: undefined, instances: [], participants: { launches: [], refused: [] } };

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
  elsewhere?: string; // the folder whose world runs on this machine instead of this window's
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
  compiling?: boolean; // the first pictures' shaders are being compiled: the world answers nothing meanwhile
  worldChanged: boolean; // world.yaml changed while the world ran: applied at the next pause
}

export class WorldController extends EventEmitter {
  readonly docker = new Docker();
  readonly sessions = new SessionRegistry();
  private runtime: SimulatorRuntime;
  private client: WorldClient | undefined;
  private logProc: ChildProcess | undefined;
  private stopping = false;
  /** The stop under way: another Stop waits for it, and a Start comes after it. */
  private stopped: Promise<void> | undefined;
  /** The Start under way: another Start, as one made while it asks something, is that one. */
  private started: Promise<void> | undefined;
  private disposed = false;
  private refreshInFlight: Promise<void> | undefined;
  private refreshQueued = false;
  private lookAgain: ReturnType<typeof setTimeout> | undefined;
  private shadersPending = false; // the first pictures of the running world have shaders to compile
  private pictureTicks = 0;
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
    this.setMaxListeners(30); // each view and command that shows its state listens: more than Node's 10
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
    if (["pulling", "starting", "stopping"].includes(this.state.phase)) return this.runtime;
    if (this.runtime.kind !== config.backend) {
      this.runtime.dispose?.();
      this.runtime = createRuntime(config.backend, this.docker);
    }
    return this.runtime;
  }

  /** Downloads any missing OmniPerception Livox scan tables with a cancellable notification progress bar. */
  async ensureLidarPatterns(patterns: Iterable<LivoxPatternName>): Promise<LivoxPatternName[]> {
    const missing = missingLivoxPatterns(patterns);
    if (!missing.length) return [];
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Downloading LiDAR scan patterns (${missing.join(", ")})`,
        cancellable: true,
      },
      async (progress, token) => {
        const ac = new AbortController();
        const cancelSub = token.onCancellationRequested(() => ac.abort());
        try {
          await ensureLivoxPatterns(missing, {
            signal: ac.signal,
            onProgress: (pat, done, total) => {
              this.log(`omniperception: ${done}/${total} ${pat}`);
              progress.report({ message: `${pat} (${done}/${total})` });
            },
          });
        } finally {
          cancelSub?.dispose();
        }
      },
    );
    return missing;
  }

  /** Ensures any OmniPerception Livox scan tables needed by `robots` are cached on the host once. */
  async ensureSensorData(robots: Iterable<Robot>): Promise<void> {
    await this.ensureLidarPatterns(requiredLivoxPatterns(robots));
  }

  /** Maps a host robot.yaml path to the path readable by the active simulator runtime. */
  mapRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
    return this.runtime.mapRobotYaml(robotName, hostRobotYaml, hostRobotFolder);
  }

  /** The world with everything where it is in it, and its layout as objects (expandWorld). */
  expand(world: World, assetsRoot = this.state.config.assetsRoot): World {
    return expandWorld(world, assetInfos(world.folder, assetsRoot));
  }

  /** A world as the active runtime is told of it: expanded, and as a WorldIR, its robot, asset, and file paths mapped. */
  compile(asWritten: World, robotsRoot: string, assetsRoot = this.state.config.assetsRoot): Compiled {
    const world = this.expand(asWritten, assetsRoot);
    const libs = listLibraries(world.folder, assetsRoot);
    const ir = wire(
      world,
      (name) => {
        const folder = path.join(robotsRoot, name);
        const file = path.join(folder, "robot.yaml");
        return this.mapRobotYaml(name, file, folder);
      },
      (ref) => {
        const resolved = resolveAsset(ref, world.folder, assetsRoot, this.runtime.kind, libs); // its model for this backend
        return {
          file: this.runtime.mapAssetPath(resolved.modelPath, resolved.scope, world.folder, assetsRoot),
          collision: resolved.manifest.collision,
          static: resolved.manifest.static,
          mass: resolved.manifest.mass,
        };
      },
      (relOrAbs) => this.runtime.mapSceneFile(relOrAbs, world.folder),
    );
    return { world, ir };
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

  /** The world.yaml of `folder` when it is one of this window's and none is picked yet; else undefined. */
  private ownWorld(folder: string): string | undefined {
    if (this.chosen) return undefined;
    const { candidates } = locateWorld(this.folders());
    return candidates.find((f) => realPath(path.dirname(f)) === realPath(folder));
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
    const line = stripAnsi(text);
    this.out.appendLine(line);
    this.recent.push(line);
    if (this.recent.length > 200) this.recent.splice(0, this.recent.length - 200);
  }

  /** The log's last lines (the world server's own output among them): what a crash while booting said. */
  private readonly recent: string[] = [];

  /** Inspects the active runtime: availability, image/process state; attaches if already running. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return this.refreshInFlight;
    }
    this.refreshInFlight = (async () => {
      do {
        this.refreshQueued = false;
        await this.doRefresh();
      } while (this.refreshQueued && !this.disposed);
    })().finally(() => {
      this.refreshInFlight = undefined;
    });
    return this.refreshInFlight;
  }

  private async doRefresh(): Promise<void> {
    clearTimeout(this.lookAgain);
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
    const { worldFile, started } = this.state;
    // a world that runs stays this window's while its world.yaml is gone, as git may take it away for a moment
    const mine = worldFile ? path.dirname(worldFile) : this.running ? started?.folder : "";
    const info = await rt.inspect(config, mine ?? "", this.worldDir);
    if (!info.available) {
      this.set({ phase: "failed", detail: info.detail, imagePresent: false, container: info.containerState });
      return;
    }
    const ours = info.elsewhereFolder && this.ownWorld(info.elsewhereFolder);
    this.set({
      imagePresent: !info.needsPrepare,
      container: info.containerState,
      elsewhere: ours ? undefined : info.elsewhereFolder,
    });
    if (!info.running) this.set({ ...NO_WORLD, status: this.state.status });
    if (["pulling", "starting", "stopping"].includes(this.state.phase)) return;
    if (ours) {
      // this window's own world (one of its folders), only not the one located: a window reopened before a
      // world.yaml was picked among several. Take it back rather than call it another window's.
      this.chosen = ours;
      this.locate();
      if (!this.client?.connected) await this.attach(30_000);
      return;
    }
    if (info.elsewhereFolder) {
      this.client?.close();
      this.client = undefined;
      this.set({ ...NO_WORLD, phase: "elsewhere", detail: info.detail });
      this.lookAgain = setTimeout(() => void this.refresh().catch(() => {}), ELSEWHERE_MS); // it may end by itself
      this.lookAgain.unref();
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
    const prepare = rt.prepare?.bind(rt);
    if (!prepare) {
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
          const cancelSub = token.onCancellationRequested(() => ac.abort());
          let last = 0;
          try {
            await prepare(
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
          } finally {
            cancelSub?.dispose();
          }
        },
      );
      this.log(rt.usesDocker ? `${building ? "built" : "pulled"} ${image}` : `prepared ${rt.label} environment`);
    } catch (e) {
      this.set({ phase: "failed", detail: errorMessage(e) });
      throw e;
    } finally {
      if (this.state.phase === "pulling") this.set({ phase: "unknown" });
      await this.refresh();
    }
  }

  start(): Promise<void> {
    this.started ??= this.doStart().finally(() => {
      this.started = undefined;
    });
    return this.started;
  }

  private async doStart(): Promise<void> {
    await this.stopped?.catch(() => undefined); // how a stop failed is told to the one who stopped
    if (["starting", "pulling"].includes(this.state.phase)) return; // a pull under way starts nothing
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
    if (rt.requiresRobotsRoot) checkWorldRobots(world, config.robotsRoot);
    await this.ensureSensorData(readableRobots(world, config.robotsRoot));
    const { ir } = this.compile(world, config.robotsRoot, config.assetsRoot);
    const runWorld = { folder: world.folder, json: JSON.stringify(ir) };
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
        const logProc = startInfo.logProcess;
        if (logProc) {
          this.logProc?.kill();
          this.logProc = logProc;
          logProc.on("close", () => {
            if (this.logProc === logProc) this.logProc = undefined;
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
            errorMessage(e) +
            (crash ? ` (${crash})` : "") +
            (info ? ` (${rt.usesDocker ? "container" : "process"} exit: ${info})` : ""),
        });
        throw e;
      }
    }
  }

  /** The folder whose world runs on this machine now, when it is not this window's: a start here would replace it. */
  async otherWorld(): Promise<string | undefined> {
    const config = readConfig();
    const info = await this.syncRuntime(config).inspect(config, path.dirname(this.worldFile()), this.worldDir);
    return info.elsewhereFolder;
  }

  /** Tells the running world whether to go on without a window (fwSim.keepRunning). Only one in a container can. */
  async tellKeepRunning(): Promise<void> {
    if (!this.runtime.usesDocker || !this.client?.connected) return;
    const { keepRunning } = readConfig();
    await this.request("set_alone_limit", { seconds: keepRunning ? 0 : ALONE_LIMIT_S }, COMPILE_TIMEOUT_MS);
    this.log(
      keepRunning
        ? "the world runs on without a window (fwSim.keepRunning)"
        : `the world ends once no window has been connected for ${ALONE_LIMIT_S} s (fwSim.keepRunning)`,
    );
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
    let checking = false;
    const watch = setInterval(() => {
      if (checking) return;
      checking = true;
      void rt
        .isRunning(config)
        .then((running) => {
          gone = !running;
        })
        .catch(() => {
          /* ignore transient probe failures */
        })
        .finally(() => {
          checking = false;
        });
    }, 2000);
    const logFrom = this.recent.length;
    try {
      await client.connectWithin(timeoutMs, () => gone || this.stopping);
    } catch (e) {
      // what the server said before it went (its last error line), rather than "did not answer"
      if (!gone && (await rt.isRunning(config).catch(() => true))) throw e;
      await new Promise((r) => setTimeout(r, 500)); // its last log lines are still on their way
      const why = bootError(this.recent.slice(Math.max(0, logFrom - 50)));
      throw new Error(
        `the ${rt.usesDocker ? "container" : "server process"} stopped while the world was booting` +
          (why ? `: ${why}` : "; see the fw sim log"),
      );
    } finally {
      clearInterval(watch);
    }
    let status: WorldStatus;
    try {
      this.pictureTicks = 0;
      this.shadersPending = (await rt.shadersPending?.(config).catch(() => false)) ?? false;
      status = await client.status(this.shadersPending ? COMPILE_TIMEOUT_MS : undefined);
    } catch (e) {
      client.close();
      throw e;
    }
    this.client = client;
    client.on("event", (e: WorldEvent) => this.onEvent(e));
    client.on("close", () => {
      this.client = undefined;
      if (!this.stopping) {
        this.set({ phase: "failed", compiling: false, detail: "lost the connection to the world server" });
        void this.refresh();
      }
    });
    if (this.state.phase !== "starting") this.compareWith(status);
    this.set({
      phase: "running",
      ...this.compileState(Object.keys(status.open_views ?? {}).length > 0),
      status,
      capabilities: status.capabilities ?? DEFAULT_CAPABILITIES,
      instances: status.instances,
      participants: { launches: status.launches, refused: status.refused },
    });
    this.emit("attached", status);
    void this.tellKeepRunning().catch((e: unknown) => this.log(`fwSim.keepRunning: ${errorMessage(e)}`));
  }

  /** A world that ran already when this window came to it: world.yaml may have changed while nobody watched. */
  private compareWith(status: WorldStatus): void {
    if (!this.state.worldFile) return;
    try {
      const w = loadWorld(this.state.worldFile);
      this.set({ started: builtWorld(w, status), applied: undefined });
      const same = inStep(this.compile(w, this.state.config.robotsRoot), status);
      this.set({ applied: same ? worldKey(w) : undefined, worldChanged: !same });
      if (!same) this.log("world.yaml is not as the running world has it: it is applied at the next pause");
    } catch (e) {
      this.log(`world.yaml: ${errorMessage(e)}`);
    }
  }

  /** What the state says of the shaders: compiling once a picture is asked for that needs them. */
  private compileState(pictureAsked: boolean): Pick<ControllerState, "compiling" | "detail"> {
    const compiling = this.shadersPending && pictureAsked;
    return { compiling, detail: compiling ? COMPILING_NOTE : undefined };
  }

  private notePictures(views: Record<string, { fps: number }>) {
    if (!this.shadersPending || !Object.values(views).some((v) => v.fps > 0)) return;
    if (++this.pictureTicks < PICTURE_TICKS) return;
    this.shadersPending = false;
    this.log("the shaders are compiled: later starts are faster");
    this.set(this.compileState(false));
    this.runtime
      .noteShadersDone?.(this.state.config)
      .catch((err: unknown) => this.log(`noting that the shaders are compiled: ${errorMessage(err)}`));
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
    if (e.event === "tick" && e.views) {
      this.notePictures(e.views);
      this.emit("viewStats", e.views);
    }
    if (e.event === "tick" && this.state.status) {
      this.set({
        status: {
          ...this.state.status,
          k: e.k,
          t_ns: e.t_ns,
          rtf: e.rtf,
          paused: e.paused,
          waiting: e.waiting,
          late_ms: e.late_ms,
          unrated: e.unrated,
        },
      });
    }
    if (e.event === "mode" && this.state.status) {
      this.set({ status: { ...this.state.status, mode: e.mode, waiting: undefined, unrated: undefined } });
    }
  }

  stop(): Promise<void> {
    this.stopped ??= this.doStop().finally(() => {
      this.stopped = undefined;
    });
    return this.stopped;
  }

  private async doStop(): Promise<void> {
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
        ...NO_WORLD,
        phase: "unknown",
        ...this.compileState(false),
        world: undefined,
      });
      await this.refresh();
    }
  }

  /** Where the world was reached: it serves its views there too. */
  get worldHost(): string | undefined {
    return this.client?.host;
  }

  get running(): boolean {
    return this.state.phase === "running" && !!this.client?.connected;
  }

  async request<T = WorldStatus>(cmd: string, fields: Record<string, unknown> = {}, timeoutMs = 10000): Promise<T> {
    if (!this.client?.connected) throw new Error("the world is not running");
    if (cmd === "open_view" && this.shadersPending && !this.state.compiling) {
      this.log(COMPILING_NOTE);
      this.set(this.compileState(true));
    }
    const r = await this.client.request<T>(cmd, fields, this.state.compiling ? COMPILE_TIMEOUT_MS : timeoutMs);
    if (isWorldStatus(r)) {
      this.set({ status: r, capabilities: r.capabilities ?? this.state.capabilities });
    }
    if (cmd === "set_views" && r && typeof r === "object" && "cameras" in r && r.cameras) {
      // where the free views are once world.yaml's views changed: a changed one is back at world.yaml's pose
      this.emit("cameras", r.cameras);
    }
    return r;
  }

  /** Does something to the running world once all is done that others began to do to it: an edit takes several requests,
   * and what came between them (another edit, Resume) would get in its way. */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.catch(() => undefined).then(work);
    this.turn = next;
    return next;
  }
  private turn: Promise<unknown> = Promise.resolve();

  resume(): Promise<WorldStatus> {
    return this.inTurn(() => this.request("resume"));
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.lookAgain);
    this.client?.close();
    this.logProc?.kill();
    this.runtime.dispose?.();
    this.removeAllListeners();
  }
}

function isWorldStatus(v: unknown): v is WorldStatus {
  return typeof v === "object" && v !== null && "mode" in v && typeof (v as { mode?: unknown }).mode === "string";
}

/** The line that says why a world server died while booting: a Python exception's last line, or an error line. */
export function bootError(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (/^[A-Za-z_][\w.]*(Error|Exception|Exit|Interrupt)\b.*:/.test(l)) return l;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (/\[ERROR\]|\berror\b/i.test(l)) return l.length > 300 ? `${l.slice(0, 300)}…` : l;
  }
  return undefined;
}
