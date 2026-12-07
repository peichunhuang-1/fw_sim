// The robots root (fwSim.robotsRoot) and a robot's folder in it: what must hold before the world places a robot.
// The root is mounted read-only at /robots, so a robot is at /robots/<its robot.yaml's name> in the world, the
// same path fw mounts the root at (plan D10). Nothing here imports vscode.

import * as fs from "node:fs";
import * as path from "node:path";
import { RootProblem } from "./shared/errors";
import { realPath } from "./shared/paths";
import { Robot } from "./shared/types";

export { realPath as real };

/** The robots root must be set and there: the world mounts it at /robots, fw mounts the same folder, and robots
 *  are placed only from it. */
export function checkRoot(root: string): void {
  if (!root) {
    throw new RootProblem(
      "no robots root is set (fwSim.robotsRoot): set the folder that holds your robot repositories " +
        "(one folder per robot, named as its robot.yaml's name). The world mounts it at /robots; set the same folder for fw.",
    );
  }
  if (!fs.existsSync(root)) {
    throw new RootProblem(`the robots root ${root} (fwSim.robotsRoot) is not there: create it, or set another folder`);
  }
}

/** A robot's folder is a direct child of the root, named as its robot.yaml's name (/robots/<name> on both sides),
 *  and the world can read it. */
export function checkRobotFolder(robot: Robot, folder: string, root: string): void {
  if (path.dirname(realPath(folder)) !== realPath(root)) {
    throw new RootProblem(
      `${folder} is not in the robots root ${root}: move it there as ${path.join(root, robot.name)}, ` +
        "or set the robots root to the folder that holds it",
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
