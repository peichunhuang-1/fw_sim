// Robots imported into the world: a robot repository (a folder with robot.yaml at its root) placed
// as an instance. The list is remembered by the extension (the world container starts empty every
// time), copied into the container with docker cp and placed again whenever the world starts.

import * as path from "node:path";
import * as vscode from "vscode";
import { containerDir } from "./docker";
import { loadRobotFolder, NAME, nextNs, Robot } from "./robot_yaml";
import { WorldController } from "./world_controller";

export interface SavedRobot {
  folder: string; // on this machine
  ns: string;
  position?: [number, number, number];
}

const KEY = "fwSim.robots";

export class Robots {
  constructor(private readonly ctl: WorldController, private readonly memento: vscode.Memento) {}

  get saved(): SavedRobot[] {
    return this.memento.get<SavedRobot[]>(KEY, []);
  }

  private async save(list: SavedRobot[]) {
    await this.memento.update(KEY, list);
    this.ctl.emit("change", this.ctl.state);
  }

  /** Copies the folder into the container and places it; returns the instance name. */
  private async place(robot: Robot, folder: string, ns: string, position?: [number, number, number]): Promise<string> {
    const dir = containerDir(folder, robot.name);
    const name = this.ctl.state.config.containerName;
    await this.ctl.docker.run(["exec", name, "rm", "-rf", dir]);
    await this.ctl.docker.copyInto(name, folder, dir);
    const yaml = `${dir}/${path.relative(folder, robot.file)}`;
    await this.ctl.request("add_instance", { robot_yaml: yaml, ns, position }, 300_000); // a big URDF takes a while
    return ns;
  }

  /** Imports a robot folder: checks robot.yaml, places it, remembers it. */
  async add(folder: string, ns?: string): Promise<string> {
    const robot = loadRobotFolder(folder);
    const used = new Set([...this.saved.map((s) => s.ns), ...this.ctl.state.instances.map((i) => i.ns)]);
    ns = ns || nextNs(used);
    if (!NAME.test(ns)) throw new Error(`instance name ${JSON.stringify(ns)}: use only [a-z0-9_]`);
    if (used.has(ns)) throw new Error(`instance ${ns} already exists`);
    if (this.ctl.running) await this.place(robot, folder, ns);
    await this.save([...this.saved, { folder, ns }]);
    this.ctl.log(`imported ${robot.name} from ${folder} as ${ns}${this.ctl.running ? "" : " (placed when the world starts)"}`);
    return ns;
  }

  /** An instance placed by someone else (not in the list): remember it, from its robot's folder on
   *  this machine, so it is placed again when the world starts. It stays where it is now. */
  async keep(ns: string, folder: string): Promise<void> {
    const inst = this.ctl.state.instances.find((i) => i.ns === ns);
    if (!inst) throw new Error(`${ns} is not in the world`);
    const robot = loadRobotFolder(folder);
    if (robot.name !== inst.robot) throw new Error(`${folder} is robot ${robot.name}, but ${ns} is a ${inst.robot}`);
    if (this.saved.some((s) => s.ns === ns)) return;
    await this.save([...this.saved, { folder, ns }]);
    this.ctl.log(`remembering ${ns} (${robot.name} from ${folder})`);
  }

  /** The other instances of the robot kind `name` (in the world or remembered): with more than one,
   *  a graph that names only the robot is refused, it must name the instance. */
  sameKind(name: string): string[] {
    const out = new Set(this.ctl.state.instances.filter((i) => i.robot === name).map((i) => i.ns));
    for (const s of this.saved) {
      try {
        if (loadRobotFolder(s.folder).name === name) out.add(s.ns);
      } catch { /* a folder that moved: not counted */ }
    }
    return [...out].sort();
  }

  async remove(ns: string): Promise<void> {
    if (this.ctl.running && this.ctl.state.instances.some((i) => i.ns === ns)) await this.ctl.request("remove_instance", { ns });
    await this.save(this.saved.filter((s) => s.ns !== ns));
    this.ctl.log(`removed ${ns}`);
  }

  /** Copies the folder again (after editing the robot) and places it again. */
  async reload(ns: string): Promise<void> {
    const s = this.saved.find((x) => x.ns === ns);
    if (!s) throw new Error(`${ns} was not imported from a folder`);
    const robot = loadRobotFolder(s.folder);
    if (this.ctl.state.instances.some((i) => i.ns === ns)) await this.ctl.request("remove_instance", { ns });
    await this.place(robot, s.folder, ns, s.position);
    this.ctl.log(`reloaded ${ns} from ${s.folder}`);
  }

  /** After the world starts (or the extension reconnects): places every remembered robot that is not
   *  in the world yet. Returns the failures, one line each. */
  async sync(): Promise<string[]> {
    const present = new Set(this.ctl.state.instances.map((i) => i.ns));
    const failed: string[] = [];
    for (const s of this.saved) {
      if (present.has(s.ns)) continue;
      try {
        await this.place(loadRobotFolder(s.folder), s.folder, s.ns, s.position);
      } catch (e) {
        failed.push(`${s.ns} (${s.folder}): ${(e as Error).message}`);
      }
    }
    return failed;
  }
}
