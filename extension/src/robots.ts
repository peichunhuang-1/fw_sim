// The robots of the world: world.yaml's `robots` (instance name -> which robot, where), each a robot repository in
// the robots root (the assets folder's robots/, one folder per robot named as its robot.yaml's name), which the world mounts
// read-only at /robots. Importing a robot writes it into world.yaml; the world places every robot of world.yaml when
// it starts. Mutating a running world automatically pauses it with a warning notification first.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "./config";
import { checkRobotFolder, checkRoot } from "./robot_root";
import { loadRobotFolder, nextNs } from "./robot_yaml";
import { NAME, ROBOT_NAME_RULE } from "./shared/constants";
import { PauseProblem, RootProblem } from "./shared/errors";
import { errorMessage } from "./shared/format";
import { realPath } from "./shared/paths";
import { Robot, World, WorldRobot } from "./shared/types";
import { ensurePausedForEdit, WarnHandler } from "./world/auto_pause";
import { syncWorldToRunning } from "./world/world_sync";
import type { WorldController } from "./world_controller";
import { freeSpot, loadWorld, setEntry } from "./world_file";

export { PauseProblem };

export interface SavedRobot {
  ns: string;
  robot: string; // robot.yaml's name
  folder: string; // on this machine: <robots root>/<robot>
}

const LEGACY_KEY = "fwSim.robots"; // the list the extension kept before world.yaml (0.1.6 and earlier): {folder, ns}[]

export class Robots {
  constructor(
    private readonly ctl: WorldController,
    private readonly memento: vscode.Memento,
    private readonly warn: WarnHandler = (msg) => vscode.window.showWarningMessage(msg),
  ) {}

  /** The robots root robots are placed from: the assets folder's robots/, made when it is not there, which while
   *  the world runs must be what the world has at /robots. Throws a RootProblem otherwise. */
  async root(): Promise<string> {
    const root = readConfig().robotsRoot;
    checkRoot(root);
    if (this.ctl.running) {
      const mounted = await this.ctl.mountedRoot();
      if (!mounted) {
        throw new RootProblem(
          `the world was started without a robots root: restart it to mount ${root} at /robots`,
          true,
        );
      }
      if (realPath(mounted) !== realPath(root)) {
        throw new RootProblem(
          `the world has ${mounted} at /robots, but the robots root is now ${root} (FW_ASSETS_DIR changed?): ` +
            "restart the world to mount it",
          true,
        );
      }
    }
    return root;
  }

  /** This window's world (world.yaml); throws its WorldProblem when there is none. */
  private world(): World {
    return loadWorld(this.ctl.worldFile());
  }

  /** world.yaml's robots, each from its folder in the robots root. Empty without a world. */
  get saved(): SavedRobot[] {
    let w: World;
    try {
      w = this.world();
    } catch {
      return [];
    }
    const root = readConfig().robotsRoot;
    return Object.entries(w.robots).map(([ns, r]) => ({ ns, robot: r.robot, folder: path.join(root, r.robot) }));
  }

  private write(ns: string, entry: WorldRobot | undefined): void {
    setEntry(this.ctl.worldFile(), "robots", ns, entry);
    this.ctl.emit("change", this.ctl.state);
  }

  /** Places world.yaml's robot `ns` in the running (paused) world, mapped for the active runtime. */
  async place(ns: string, entry: WorldRobot): Promise<void> {
    const root = await this.root();
    const folder = path.join(root, entry.robot);
    const robot = loadRobotFolder(folder);
    checkRobotFolder(robot, folder, root);
    await this.ctl.ensureSensorData([robot]);
    const yaml = this.ctl.mapRobotYaml(robot.name, robot.file, folder);
    await this.ctl.request("add_instance", { robot_yaml: yaml, ns, position: entry.position, yaw: entry.yaw }, 300_000);
  }

  /** Imports a robot folder: checks robot.yaml, auto-pauses if running, writes it into world.yaml, and places it. */
  async add(folder: string, ns?: string): Promise<string> {
    const robot = loadRobotFolder(folder);
    const w = this.world();
    const used = new Set([...Object.keys(w.robots), ...this.ctl.state.instances.map((i) => i.ns)]);
    ns = ns || nextNs(used);
    if (!NAME.test(ns)) throw new Error(`instance name '${ns}': ${ROBOT_NAME_RULE}`);
    if (used.has(ns)) throw new Error(`instance ${ns} already exists`);
    const root = await this.root();
    for (const [other, r] of Object.entries(w.robots)) {
      // one checkout per name: /robots/<name> is one folder
      if (r.robot === robot.name && realPath(path.join(root, r.robot)) !== realPath(folder)) {
        throw new Error(
          `robot ${robot.name} is already in the world (${other}) from ${path.join(root, r.robot)}; one world holds one checkout of a robot`,
        );
      }
    }
    checkRobotFolder(robot, folder, root);
    await this.ctl.ensureSensorData([robot]);
    await ensurePausedForEdit(this.ctl, `import ${robot.name} (${ns})`, this.warn);
    const entry: WorldRobot = { robot: robot.name, position: freeSpot(w), yaw: 0 };
    if (this.ctl.running && this.ctl.capabilities.hot_edit_topology === "rebuild_on_pause") {
      this.write(ns, entry);
      await this.apply();
    } else {
      if (this.ctl.running) await this.place(ns, entry);
      this.write(ns, entry);
    }
    for (const w of robot.warnings) this.ctl.log(w);
    if (robot.warnings.length) void this.warn(`${robot.name}: ${robot.warnings.join("; ")}`);
    this.ctl.log(
      `imported ${robot.name} from ${folder} as ${ns} at (${entry.position.join(", ")})` +
        `${this.ctl.running ? "" : " (placed when the world starts)"}; written to ${w.file}`,
    );
    return ns;
  }

