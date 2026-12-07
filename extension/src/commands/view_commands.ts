// Spectator view commands: open existing view panels and add new views to world.yaml.

import * as vscode from "vscode";
import { FOLLOW_OFFSET, NAME, NAME_RULE, VIEW_FOV } from "../shared/constants";
import { WorldView as ViewSpec } from "../shared/types";
import { CommandHandler, CommandRunner, ui } from "../ui/dialogs";
import { Viewers } from "../viewer";
import { ViewsView } from "../views/views_view";
import { WorldController } from "../world_controller";
import { loadWorld, setEntry } from "../world_file";

export function registerViewCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  viewsView: ViewsView,
  viewers: Viewers,
  out: vscode.OutputChannel,
  run: CommandRunner,
): void {
  const cmd = (id: string, what: string, f: CommandHandler) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));

  cmd("fwSim.openView", "view", async (arg?: unknown) => {
    const typed = arg as string | { view: string } | undefined;
    let name = typeof typed === "string" ? typed : typed?.view;
    name =
      name ??
      (await ui.pick(
        viewsView.getChildren().map((i) => i.view),
        "The view to show",
      ));
    if (name) viewers.open(name);
  });

  cmd("fwSim.addView", "add view", async () => {
    const file = ctl.worldFile();
    const w = loadWorld(file);
    const fixed = "Fixed, looking at the origin";
    const robotsIn = [...new Set([...Object.keys(w.robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
    const how = await ui.pick([fixed, ...robotsIn.map((ns) => `Follow ${ns}`)], "A new view of world.yaml's");
    if (!how) return;
    const follow = how === fixed ? undefined : how.slice("Follow ".length);
    let n = 1;
    const base = follow ? `chase_${follow}` : "view";
    while (w.views[`${base}${n === 1 && follow ? "" : n}`]) n++;
    const suggested = `${base}${n === 1 && follow ? "" : n}`;
    const name = await ui.ask({
      title: "The view's name",
      value: suggested,
      validateInput: (v) => (!NAME.test(v) ? NAME_RULE : w.views[v] ? `${v} is in world.yaml already` : undefined),
    });
    if (!name) return;
    // every key written out, so world.yaml shows what there is to edit
    const view: ViewSpec = follow
      ? { follow, mode: "yaw", offset: FOLLOW_OFFSET, look_at: [0, 0, 0], smooth: 0.3, fov: VIEW_FOV }
      : { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: VIEW_FOV };
    setEntry(file, "views", name, view);
    out.appendLine(`world.yaml: view ${name}, ${follow ? `following ${follow}` : "fixed"} (edit it there)`);
    viewsView.reload();
    if (ctl.running) await ctl.request("set_views", { views: loadWorld(file).views });
    viewers.open(name);
  });
}
