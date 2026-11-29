// Owns the world's lifecycle as the extension sees it: image, container, control connection.
// The views and the status bar render its state; the commands call its methods.

import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "./config";
import { bootCrash, COLD_START_THREADS, ContainerState, Docker, IN_CONTAINER, robotDir, rosEnv, SHADER_CACHE_VOLUME } from "./docker";
import { checkRobotFolder, checkRoot, real } from "./robot_root";
import { loadRobotFolder } from "./robot_yaml";
import { configProblems, WorldConfig } from "./settings";
import { InstanceSummary, Participants, WorldClient, WorldEvent, WorldStatus } from "./world_client";
import { loadWorld, locateWorld, wire, World, worldKey } from "./world_file";

export { checkRoot } from "./robot_root";

/** "elsewhere": the world running on this machine is another folder's (another window's): one world at a time. */
export type Phase = "unknown" | "no-image" | "pulling" | "stopped" | "starting" | "running" | "stopping" | "failed" | "elsewhere";

/** What stops a Start when this window has no world (a folder with world.yaml), or has several: the extension
 *  answers it with "Create a default world here", "Open a folder…", or a pick of the candidates. */
export class WorldProblem extends Error {
  constructor(message: string, readonly candidates: string[] = []) {
    super(message);
  }
}

export interface ControllerState {
  phase: Phase;
  detail?: string; // what is going on, or why it failed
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

const BOOT_TIMEOUT_MS = 10 * 60 * 1000; // the first start compiles shaders: minutes

export class WorldController extends EventEmitter {
  readonly docker = new Docker();
  private client: WorldClient | undefined;
  private logProc: ChildProcess | undefined;
  private stopping = false;
  state: ControllerState;

  /** world.yaml picked when several of the window's folders have one (for this session) */
  chosen: string | undefined;

  constructor(private readonly worldDir: string, private readonly out: vscode.OutputChannel,
              private readonly folders: () => string[] = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)) {
    super();
    const config = readConfig();
    this.state = { phase: "unknown", image: config.image, imagePresent: false, container: "none", config,
      instances: [], participants: { launches: [], refused: [] }, worldCandidates: [], worldChanged: false };
  }

  /** Looks for this window's world (world.yaml at the root of one of its folders). */
  locate(): string | undefined {
    const r = locateWorld(this.folders(), this.chosen);
    this.set({ worldFile: r.file, worldProblem: r.problem, worldCandidates: r.candidates });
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
    this.out.appendLine(text);
  }

  /** Looks at docker again: is the image there, is the container running; reconnects if it is. */
  async refresh(): Promise<void> {
    const config = readConfig();
    this.set({ config, image: config.image });
    this.locate();
    try {
      await this.docker.version();
    } catch (e) {
      this.set({ phase: "failed", detail: (e as Error).message });
      return;
    }
    const [imagePresent, container] = await Promise.all([
      this.docker.imageExists(config.image),
      this.docker.state(config.containerName),
    ]);
    this.set({ imagePresent, container });
    if (container !== "running") this.set({ instances: [], participants: { launches: [], refused: [] } });
    if (["pulling", "starting", "stopping"].includes(this.state.phase)) return;
    if (container === "running") {
      // one world at a time on this machine: a running world of another folder (another window) is not ours to drive
      const of = await this.docker.worldOf(config.containerName);
      const mine = this.state.worldFile ? path.dirname(this.state.worldFile) : "";
      if (of && real(of) !== real(mine)) {
        this.client?.close();
        this.client = undefined;
        this.set({ phase: "elsewhere", status: undefined, instances: [], participants: { launches: [], refused: [] },
          detail: `the world of ${of} is running (another window's): stop it to start this one` });
        return;
      }
      if (!this.client?.connected) await this.attach(30_000);
      return;
    }
    this.set({ phase: imagePresent ? "stopped" : "no-image", detail: undefined, status: undefined });
  }

