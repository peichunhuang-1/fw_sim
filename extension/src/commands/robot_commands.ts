// Robot import, keep, reload, and remove commands.

import * as vscode from "vscode";
import { loadRobotFolder, nextNs } from "../robot_yaml";
import { type Robots } from "../robots";
import { NAME, ROBOT_NAME_RULE } from "../shared/constants";
import { type CommandRunner, ui } from "../ui/dialogs";
import { type InstanceItem } from "../views/instances_view";
import { RepoItem } from "../views/repos_view";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { makeCommandRegistrar } from "./common";

export function registerRobotCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  robots: Robots,
  run: CommandRunner,
): void {
  const cmd = makeCommandRegistrar(ctx, run);

  cmd("fwSim.addRobot", "import robot", async (arg?: unknown) => {
    const root = await robots.root(); // before the dialog: robots come only from the root
    // from a robot's row in Shared robots & worlds: that robot
    const fromRow = arg instanceof RepoItem && arg.repo.kind === "robot" ? arg.repo.dir : undefined;
    const folder =
      fromRow ??
      (await ui.pickFolder({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: "Import robot",
        title: "A robot repository: a folder with robot.yaml at its root",
        defaultUri: vscode.Uri.file(root),
      }));
    if (!folder) return;
    const robot = loadRobotFolder(folder); // report a bad robot.yaml before asking anything else
    const used = new Set([...robots.saved.map((s) => s.ns), ...ctl.state.instances.map((i) => i.ns)]);
    const ns = await ui.ask({
      title: `Instance name for ${robot.name}`,
      prompt: "Its ROS namespace: topics are /<name>/<sensor> and /<name>/<actuator>/cmd",
      value: nextNs(used),
      validateInput: (v) => (!NAME.test(v) ? ROBOT_NAME_RULE : used.has(v) ? `${v} already exists` : undefined),
    });
    if (!ns) return;
    const others = robots.sameKind(robot.name);
    if (others.length) {
      const go = await ui.confirm(
        `There is already a ${robot.name} in the world (${others.join(", ")}). With two, a graph that names only ` +
          `the robot is refused: it must name the instance, with robots: <name>: { kind: ${robot.name}, instance: ${ns} } ` +
          `or fw launch --instance ${ns}.`,
        "Import anyway",
      );
      if (go !== "Import anyway") return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Placing ${robot.name} as ${ns}` },
      () => robots.add(folder, ns),
    );
  });

  const nsOf = async (item?: InstanceItem) =>
    item?.ns ??
    (await ui.pick(
      robots.saved.map((s) => s.ns),
      "Instance",
    ));

  cmd("fwSim.removeInstance", "remove robot", async (arg?: unknown) => {
    const ns = await nsOf(arg as InstanceItem | undefined);
    if (!ns) return;
    await robots.remove(ns);
    // world.yaml's views that follow it would follow nothing now
    const following = Object.entries(loadWorld(ctl.worldFile()).views)
      .filter(([, v]) => "follow" in v && v.follow === ns)
      .map(([n]) => n);
    if (!following.length) return;
    const yes = following.length === 1 ? "Remove the view" : "Remove the views";
    const pick = await ui.confirm(
      `${ns} is removed. world.yaml's ${following.length === 1 ? "view" : "views"} ${following.join(", ")} ${following.length === 1 ? "follows" : "follow"} it: remove ${following.length === 1 ? "it" : "them"} too?`,
      yes,
    );
    if (pick !== yes) return;
    for (const n of following) await vscode.commands.executeCommand("fwSim.removeView", n);
  });

  cmd("fwSim.keepInstance", "keep robot", async (arg?: unknown) => {
    const item = arg as InstanceItem | undefined;
    const ns = item?.ns;
    if (!ns) return;
    const inst = ctl.state.instances.find((i) => i.ns === ns);
    const root = await robots.root();
    const folder = await ui.pickFolder({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: "Keep",
      title: `The folder of ${inst?.robot ?? "the robot"} (${ns}) on this machine, to place it again on every start`,
      defaultUri: vscode.Uri.file(root),
    });
    if (folder) await robots.keep(ns, folder);
  });

  cmd("fwSim.reloadInstance", "reload robot", async (arg?: unknown) => {
    const ns = await nsOf(arg as InstanceItem | undefined);
    if (ns) {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Reloading ${ns}` },
        () => robots.reload(ns),
      );
    }
  });
}
