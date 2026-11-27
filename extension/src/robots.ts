// Robots imported into the world: a robot repository (a folder with robot.yaml at its root) placed
// as an instance. The list is remembered by the extension (the world container starts empty every
// time). The robot repositories live under one root on this machine (fwSim.robotsRoot, one folder
// per robot named as its robot.yaml's name), which the world mounts read-only at /robots when it
// starts: a robot under it is placed from /robots/<name> at once, without copying or a restart, and
// an edit in its folder is what the next Reload places. fw mounts the same root at the same path
// (plan D10). A robot folder outside the root is copied in (docker cp, to /tmp/fw_sim/robots/<name>);
// its Reload copies it again. One world holds one checkout per robot name.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { copyDir, IN_CONTAINER, robotDir } from "./docker";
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

  /** Told once per session when a robot is copied in because its folder is outside the root. */
  notify: (text: string) => void = () => undefined;
  private told = false;

  constructor(private readonly ctl: WorldController, private readonly memento: vscode.Memento) {}

  /** The robots root's direct child that `folder` is, or undefined when it is elsewhere. */
  private underRoot(folder: string, root = this.ctl.state.config.robotsRoot): boolean {
    if (!root) return false;
    const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    return path.dirname(real(folder)) === real(root);
  }

  /** Under the root, a robot's folder is named as its robot.yaml's name: /robots/<name> on both sides. */
  private checkName(robot: Robot, folder: string) {
    if (this.underRoot(folder) && path.basename(path.resolve(folder)) !== robot.name) {
      throw new Error(`${folder} is under the robots root, so its name must be its robot.yaml's name ` +
        `(${robot.name}): rename the folder to ${robot.name}, or the robot to ${path.basename(path.resolve(folder))}`);
    }
  }

  /** The world runs as another user in its container (the image's 1234), so it reads a robot's
   *  folder only when others may: the folder (searchable) and robot.yaml (readable). */
  private checkReadable(robot: Robot, folder: string) {
    const dir = fs.statSync(folder).mode, file = fs.statSync(robot.file).mode;
    const root = this.underRoot(folder) ? fs.statSync(this.ctl.state.config.robotsRoot).mode : 0o005;
    if (!(root & 0o001)) {
      throw new Error(`the world cannot enter the robots root ${this.ctl.state.config.robotsRoot}: it runs as another user ` +
        `in its container (chmod o+rx ${this.ctl.state.config.robotsRoot})`);
    }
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

  /** Places the folder's robot: from the mounted root when the folder is under it, else copied in
   *  first; returns the instance name. */
  private async place(robot: Robot, folder: string, ns: string, position?: [number, number, number]): Promise<string> {
    this.checkReadable(robot, folder);
    this.checkName(robot, folder);
    const name = this.ctl.state.config.containerName;
    const root = [...(await this.ctl.docker.mounts(name))].find(([, d]) => d === IN_CONTAINER.robots)?.[0];
    let dir: string;
    if (root && this.underRoot(folder, root)) {
      dir = robotDir(robot.name);
      this.via.set(ns, "mount");
    } else {
      dir = copyDir(robot.name);
      await this.ctl.docker.copyInto(name, folder, dir);
      this.via.set(ns, "copy");
      const configured = this.ctl.state.config.robotsRoot;
      const why = !configured ? "no robots root is set (fwSim.robotsRoot)"
        : this.underRoot(folder) ? `the world was started before ${configured} was there; it is mounted from the next Start`
        : `it is not under the robots root ${configured}`;
      this.ctl.log(`${ns}: ${folder} is copied into the world: ${why}`);
      if (!this.told && configured && !this.underRoot(folder)) {
        this.told = true;
        this.notify(`fw sim copied ${robot.name} into the world because ${folder} is not under the robots root ${configured}. ` +
          `Put it there as ${path.join(configured, robot.name)} and it is mounted instead: no copy, and fw reads the same files.`);
      }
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
    this.checkName(robot, folder);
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
    this.ctl.log(`removed ${ns}`);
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