  async pull(): Promise<void> {
    const image = readConfig().image;
    this.set({ phase: "pulling", detail: `pulling ${image}` });
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pulling ${image}`, cancellable: true },
        async (progress, token) => {
          const ac = new AbortController();
          token.onCancellationRequested(() => ac.abort());
          let last = 0;
          await this.docker.pull(image, (p) => {
            this.log(p.line);
            if (p.layers) {
              const pct = Math.floor((100 * p.done) / p.layers);
              progress.report({ increment: pct - last, message: `${p.done}/${p.layers} layers` });
              last = pct;
            }
          }, ac.signal);
        });
      this.log(`pulled ${image}`);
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
    if (!(await this.docker.hasGpuRuntime())) {
      throw new Error("docker has no nvidia runtime: install the NVIDIA Container Toolkit");
    }
    if (!(await this.docker.imageExists(config.image))) {
      const pick = await vscode.window.showWarningMessage(`The image ${config.image} is not here yet.`, "Pull it");
      if (pick !== "Pull it") return;
      await this.pull();
    }
    const world = loadWorld(this.worldFile());
    if (config.renderDt && config.renderDt < world.physicsDt) {
      throw new Error(`fwSim.renderDt (${config.renderDt} s) must be 0 (on demand) or at least the world's physics_dt (${world.physicsDt} s)`);
    }
    checkRoot(config.robotsRoot);
    for (const [ns, r] of Object.entries(world.robots)) { // every robot of world.yaml from the robots root, before Isaac
      const folder = path.join(config.robotsRoot, r.robot);
      if (!fs.existsSync(path.join(folder, "robot.yaml"))) {
        throw new Error(`${world.file}: ${ns} is a ${r.robot}, but the robots root ${config.robotsRoot} has no ${r.robot}/robot.yaml`);
      }
      checkRobotFolder(loadRobotFolder(folder), folder, config.robotsRoot);
    }
    const run_world = { folder: world.folder, json: JSON.stringify(wire(world, (name) => `${robotDir(name)}/robot.yaml`)) };
    this.set({ phase: "starting", detail: "starting the container", config, started: world, applied: worldKey(world), worldChanged: false });
    const env = rosEnv(config);
    this.log(`starting ${config.containerName} from ${config.image} (ROS_DOMAIN_ID=${env.ROS_DOMAIN_ID}, ${env.RMW_IMPLEMENTATION})`);
    let run = config;
    if (config.cpuThreads < COLD_START_THREADS && !(await this.docker.volumeExists(SHADER_CACHE_VOLUME))) {
      run = { ...config, cpuThreads: COLD_START_THREADS }; // the shaders compile on these threads, once
      this.log(`no shader cache yet: this first start compiles the RTX shaders (minutes) on ${COLD_START_THREADS} threads; ` +
        `later starts use fwSim.cpuThreads (${config.cpuThreads})`);
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const since = new Date().toISOString();
        await this.docker.start(run, this.worldDir, config.robotsRoot, run_world);
        this.followLog(config.containerName, since);
        this.set({ container: "running", detail: "Isaac Sim is booting (the first start compiles shaders: minutes)" });
        await this.attach(BOOT_TIMEOUT_MS);
        return;
      } catch (e) {
        const crash = (await this.docker.state(config.containerName)) !== "running"
          ? bootCrash(await this.docker.logTail(config.containerName).catch(() => "")) : undefined;
        if (crash && attempt === 1 && !this.stopping) {
          // seen once in a while on the first start of a day: the GPU driver could not get host memory (it is
          // fragmented); the next start has worked every time
          this.log(`${crash} (it does so now and then when the host's memory is fragmented); starting it once more`);
          this.set({ detail: `${crash}: starting it once more` });
          continue;
        }
        const info = await this.docker.exitInfo(config.containerName).catch(() => "");
        this.set({ phase: "failed", detail: (e as Error).message + (crash ? ` (${crash})` : "") + (info ? ` (container exit: ${info})` : "") });
        throw e;
      }
    }
  }

  /** The host folder the running world has at /robots, or undefined. */
  async mountedRoot(): Promise<string | undefined> {
    const m = await this.docker.mounts(this.state.config.containerName);
    return [...m].find(([, d]) => d === IN_CONTAINER.robots)?.[0];
  }

  private async attach(timeoutMs: number): Promise<void> {
    const config = this.state.config;
    if (!this.logProc) this.followLog(config.containerName, new Date().toISOString());
    const client = new WorldClient("127.0.0.1", config.controlPort);
    const exited = async () => (await this.docker.state(config.containerName)) !== "running";
    let gone = false;
    const watch = setInterval(async () => { gone = await exited(); }, 2000);
    try {
      await client.connectWithin(timeoutMs, () => gone || this.stopping);
    } finally {
      clearInterval(watch);
    }
    if (gone) throw new Error("the container stopped while the world was booting; see the fw sim log");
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
    if (!this.state.started && this.state.worldFile) { // attached to a world started before (another session)
      try {
        const w = loadWorld(this.state.worldFile);
        this.set({ started: w, applied: worldKey(w) });
      } catch { /* reported at Start */ }
    }
    this.set({ phase: "running", detail: undefined, status, instances: status.instances,
      participants: { launches: status.launches, refused: status.refused } });
    this.emit("attached", status);
  }

  private onEvent(e: WorldEvent) {
    if (e.event === "log") return; // the container log carries the same line
    if (e.event === "view") { this.emit("view", e); return; }
    if (e.event === "world") this.set({ world: e.world, instances: e.instances });
    if (e.event === "participants") this.set({ participants: { launches: e.launches, refused: e.refused } });
    if ((e.event === "reset" || e.event === "start") && this.state.status) {
      this.set({ status: { ...this.state.status, epoch: e.epoch, ...(e.event === "start" ? { k: 0, t_ns: 0 } : {}) } });
    }
    if (e.event === "tick" && this.state.status) {
      this.set({ status: { ...this.state.status, k: e.k, t_ns: e.t_ns, rtf: e.rtf, paused: e.paused } });
    }
  }

  private followLog(name: string, since: string) {
    this.logProc?.kill();
    this.logProc = this.docker.follow(name, (l) => this.out.appendLine(l), since);
    this.logProc.on("close", () => { this.logProc = undefined; });
  }

  async stop(): Promise<void> {
    const name = this.state.config.containerName;
    this.stopping = true;
    this.set({ phase: "stopping", detail: "stopping the world" });
    try {
      if (this.client?.connected) await this.client.request("quit", {}, 3000).catch(() => undefined);
      this.client?.close();
      this.client = undefined;
      await this.docker.stop(name, 15);
      this.log(`stopped ${name}`);
    } finally {
      this.stopping = false;
      this.logProc?.kill();
      this.set({ phase: "unknown", status: undefined, world: undefined, instances: [], participants: { launches: [], refused: [] } });
      await this.refresh();
    }
  }

  get running(): boolean {
    return this.state.phase === "running" && !!this.client?.connected;
  }

  async request(cmd: string, fields: Record<string, unknown> = {}, timeoutMs = 10000) {
    if (!this.client?.connected) throw new Error("the world is not running");
    const r = await this.client.request<WorldStatus>(cmd, fields, timeoutMs);
    if ((r as any).mode) this.set({ status: r });
    return r;
  }

  dispose() {
    this.client?.close();
    this.logProc?.kill();
  }
}
