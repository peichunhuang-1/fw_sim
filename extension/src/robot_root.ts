// The robots root (the assets folder's robots/, assets_dir.ts) and a robot's folder in it: what must hold before the
// world places a robot. The root is mounted read-only at /robots, so a robot is at /robots/<its robot.yaml's name>
// in the world, the same path fw mounts the root at. Nothing here imports vscode.

import * as fs from "node:fs";
import * as path from "node:path";
import { loadRobotFolder } from "./robot_yaml";
import { RootProblem } from "./shared/errors";
import { errorMessage } from "./shared/format";
import { realPath } from "./shared/paths";
import { type Robot, type World } from "./shared/types";

/** The robots root is there and others may enter it: the world mounts it at /robots, fw mounts the same folder,
 *  and robots are placed only from it. A root that is not there is made (empty), as fw's dev container makes it. */
export function checkRoot(root: string): void {
  if (!root) throw new RootProblem("no robots root: the assets folder could not be found (is HOME set?)");
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    const mode = fs.statSync(root).mode;
    if ((mode & 0o005) !== 0o005) fs.chmodSync(root, (mode & 0o7777) | 0o005);
  } catch (e) {
    throw new RootProblem(`the robots root ${root} cannot be made or opened to others: ${errorMessage(e)}`);
  }
}

/** A robot's folder is a direct child of the root, named as its robot.yaml's name (/robots/<name> on both sides),
 *  and the world can read it. */
export function checkRobotFolder(robot: Robot, folder: string, root: string): void {
  if (path.dirname(realPath(folder)) !== realPath(root)) {
    throw new RootProblem(
      `${folder} is not in the robots root ${root}: copy or move it there as ${path.join(root, robot.name)}`,
    );
  }
  if (path.basename(path.resolve(folder)) !== robot.name) {
    throw new Error(
      `${folder} is in the robots root, so its name must be its robot.yaml's name ` +
        `(${robot.name}): rename the folder to ${robot.name}, or the robot to ${path.basename(path.resolve(folder))}`,
    );
  }
  checkReadable(robot, folder, root);
}

/** The world runs as another user in its container (the image's 1234), so it reads a robot's folder only when
 *  others may: the root and the folder (searchable) and robot.yaml (readable). */
export function checkReadable(robot: Robot, folder: string, root: string): void {
  if (!(fs.statSync(root).mode & 0o001)) {
    throw new Error(
      `the world cannot enter the robots root ${root}: it runs as another user in its container (chmod o+rx ${root})`,
    );
  }
  if (!(fs.statSync(folder).mode & 0o005) || !(fs.statSync(robot.file).mode & 0o004)) {
    throw new Error(
      `the world cannot read ${folder}: it runs as another user in its container, so the robot's ` +
        `folder and files must be readable by others (chmod -R o+rX ${folder})`,
    );
  }
}

/** Every robot of `world` is in the robots root, and the world can read it; throws what is wrong with the first that
 *  is not. */
export function checkWorldRobots(world: World, root: string): void {
  checkRoot(root);
  for (const [ns, { robot }] of Object.entries(world.robots)) {
    const folder = path.join(root, robot);
    if (!fs.existsSync(path.join(folder, "robot.yaml"))) {
      throw new Error(`${world.file}: ${ns} is a ${robot}, but the robots root ${root} has no ${robot}/robot.yaml`);
    }
    checkRobotFolder(loadRobotFolder(folder), folder, root);
  }
}

/** The kinds of robots in `world`, those the robots root has in order: what is wrong with another is for the world to
 *  say, which may have it from elsewhere. */
export function readableRobots(world: World, root: string): Robot[] {
  const out: Robot[] = [];
  for (const kind of new Set(Object.values(world.robots).map((r) => r.robot))) {
    try {
      out.push(loadRobotFolder(path.join(root, kind)));
    } catch {
      // not there, or not a robot
    }
  }
  return out;
}
