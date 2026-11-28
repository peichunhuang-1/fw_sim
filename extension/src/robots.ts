// The robots of the world: world.yaml's `robots` (instance name -> which robot, where), each a robot repository in
// the robots root (fwSim.robotsRoot, one folder per robot named as its robot.yaml's name), which the world mounts
// read-only at /robots. Importing a robot writes it into world.yaml; the world places every robot of world.yaml when
// it starts. The world changes only while it is paused or stopped (plan 2026-11-28-plan-viewer-and-world-folder.md,
// W9): an import, a removal or a Reload while it runs is refused with PauseProblem. fw mounts the same root at the
// same path (plan D10). A robot folder outside the root is refused. One world holds one checkout per robot name.

import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "./config";
import { robotDir, RootProblem } from "./docker";
import { checkRobotFolder, checkRoot, real } from "./robot_root";
import { loadRobotFolder, NAME, nextNs, ROBOT_NAME_RULE } from "./robot_yaml";
import { freeSpot, loadWorld, setEntry, World, WorldRobot } from "./world_file";
import type { WorldController } from "./world_controller";

export interface SavedRobot {
  ns: string;
  robot: string; // robot.yaml's name
  folder: string; // on this machine: <robots root>/<robot>
}

/** What stops a change of the world while it runs: the extension answers it with "Pause the world". */
export class PauseProblem extends Error {}

const LEGACY_KEY = "fwSim.robots"; // the list the extension kept before world.yaml (0.1.6 and earlier): {folder, ns}[]

export class Robots {
  constructor(private readonly ctl: WorldController, private readonly memento: vscode.Memento) {}

