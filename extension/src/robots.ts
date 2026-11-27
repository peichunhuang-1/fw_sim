// Robots imported into the world: a robot repository (a folder with robot.yaml at its root) placed
// as an instance. The list is remembered by the extension (the world container starts empty every
// time). The world container is started with every remembered repository bind-mounted read-only at
// /robots/<name> (docker.robotDir), so an edit in the repository is what the next Reload places.
// A robot imported while the world runs is not mounted yet (a mount needs a new container, and a
// restart would cost every fw launch its run): it is copied to the same path (docker cp) and placed
// at once, and mounted from the next Start; its Reload copies it again. One world holds one
// checkout per robot name: fw mounts the same repository at the same path (plan D10).

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { RobotMount, robotDir } from "./docker";
import { loadRobotFolder, NAME, nextNs, Robot } from "./robot_yaml";
import { WorldController } from "./world_controller";

export interface SavedRobot {
  folder: string; // on this machine
  ns: string;
  position?: [number, number, number];
}

const KEY = "fwSim.robots";

export class Robots {
  /** ns -> how its folder reached the world container this time: mounted, or copied in. */
  readonly via = new Map<string, "mount" | "copy">();

  constructor(private readonly ctl: WorldController, private readonly memento: vscode.Memento) {
    ctl.robotMounts = () => this.mounts();
  }

  /** The remembered repositories to mount, by robot name; a folder that is gone or whose robot.yaml
   *  does not load is left out (its sync says why). */
  mounts(): RobotMount[] {
    const out: RobotMount[] = [];
    for (const s of this.saved) {
      try {
        const name = loadRobotFolder(s.folder).name;
        if (!out.some((m) => m.name === name)) out.push({ folder: s.folder, name });
      } catch { /* reported when it is placed */ }
    }
    return out;
  }

  /** The world runs as another user in its container (the image's 1234), so it reads a mounted
   *  repository only when others may: the folder (searchable) and robot.yaml (readable). */
  private checkReadable(robot: Robot, folder: string) {
    const dir = fs.statSync(folder).mode, file = fs.statSync(robot.file).mode;
    if (!(dir & 0o005) || !(file & 0o004)) {
      throw new Error(`the world cannot read ${folder}: it runs as another user in its container, so the robot's ` +
        `folder and files must be readable by others (chmod -R o+rX ${folder})`);
    }
  }

  /** Refuses a second checkout of a robot name: /robots/<name> is one folder. */
  private checkOneCheckout(robot: Robot, folder: string) {
    for (const s of this.saved) {
      if (path.resolve(s.folder) === path.resolve(folder)) continue;
      let other: string | undefined;
      try { other = loadRobotFolder(s.folder).name; } catch { continue; }
      if (other === robot.name) {
        throw new Error(`robot ${robot.name} is already imported from ${s.folder} (${s.ns}); one world holds one checkout of a robot`);
      }
    }
  }

  get saved(): SavedRobot[] {
    return this.memento.get<SavedRobot[]>(KEY, []);
  }

  private async save(list: SavedRobot[]) {
    await this.memento.update(KEY, list);
    this.ctl.emit("change", this.ctl.state);
  }

  /** Places the folder's robot from its mount, or copies the folder in first when the container was
   *  started without it; returns the instance name. */
  private async place(robot: Robot, folder: string, ns: string, position?: [number, number, number]): Promise<string> {
    this.checkReadable(robot, folder);
    const name = this.ctl.state.config.containerName;
    const mounts = await this.ctl.docker.mounts(name);
    let dir = mounts.get(path.resolve(folder)) ?? mounts.get(fs.realpathSync(folder)); // docker reports a symlink resolved
    if (dir) {
      this.via.set(ns, "mount");
    } else {
      dir = robotDir(robot.name);
      const other = [...mounts].find(([, d]) => d === dir);
      if (other) throw new Error(`${dir} is ${other[0]}, mounted when the world started: restart the world to use ${folder}`);
      await this.ctl.docker.copyInto(name, folder, dir);
      this.via.set(ns, "copy");
      this.ctl.log(`${ns}: ${folder} is copied into the running world; it is mounted from the next Start`);
    }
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
    this.checkOneCheckout(robot, folder);
    this.checkReadable(robot, folder);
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
    this.checkOneCheckout(robot, folder);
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
    this.via.delete(ns);
    await this.save(this.saved.filter((s) => s.ns !== ns));
    this.ctl.log(`removed ${ns}${this.ctl.running ? " (its folder stays mounted until the world restarts)" : ""}`);
  }

  /** Places the robot again after it was edited: from its mount, or copied in again. */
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
