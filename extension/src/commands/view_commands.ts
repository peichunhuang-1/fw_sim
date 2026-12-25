// Spectator view commands: open existing view panels; add, edit and remove world.yaml's views.

import * as vscode from "vscode";
import { FOLLOW_OFFSET, NAME, NAME_RULE, VIEW_FOV, VIEW_MODES } from "../shared/constants";
import { type Vec3, type ViewMode, type WorldView as ViewSpec } from "../shared/types";
import { type CommandRunner, ui } from "../ui/dialogs";
import { type Viewers } from "../viewer";
import { type ViewsView } from "../views/views_view";
import { type WorldController } from "../world_controller";
import { loadWorld, setEntry } from "../world/io";
import { makeCommandRegistrar, parseVec3Input } from "./common";

export function registerViewCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  viewsView: ViewsView,
  viewers: Viewers,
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
  /** The robots a view can follow: world.yaml's, and those someone else placed. */
  const robotsToFollow = (): string[] =>
    [...new Set([...Object.keys(loadWorld(ctl.worldFile()).robots), ...ctl.state.instances.map((i) => i.ns)])].sort();
  /** Writes a view into world.yaml (undefined: removes it) and shows it at once, the world running or not. */
  const writeView = async (name: string, spec: ViewSpec | undefined, what: string): Promise<void> => {
    const file = ctl.worldFile();
    setEntry(file, "views", name, spec);
    out.appendLine(`world.yaml: view ${name} ${what}`);
    viewsView.reload();
    if (ctl.running) await ctl.request("set_views", { views: ctl.expand(loadWorld(file)).views });
  };

  cmd("fwSim.openView", "view", async (arg?: unknown) => {
    const name = await viewOf(arg, () => viewsView.getChildren().map((i) => i.view), "The view to show");
    if (name) viewers.open(name);
  });

  cmd("fwSim.addView", "add view", async () => {
    const w = loadWorld(ctl.worldFile());
    const fixed = "Fixed, looking at the origin";
    const free = "Free: moved with the mouse in its panel";
    const robotsIn = robotsToFollow();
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
    await writeView(name, view, `added, ${what} (edit it there)`);
    viewers.open(name);
  });

  const fmt = (v: number[]) => v.join(", ");
  const askVec = async (title: string, v: Vec3): Promise<Vec3 | undefined> => {
    const t = await ui.ask({
      title,
      value: fmt(v),
      prompt: "x, y, z in metres",
      validateInput: (s) => (parseVec3Input(s) ? undefined : "three numbers: x, y, z"),
    });
    return t ? parseVec3Input(t) : undefined;
  };
  const askNumber = async (title: string, v: number, wrong: (n: number) => string | undefined) => {
    const t = await ui.ask({
      title,
      value: String(v),
      validateInput: (s) => (s.trim() && Number.isFinite(Number(s)) ? wrong(Number(s)) : "a number"),
    });
    return t === undefined ? undefined : Number(t);
  };

  /** What there is to change of a view: a label with its value now, and what asks for the new one. */
  type Fields = Array<[string, () => Promise<ViewSpec | undefined>]>;

  const followFields = (name: string, v: Extract<ViewSpec, { follow: string }>): Fields => [
    [
      `Follow: ${v.follow}`,
      async () => {
        const fixed = "Fixed (stop following)";
        const others = robotsToFollow().filter((ns) => ns !== v.follow);
        const to = await ui.pick([...others, fixed], `What ${name} follows`);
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
        const offset = await askVec(`Where ${name} is, from ${v.follow}`, v.offset);
        return offset && { ...v, offset };
      },
    ],
    [
      `Smooth: ${v.smooth} s`,
      async () => {
        const smooth = await askNumber(`How slowly ${name} catches up, in seconds (0: at once)`, v.smooth, (n) =>
          n >= 0 ? undefined : "at least 0",
        );
        return smooth === undefined ? undefined : { ...v, smooth };
      },
    ],
  ];

  const fixedFields = (name: string, v: Extract<ViewSpec, { position: Vec3 }>): Fields => [
    [
      "Fixed: follow a robot instead",
      async () => {
        const robotsIn = robotsToFollow();
        if (!robotsIn.length) {
          void ui.info("fw sim: no robot in this world yet to follow. Import one first.");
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
        const position = await askVec(`Where ${name} is`, v.position);
        return position && { ...v, position };
      },
    ],
  ];

  /** One change to view `name`'s spec, picked from what it has; undefined when nothing was picked. */
  async function editOnce(name: string): Promise<ViewSpec | undefined> {
    const file = ctl.worldFile();
    const v = loadWorld(file).views[name];
    const fields: Fields = [
      ...("follow" in v ? followFields(name, v) : fixedFields(name, v)),
      [
        `Look at: (${fmt(v.look_at)})`,
        async () => {
          const from = "follow" in v ? `, from ${v.follow}` : "";
          const look_at = await askVec(`What ${name} looks at${from}`, v.look_at);
          return look_at && { ...v, look_at };
        },
      ],
      [
        `Field of view: ${v.fov}°`,
        async () => {
          const fov = await askNumber(`${name}'s field of view, in degrees`, v.fov, (n) =>
            n >= 1 && n <= 170 ? undefined : "from 1 to 170",
          );
          return fov === undefined ? undefined : { ...v, fov };
        },
      ],
    ];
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
    const chosen = fields.find(([l]) => l === which);
    const spec = chosen ? await chosen[1]() : undefined;
    // an undefined key is not written (link of the robot's base)
    return spec ? (JSON.parse(JSON.stringify(spec)) as ViewSpec) : undefined;
  }

  // what it follows and how, where it is, what it looks at: one change after another, until Escape
  cmd("fwSim.editView", "edit view", async (arg?: unknown) => {
    const name = await ownViewOf(arg, "The view to edit");
    if (!name) return;
    for (let spec = await editOnce(name); spec; spec = await editOnce(name)) await writeView(name, spec, "changed");
  });

  // world.yaml's views only: a robot's camera is its robot.yaml's, and goes with the robot
  cmd("fwSim.removeView", "remove view", async (arg?: unknown) => {
    const name = await ownViewOf(arg, "The view to remove from world.yaml");
    if (!name) return;
    viewers.panels.get(name)?.panel.dispose();
    await writeView(name, undefined, "removed");
  });
}