  /** The robots root robots are placed from: the setting's folder, which must be there and, while the world runs,
   *  be what the world has at /robots. Throws a RootProblem otherwise. */
  async root(): Promise<string> {
    const root = readConfig().robotsRoot;
    checkRoot(root);
    if (this.ctl.running) {
      const mounted = await this.ctl.mountedRoot();
      if (!mounted) {
        throw new RootProblem(`the world was started without a robots root: restart it to mount ${root} at /robots`, true);
      }
      if (real(mounted) !== real(root)) {
        throw new RootProblem(`the world has ${mounted} at /robots, but the robots root (fwSim.robotsRoot) is now ${root}: ` +
          "restart the world to mount it", true);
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
    try { w = this.world(); } catch { return []; }
    const root = readConfig().robotsRoot;
    return Object.entries(w.robots).map(([ns, r]) => ({ ns, robot: r.robot, folder: path.join(root, r.robot) }));
  }

  /** The world changes only while it is paused or stopped. */
  private editable(what: string) {
    if (this.ctl.running && !this.ctl.state.status?.paused) {
      throw new PauseProblem(`${what}: the world changes only while it is paused or stopped: pause it first`);
    }
  }

  private write(ns: string, entry: WorldRobot | undefined) {
    setEntry(this.ctl.worldFile(), "robots", ns, entry);
    this.ctl.emit("change", this.ctl.state);
  }

  /** Places world.yaml's robot `ns` in the running (paused) world, from /robots/<robot>. */
  private async place(ns: string, entry: WorldRobot): Promise<void> {
    const folder = path.join(await this.root(), entry.robot);
    const robot = loadRobotFolder(folder);
    checkRobotFolder(robot, folder, await this.root());
    const yaml = `${robotDir(robot.name)}/${path.relative(folder, robot.file)}`;
    await this.ctl.request("add_instance", { robot_yaml: yaml, ns, position: entry.position, yaw: entry.yaw }, 300_000); // a big URDF takes a while
  }

  /** Imports a robot folder: checks robot.yaml, writes it into world.yaml, and places it when the world is open. */
  async add(folder: string, ns?: string): Promise<string> {
    const robot = loadRobotFolder(folder);
    const w = this.world();
    const used = new Set([...Object.keys(w.robots), ...this.ctl.state.instances.map((i) => i.ns)]);
    ns = ns || nextNs(used);
    if (!NAME.test(ns)) throw new Error(`instance name '${ns}': ${ROBOT_NAME_RULE}`);
    if (used.has(ns)) throw new Error(`instance ${ns} already exists`);
    const root = await this.root();
    for (const [other, r] of Object.entries(w.robots)) { // one checkout per name: /robots/<name> is one folder
      if (r.robot === robot.name && real(path.join(root, r.robot)) !== real(folder)) {
        throw new Error(`robot ${robot.name} is already in the world (${other}) from ${path.join(root, r.robot)}; one world holds one checkout of a robot`);
      }
    }
    checkRobotFolder(robot, folder, root);
    this.editable(`import ${robot.name}`);
    const entry: WorldRobot = { robot: robot.name, position: freeSpot(w), yaw: 0 };
    if (this.ctl.running) await this.place(ns, entry);
    this.write(ns, entry);
    this.ctl.log(`imported ${robot.name} from ${folder} as ${ns} at (${entry.position.join(", ")})` +
      `${this.ctl.running ? "" : " (placed when the world starts)"}; written to ${w.file}`);
    return ns;
  }

  /** An instance placed by someone else (not in world.yaml): written into world.yaml where it was placed, so the
   *  world has it whenever it starts. It does not change the world, so the world may be running. */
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

  /** The other instances of the robot kind `name` (in the world or in world.yaml): with more than one, a graph that
   *  names only the robot is refused, it must name the instance. */
  sameKind(name: string): string[] {
    const out = new Set(this.ctl.state.instances.filter((i) => i.robot === name).map((i) => i.ns));
    for (const s of this.saved) if (s.robot === name) out.add(s.ns);
    return [...out].sort();
  }

  async remove(ns: string): Promise<void> {
    this.editable(`remove ${ns}`);
    if (this.ctl.running && this.ctl.state.instances.some((i) => i.ns === ns)) await this.ctl.request("remove_instance", { ns });
    if (this.world().robots[ns]) this.write(ns, undefined);
    this.ctl.log(`removed ${ns}`);
  }

  /** Places the robot again after it was edited (what is in its folder now). */
  async reload(ns: string): Promise<void> {
    const entry = this.world().robots[ns];
    if (!entry) throw new Error(`${ns} is not in world.yaml`);
    this.editable(`reload ${ns}`);
    if (this.ctl.state.instances.some((i) => i.ns === ns)) await this.ctl.request("remove_instance", { ns });
    await this.place(ns, entry);
    this.ctl.log(`reloaded ${ns} from ${path.join(await this.root(), entry.robot)}`);
  }

  /** Brings the world (paused) to world.yaml: its robots (places the new ones, removes the ones no longer there, and
   *  places again those whose robot or pose changed) and its boxes likewise. Returns a line per change. */
  async apply(): Promise<string[]> {
    const w = this.world();
    const live = new Map(this.ctl.state.instances.map((i) => [i.ns, i]));
    const out: string[] = [];
    const boxes = ((await this.ctl.request("status")) as { objects?: Record<string, unknown> }).objects ?? {};
    for (const [name, now] of Object.entries(boxes)) {
      const want = w.objects[name];
      if (!want || JSON.stringify(want) !== JSON.stringify(now)) {
        await this.ctl.request("remove_box", { name });
        if (!want) out.push(`box ${name} removed`);
      }
    }
    for (const [name, o] of Object.entries(w.objects)) {
      if (JSON.stringify(boxes[name]) === JSON.stringify(o)) continue;
      await this.ctl.request("add_box", { name, size: o.box, position: o.position });
      out.push(`box ${name} at (${o.position.join(", ")}), size ${o.box.join(" × ")}`);
    }
    for (const [ns, inst] of live) {
      const want = w.robots[ns];
      const moved = want && (want.robot !== inst.robot || JSON.stringify(want.position) !== JSON.stringify(inst.position) ||
        want.yaw !== inst.yaw);
      if (!want || moved) {
        await this.ctl.request("remove_instance", { ns });
        out.push(`${ns} removed${moved ? " (placed again below)" : ""}`);
        live.delete(ns);
      }
    }
    for (const [ns, entry] of Object.entries(w.robots)) {
      if (live.has(ns)) continue;
      await this.place(ns, entry);
      out.push(`${ns} (${entry.robot}) placed at (${entry.position.join(", ")}), yaw ${entry.yaw}°`);
    }
    return out;
  }

  /** world.yaml's robots the world does not have (not placed when it started), one line each. */
  missing(): string[] {
    const live = new Set(this.ctl.state.instances.map((i) => i.ns));
    return this.saved.filter((s) => !live.has(s.ns)).map((s) => `${s.ns} (${s.robot} from ${s.folder})`);
  }

  /** The robots the extension remembered before world.yaml (its own list, per machine): those not in world.yaml yet. */
  legacy(): { folder: string; ns: string }[] {
    const old = this.memento.get<{ folder: string; ns: string }[]>(LEGACY_KEY, []);
    let robots: Record<string, WorldRobot> = {};
    try { robots = this.world().robots; } catch { return []; }
    return old.filter((s) => !robots[s.ns]);
  }

  /** Writes the remembered robots into world.yaml (each where world.yaml has room) and forgets the old list. */
  async adoptLegacy(): Promise<string[]> {
    const out: string[] = [];
    for (const s of this.legacy()) {
      try {
        const robot = loadRobotFolder(s.folder);
        checkRobotFolder(robot, s.folder, await this.root());
        this.write(s.ns, { robot: robot.name, position: freeSpot(this.world()), yaw: 0 });
        out.push(`${s.ns} (${robot.name})`);
      } catch (e) {
        out.push(`${s.ns} (${s.folder}): not added: ${(e as Error).message}`);
      }
    }
    await this.memento.update(LEGACY_KEY, undefined);
    return out;
  }
}
