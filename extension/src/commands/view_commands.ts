// Spectator view commands: open existing view panels; add, edit (in the World Editor) and remove world.yaml's views.

import type * as vscode from "vscode";
import { type WorldEditor } from "../editor/world_editor";
import { FOLLOW_OFFSET, NAME, NAME_RULE, VIEW_FOV } from "../shared/constants";
import { type WorldView as ViewSpec } from "../shared/types";
import { type CommandRunner, ui } from "../ui/dialogs";
import { type Viewers } from "../viewer";
import { type ViewsView } from "../views/views_view";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { makeCommandRegistrar } from "./common";

export function registerViewCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  viewsView: ViewsView,
  viewers: Viewers,
  editor: WorldEditor,
  out: vscode.OutputChannel,
  run: CommandRunner,
): void {
  const cmd = makeCommandRegistrar(ctx, run);

  /** The view a command is for: its row's, or the name another command gives; else picked among `names`. */
  const viewOf = async (arg: unknown, names: () => string[], title: string): Promise<string | undefined> => {
    if (typeof arg === "string") return arg;
    return (arg as { view?: string } | undefined)?.view ?? (await ui.pick(names(), title));
  };
  /** One of world.yaml's views, for a command that changes it. */
  const ownViewOf = async (arg: unknown, title: string): Promise<string | undefined> => {
    const views = loadWorld(ctl.worldFile()).views;
    const name = await viewOf(arg, () => Object.keys(views), title);
    if (name && !views[name]) throw new Error(`${name} is not one of world.yaml's views`);
    return name;
  };

  cmd("fwSim.openView", "view", async (arg?: unknown) => {
    const name = await viewOf(arg, () => viewsView.getChildren().map((i) => i.view), "The view to show");
    if (name) viewers.open(name);
  });

  cmd("fwSim.addView", "add view", async () => {
    const w = loadWorld(ctl.worldFile());
    const fixed = "Fixed, looking at the origin";
    const free = "Free: moved with the mouse in its panel";
    // world.yaml's, and those someone else placed
    const robotsIn = [...new Set([...Object.keys(w.robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
    const none = "Follow a robot… (no robot in this world yet)";
    const how = await ui.pick(
      [fixed, free, ...(robotsIn.length ? robotsIn.map((ns) => `Follow ${ns}`) : [none])],
      "A new view of world.yaml's",
    );
    if (!how) return;
    if (how === none) {
      void ui.info(
        "fw sim: a view can follow a robot of this world. Import a robot first (Robots, +), then add the view.",
      );
      return;
    }
    const follow = how === fixed || how === free ? undefined : how.slice("Follow ".length);
    const numbered = (n: number) => (follow ? `chase_${follow}${n === 1 ? "" : n}` : `view${n}`);
    let n = 1;
    while (w.views[numbered(n)]) n++;
    const name = await ui.ask({
      title: "The view's name",
      value: numbered(n),
      validateInput: (v) => (!NAME.test(v) ? NAME_RULE : w.views[v] ? `${v} is in world.yaml already` : undefined),
    });
    if (!name) return;
    // every key written out, so world.yaml shows what there is to edit
    const view: ViewSpec = follow
      ? { follow, mode: "yaw", offset: FOLLOW_OFFSET, look_at: [0, 0, 0], smooth: 0.3, fov: VIEW_FOV }
      : { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: VIEW_FOV, ...(how === free ? { free: true } : {}) };
    const what = follow ? `following ${follow}` : how === free ? "free (drag in its panel to move it)" : "fixed";
    await editor.place({ kind: "view", name }, view);
    out.appendLine(`world.yaml: view ${name} added, ${what}`);
    viewers.open(name);
  });

  cmd("fwSim.editView", "edit view", async (arg?: unknown) => {
    const name = await ownViewOf(arg, "The view to edit");
    if (name) editor.open({ kind: "view", name });
  });

  // world.yaml's views only: a robot's camera is its robot.yaml's, and goes with the robot
  cmd("fwSim.removeView", "remove view", async (arg?: unknown) => {
    const name = await ownViewOf(arg, "The view to remove from world.yaml");
    if (!name) return;
    viewers.panels.get(name)?.panel.dispose();
    await editor.remove([{ kind: "view", name }]);
    out.appendLine(`world.yaml: view ${name} removed`);
  });
}
