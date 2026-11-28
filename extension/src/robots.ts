// Robots imported into the world: a robot repository (a folder with robot.yaml at its root) placed
// as an instance. The list is remembered by the extension (the world container starts empty every
// time). The robot repositories live under one root on this machine (fwSim.robotsRoot, required,
// one folder per robot named as its robot.yaml's name), which the world mounts read-only at /robots
// when it starts: a robot is placed from /robots/<name>, and an edit in its folder is what the next
// Reload places. fw mounts the same root at the same path (plan D10). A robot folder outside the
// root is refused: move it under the root, or set the root to the folder that holds it. One world
// holds one checkout per robot name.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "./config";
import { robotDir, RootProblem } from "./docker";
import { loadRobotFolder, NAME, nextNs, Robot, ROBOT_NAME_RULE } from "./robot_yaml";
import { checkRoot, WorldController } from "./world_controller";

export interface SavedRobot {
  folder: string; // on this machine
  ns: string;
}

const KEY = "fwSim.robots";
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

export class Robots {
  constructor(private readonly ctl: WorldController, private readonly memento: vscode.Memento) {}

  /** The robots root robots are placed from: the setting's folder, which must be there and, while
   *  the world runs, be what the world has at /robots. Throws a RootProblem otherwise. */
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

  /** A robot's folder is a direct child of the root, named as its robot.yaml's name (/robots/<name>
   *  on both sides), and the world can read it. */
  private checkFolder(robot: Robot, folder: string, root: string) {
    if (path.dirname(real(folder)) !== real(root)) {
      throw new RootProblem(`${folder} is not in the robots root ${root}: move it there as ${path.join(root, robot.name)}, ` +
        "or set the robots root to the folder that holds it");
    }
    if (path.basename(path.resolve(folder)) !== robot.name) {
      throw new Error(`${folder} is in the robots root, so its name must be its robot.yaml's name ` +
        `(${robot.name}): rename the folder to ${robot.name}, or the robot to ${path.basename(path.resolve(folder))}`);
    }
    this.checkReadable(robot, folder, root);
  }

  /** The world runs as another user in its container (the image's 1234), so it reads a robot's
   *  folder only when others may: the root and the folder (searchable) and robot.yaml (readable). */
  private checkReadable(robot: Robot, folder: string, root: string) {
    if (!(fs.statSync(root).mode & 0o001)) {
      throw new Error(`the world cannot enter the robots root ${root}: it runs as another user in its container (chmod o+rx ${root})`);
    }
    if (!(fs.statSync(folder).mode & 0o005) || !(fs.statSync(robot.file).mode & 0o004)) {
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

  /** Places the folder's robot from /robots/<name>; returns the instance name. */
  private async place(robot: Robot, folder: string, ns: string): Promise<string> {
    this.checkFolder(robot, folder, await this.root());
    const yaml = `${robotDir(robot.name)}/${path.relative(folder, robot.file)}`;
    await this.ctl.request("add_instance", { robot_yaml: yaml, ns }, 300_000); // a big URDF takes a while
    return ns;
  }

  /** Imports a robot folder: checks robot.yaml, places it, remembers it. */
  async add(folder: string, ns?: string): Promise<string> {
    const robot = loadRobotFolder(folder);
    const used = new Set([...this.saved.map((s) => s.ns), ...this.ctl.state.instances.map((i) => i.ns)]);
    ns = ns || nextNs(used);
    if (!NAME.test(ns)) throw new Error(`instance name '${ns}': ${ROBOT_NAME_RULE}`);
    if (used.has(ns)) throw new Error(`instance ${ns} already exists`);
    this.checkOneCheckout(robot, folder);
    this.checkFolder(robot, folder, await this.root());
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
    this.checkFolder(robot, folder, await this.root());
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

  /** Places the robot again after it was edited (what is in its folder now). */
  async reload(ns: string): Promise<void> {
    const s = this.saved.find((x) => x.ns === ns);
    if (!s) throw new Error(`${ns} was not imported from a folder`);
    const robot = loadRobotFolder(s.folder);
    if (this.ctl.state.instances.some((i) => i.ns === ns)) await this.ctl.request("remove_instance", { ns });
    await this.place(robot, s.folder, ns);
    this.ctl.log(`reloaded ${ns} from ${s.folder}`);
  }

  /** After the world starts (or the extension reconnects): places every remembered robot that is not
   *  in the world yet. Returns the failures, one line each (`root`: the robots root is the reason). */
  async sync(): Promise<{ text: string; root: boolean }[]> {
    const present = new Set(this.ctl.state.instances.map((i) => i.ns));
    const failed: { text: string; root: boolean }[] = [];
    for (const s of this.saved) {
      if (present.has(s.ns)) continue;
      try {
        await this.place(loadRobotFolder(s.folder), s.folder, s.ns);
      } catch (e) {
        failed.push({ text: `${s.ns} (${s.folder}): ${(e as Error).message}`, root: e instanceof RootProblem });
      }
    }
    return failed;
  }
}