  /** An instance placed by someone else (not in world.yaml): written into world.yaml where it was placed. */
  async keep(ns: string, folder: string): Promise<void> {
    const inst = this.ctl.state.instances.find((i) => i.ns === ns);
    if (!inst) throw new Error(`${ns} is not in the world`);
    const robot = loadRobotFolder(folder);
    if (robot.name !== inst.robot) throw new Error(`${folder} is robot ${robot.name}, but ${ns} is a ${inst.robot}`);
    if (this.world().robots[ns]) return;
    checkRobotFolder(robot, folder, await this.root());
    this.write(ns, { robot: robot.name, position: inst.position ?? [0, 0, 0], yaw: inst.yaw ?? 0 });
    this.ctl.log(`${ns} (${robot.name} from ${folder}) written to world.yaml`);
  }

  /** The other instances of the robot kind `name` (in the world or in world.yaml). */
  sameKind(name: string): string[] {
    const out = new Set(this.ctl.state.instances.filter((i) => i.robot === name).map((i) => i.ns));
    for (const s of this.saved) if (s.robot === name) out.add(s.ns);
    return [...out].sort();
  }

  async remove(ns: string): Promise<void> {
    await ensurePausedForEdit(this.ctl, `remove ${ns}`, this.warn);
    if (this.ctl.running && this.ctl.capabilities.hot_edit_topology === "rebuild_on_pause") {
      if (this.world().robots[ns]) this.write(ns, undefined);
      await this.apply();
    } else {
      if (this.ctl.running && this.ctl.state.instances.some((i) => i.ns === ns)) {
        await this.ctl.request("remove_instance", { ns });
      }
      if (this.world().robots[ns]) this.write(ns, undefined);
    }
    this.ctl.log(`removed ${ns}`);
  }

  /** Places the robot again after it was edited (what is in its folder now). */
  async reload(ns: string): Promise<void> {
    const entry = this.world().robots[ns];
    if (!entry) throw new Error(`${ns} is not in world.yaml`);
    await ensurePausedForEdit(this.ctl, `reload ${ns}`, this.warn);
    if (this.ctl.running && this.ctl.capabilities.hot_edit_topology === "rebuild_on_pause") {
      const root = await this.root();
      await this.ctl.ensureSensorData([loadRobotFolder(path.join(root, entry.robot))]);
      await this.apply();
    } else {
      if (this.ctl.state.instances.some((i) => i.ns === ns)) {
        await this.ctl.request("remove_instance", { ns });
      }
      await this.place(ns, entry);
    }
    this.ctl.log(`reloaded ${ns} from ${path.join(await this.root(), entry.robot)}`);
  }

  /** Brings the paused world in line with world.yaml (objects and robots). Delegates to world_sync.ts. */
  apply(): Promise<string[]> {
    // one at a time: the World Editor applies the world.yaml it writes, and the watcher sees that write and applies
    // too; two at once both removed the same objects ("no box …"). The later one finds nothing left to change.
    const next = this.applying.catch(() => undefined).then(() => this.applyNow());
    this.applying = next;
    return next;
  }

  private applying: Promise<unknown> = Promise.resolve();

  private async applyNow(): Promise<string[]> {
    const cfg = readConfig();
    const w = this.world();
    if (cfg.robotsRoot) {
      const seen = new Set<string>();
      const loaded: Robot[] = [];
      for (const r of Object.values(w.robots)) {
        if (seen.has(r.robot)) continue;
        seen.add(r.robot);
        const folder = path.join(cfg.robotsRoot, r.robot);
        if (fs.existsSync(path.join(folder, "robot.yaml"))) {
          try {
            loaded.push(loadRobotFolder(folder));
          } catch {
            // let syncWorldToRunning / server report any malformed robot.yaml
          }
        }
      }
      if (loaded.length) await this.ctl.ensureSensorData(loaded);
    }
    return syncWorldToRunning(
      this.ctl,
      w,
      (ns, entry) => this.place(ns, entry),
      (world) => this.ctl.compileWorldIR(world, cfg.robotsRoot, cfg.assetsRoot),
    );
  }

  /** world.yaml's robots the world does not have (not placed when it started), one line each. */
  missing(): string[] {
    const live = new Set(this.ctl.state.instances.map((i) => i.ns));
    return this.saved.filter((s) => !live.has(s.ns)).map((s) => `${s.ns} (${s.robot} from ${s.folder})`);
  }

  /** The robots the extension remembered before world.yaml (0.1.6 and earlier): those not in world.yaml yet. */
  legacy(): { folder: string; ns: string }[] {
    const old = this.memento.get<{ folder: string; ns: string }[]>(LEGACY_KEY, []);
    let robots: Record<string, WorldRobot> = {};
    try {
      robots = this.world().robots;
    } catch {
      return [];
    }
    return old.filter((s) => !robots[s.ns]);
  }

  /** Writes the remembered robots into world.yaml and forgets the old list. */
  async adoptLegacy(): Promise<string[]> {
    const out: string[] = [];
    for (const s of this.legacy()) {
      try {
        const robot = loadRobotFolder(s.folder);
        checkRobotFolder(robot, s.folder, await this.root());
        this.write(s.ns, { robot: robot.name, position: freeSpot(this.world()), yaw: 0 });
        out.push(`${s.ns} (${robot.name})`);
      } catch (e) {
        out.push(`${s.ns} (${s.folder}): not added: ${errorMessage(e)}`);
      }
    }
    await this.memento.update(LEGACY_KEY, undefined);
    return out;
  }
}
