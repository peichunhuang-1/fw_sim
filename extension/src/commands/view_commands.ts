// Spectator view commands: open existing view panels; add, edit and remove world.yaml's views.

import * as vscode from "vscode";
import { FOLLOW_OFFSET, NAME, NAME_RULE, VIEW_FOV, VIEW_MODES } from "../shared/constants";
import { Vec3, ViewMode, WorldView as ViewSpec } from "../shared/types";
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
    const free = "Free: moved with the mouse in its panel";
    const robotsIn = [...new Set([...Object.keys(w.robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
    const none = "Follow a robot… (no robot in this world yet)";
    const how = await ui.pick(
      [fixed, free, ...(robotsIn.length ? robotsIn.map((ns) => `Follow ${ns}`) : [none])],
      "A new view of world.yaml's",
    );
    if (!how) return;
    if (how === none) {
      void vscode.window.showInformationMessage(
        "fw sim: a view can follow a robot of this world. Import a robot first (Robots, +), then add the view.",
      );
      return;
    }
    const follow = how === fixed || how === free ? undefined : how.slice("Follow ".length);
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
      : { position: [-4, -4, 3], look_at: [0, 0, 0.5], fov: VIEW_FOV, ...(how === free ? { free: true } : {}) };
    setEntry(file, "views", name, view);
    const what = follow ? `following ${follow}` : how === free ? "free (drag in its panel to move it)" : "fixed";
    out.appendLine(`world.yaml: view ${name}, ${what} (edit it there)`);
    viewsView.reload();
    if (ctl.running) await ctl.request("set_views", { views: loadWorld(file).views });
    viewers.open(name);
  });

  const fmt = (v: number[]) => v.join(", ");
  const parseVec = (text: string): Vec3 | undefined => {
    const n = text
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    return n.length === 3 && n.every(Number.isFinite) ? (n as Vec3) : undefined;
  };
  const askVec = (title: string, v: Vec3) =>
    ui.ask({
      title,
      value: fmt(v),
      prompt: "x, y, z in metres",
      validateInput: (t) => (parseVec(t) ? undefined : "three numbers: x, y, z"),
    });
  const askNumber = (title: string, v: number, ok: (n: number) => string | undefined) =>
    ui.ask({
      title,
      value: String(v),
      validateInput: (t) => (Number.isFinite(Number(t)) ? ok(Number(t)) : "a number"),
    });

  /** One change to view `name`'s spec, picked from what it has; undefined when nothing was picked. */
  async function editOnce(file: string, name: string): Promise<ViewSpec | undefined> {
    const w = loadWorld(file);
    const v = w.views[name];
    const robotsIn = [...new Set([...Object.keys(w.robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
    const fields: [string, () => Promise<ViewSpec | undefined>][] = [];
    if ("follow" in v) {
      fields.push(
        [
          `Follow: ${v.follow}`,
          async () => {
            const fixed = "Fixed (stop following)";
            const to = await ui.pick([...robotsIn.filter((ns) => ns !== v.follow), fixed], `What ${name} follows`);
            if (!to) return undefined;
            if (to === fixed) return { position: [-4, -4, 3], look_at: v.look_at, fov: v.fov };
            return { ...v, follow: to, link: undefined };
          },
        ],
        [
          `Link: ${v.link ?? "(the robot's base)"}`,
          async () => {
            const t = await ui.ask({
              title: `The link of ${v.follow} that ${name} follows`,
              value: v.link ?? "",
              prompt: "empty: the robot's base",
            });
            return t === undefined ? undefined : { ...v, link: t.trim() || undefined };
          },
        ],
        [
          `Mode: ${v.mode}`,
          async () => {
            const m = await ui.pick(
              [...VIEW_MODES],
              `How ${name} turns with ${v.follow} (full: all of it; yaw: its heading; world: not at all)`,
            );
            return m ? { ...v, mode: m as ViewMode } : undefined;
          },
        ],
        [
          `Offset: (${fmt(v.offset)})`,
          async () => {
            const t = await askVec(`Where ${name} is, from ${v.follow}`, v.offset);
            return t ? { ...v, offset: parseVec(t)! } : undefined;
          },
        ],
        [
          `Smooth: ${v.smooth} s`,
          async () => {
            const t = await askNumber(`How slowly ${name} catches up, in seconds (0: at once)`, v.smooth, (n) =>
              n >= 0 ? undefined : "at least 0",
            );
            return t ? { ...v, smooth: Number(t) } : undefined;
          },
        ],
      );
    } else {
      fields.push(
        [
          "Fixed: follow a robot instead",
          async () => {
            if (!robotsIn.length) {
              void vscode.window.showInformationMessage(
                "fw sim: no robot in this world yet to follow. Import one first.",
              );
              return undefined;
            }
            const to = await ui.pick(robotsIn, `What ${name} follows`);
            return to
              ? { follow: to, mode: "yaw", offset: FOLLOW_OFFSET, look_at: [0, 0, 0], smooth: 0.3, fov: v.fov }
              : undefined;
          },
        ],
        [
          v.free ? "Free: stop moving it with the mouse" : "Fixed: move it with the mouse instead (free)",
          async () => {
            const { free: _, ...rest } = v;
            return v.free ? rest : { ...rest, free: true };
          },
        ],
        [
          `Position: (${fmt(v.position)})${v.free ? " (where it starts)" : ""}`,
          async () => {
            const t = await askVec(`Where ${name} is`, v.position);
            return t ? { ...v, position: parseVec(t)! } : undefined;
          },
        ],
      );
    }
    fields.push(
      [
        `Look at: (${fmt(v.look_at)})`,
        async () => {
          const t = await askVec(`What ${name} looks at${"follow" in v ? `, from ${v.follow}` : ""}`, v.look_at);
          return t ? { ...v, look_at: parseVec(t)! } : undefined;
        },
      ],
      [
        `Field of view: ${v.fov}°`,
        async () => {
          const t = await askNumber(`${name}'s field of view, in degrees`, v.fov, (n) =>
            n >= 1 && n <= 170 ? undefined : "from 1 to 170",
          );
          return t ? { ...v, fov: Number(t) } : undefined;
        },
      ],
    );
    const openYaml = "Open world.yaml…";
    const which = await ui.pick([...fields.map(([l]) => l), openYaml], `Edit the view ${name}`);
    if (!which) return undefined;
    if (which === openYaml) {
      const doc = await vscode.workspace.openTextDocument(file);
      const line = doc
        .getText()
        .split("\n")
        .findIndex((l) => new RegExp(`^\\s+${name}:`).test(l));
      const at = new vscode.Position(Math.max(line, 0), 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(at, at) });
      return undefined;
    }
    const spec = await fields.find(([l]) => l === which)![1]();
    // an undefined key is not written (link of the robot's base)
    return spec ? (JSON.parse(JSON.stringify(spec)) as ViewSpec) : undefined;
  }

  // what it follows and how, where it is, what it looks at: one change after another, until Escape
  cmd("fwSim.editView", "edit view", async (arg?: unknown) => {
    const file = ctl.worldFile();
    const typed = arg as string | { view: string } | undefined;
    const name =
      (typeof typed === "string" ? typed : typed?.view) ??
      (await ui.pick(Object.keys(loadWorld(file).views), "The view to edit"));
    if (!name) return;
    if (!loadWorld(file).views[name]) throw new Error(`${name} is not one of world.yaml's views`);
    for (;;) {
      const spec = await editOnce(file, name);
      if (!spec) return;
      setEntry(file, "views", name, spec);
      out.appendLine(`world.yaml: view ${name} changed`);
      viewsView.reload();
      if (ctl.running) await ctl.request("set_views", { views: loadWorld(file).views });
    }
  });

  // world.yaml's views only: a robot's camera is its robot.yaml's, and goes with the robot
  cmd("fwSim.removeView", "remove view", async (arg?: unknown) => {
    const file = ctl.worldFile();
    const typed = arg as string | { view: string } | undefined;
    const name =
      (typeof typed === "string" ? typed : typed?.view) ??
      (await ui.pick(Object.keys(loadWorld(file).views), "The view to remove from world.yaml"));
    if (!name) return;
    if (!loadWorld(file).views[name]) throw new Error(`${name} is not one of world.yaml's views`);
    viewers.panels.get(name)?.panel.dispose();
    setEntry(file, "views", name, undefined);
    out.appendLine(`world.yaml: view ${name} removed`);
    viewsView.reload();
    if (ctl.running) await ctl.request("set_views", { views: loadWorld(file).views });
  });
}
