// The Shared robots & worlds section's commands (repos_view.ts): clone, import and create; open a world (in its own
// window, started there) or a robot's robot.yaml; and each repository's git operations (asset_repos.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  type AssetKind,
  type AssetStatus,
  checkBeforeDelete,
  checkoutAsset,
  cloneAsset,
  commitAsset,
  createWorld,
  deleteAsset,
  discardAsset,
  enclosingRepo,
  fetchAsset,
  importAsset,
  KINDS,
  logAsset,
  pullAsset,
  pushAsset,
  refsOf,
  rootOf,
  setRemote,
  tagAsset,
} from "../asset_repos";
import { type Robots } from "../robots";
import { NAME } from "../shared/constants";
import { type CommandRunner, ui } from "../ui/dialogs";
import { RepoGroup, RepoItem, type ReposView } from "../views/repos_view";
import { type WorldController } from "../world_controller";
import { makeCommandRegistrar } from "./common";

/** The world a window opened from this section starts when it comes up (globalState, cleared there). */
export const START_ON_OPEN = "fwSim.startOnOpen";

const repoOf = (arg: unknown): AssetStatus => {
  if (arg instanceof RepoItem) return arg.repo; // a context menu's
  if (arg && typeof arg === "object" && "dir" in arg && "kind" in arg) return arg as AssetStatus; // a row's click
  throw new Error("pick a robot or world in the Shared robots & worlds section");
};

async function kindOf(arg: unknown): Promise<AssetKind | undefined> {
  if (arg instanceof RepoGroup) return arg.kind;
  const pick = await ui.pick(["Robot", "World"], "A robot or a world?");
  return pick ? (pick === "Robot" ? "robot" : "world") : undefined;
}

export function registerRepoCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  robots: Robots,
  view: ReposView,
  run: CommandRunner,
): void {
  const cmd = makeCommandRegistrar(ctx, run);
  const busy = <T>(title: string, f: () => Promise<T>): Thenable<T> =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, f);
  /** Runs a git operation, then lists the folder again (also when it failed: it may have done part). */
  const op = async <T>(title: string, f: () => Promise<T>): Promise<T> => {
    try {
      return await busy(title, f);
    } finally {
      await view.reload();
    }
  };
  const inUse = (s: AssetStatus): boolean => {
    if (s.kind === "world") {
      const file = ctl.state.worldFile;
      return !!file && path.resolve(path.dirname(file)) === path.resolve(s.dir);
    }
    return robots.saved.some((r) => r.robot === s.name) || ctl.state.instances.some((i) => i.robot === s.name);
  };

  cmd("fwSim.repo.refresh", "refresh robots and worlds", () => view.reload());

  cmd("fwSim.repo.clone", "clone", async (arg) => {
    const kind = await kindOf(arg);
    if (!kind) return;
    const url = await ui.ask({
      title: `Clone a ${kind} from Git`,
      prompt: `The repository's URL (its root has ${KINDS[kind].file})`,
      placeHolder: "https://github.com/you/rover.git",
      ignoreFocusOut: true,
    });
    if (!url) return;
    const ref = await ui.ask({
      title: `Clone ${url}`,
      prompt: "A branch, tag or commit; empty: the remote's default branch",
      ignoreFocusOut: true,
    });
    if (ref === undefined) return;
    const name = await op(`fw sim: cloning ${url}`, () => cloneAsset(kind, url.trim(), ref.trim()));
    void ui.info(`fw sim: ${kind} ${name} cloned into ${path.join(rootOf(kind), name)}`);
  });

  cmd("fwSim.repo.import", "import", async (arg) => {
    const kind = await kindOf(arg);
    if (!kind) return;
    const src = await ui.pickFolder({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: `Import ${kind}`,
      title: `A ${kind}: a folder with ${KINDS[kind].file} at its root`,
    });
    if (!src) return;
    const how = await ui.confirmChoice(
      `Copy ${src} into the ${kind}s folder (it stays where it is), or move it there?`,
      "Copy",
      "Move",
    );
    if (!how) return;
    const move = how === "Move";
    if (move) {
      const parent = await enclosingRepo(src);
      if (
        parent &&
        !(await ui.confirm(
          `${src} is inside the git repository ${parent}: moving it deletes it there (a change to commit in ` +
            `${parent}). Move anyway?`,
          "Move",
        ))
      ) {
        return;
      }
    }
    const r = await op(`fw sim: importing ${src}`, () => importAsset(kind, src, { move }));
    void ui.info(`fw sim: ${kind} ${r.name} imported${r.note ? `: ${r.note}` : ""}`);
  });

  cmd("fwSim.repo.createWorld", "create world", async () => {
    const name = await ui.ask({
      title: "Create a world in the shared worlds folder",
      prompt: "Its name: lower-case letters, digits and _",
      validateInput: (v) =>
        !NAME.test(v)
          ? "lower-case letters, digits and _"
          : fs.existsSync(path.join(rootOf("world"), v))
            ? `there is a world named ${v} already`
            : undefined,
    });
    if (!name) return;
    await op(`fw sim: creating ${name}`, () => createWorld(name));
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(rootOf("world"), name, KINDS.world.file)));
  });

  cmd("fwSim.repo.fetchAll", "fetch all", async () => {
    const repos = view.all().filter((s) => s.repo && s.remote);
    const failed: string[] = [];
    await op(`fw sim: fetching ${repos.length} repositories`, () =>
      Promise.all(repos.map((s) => fetchAsset(s.dir).catch((e: Error) => failed.push(`${s.name}: ${e.message}`)))),
    );
    if (failed.length) throw new Error(`fetch failed for ${failed.join("; ")}`);
  });

  cmd("fwSim.repo.openWorld", "open world", async (arg) => {
    const s = repoOf(arg);
    if (s.problem) throw new Error(s.problem);
    await ctx.globalState.update(START_ON_OPEN, s.dir);
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(s.dir), { forceNewWindow: true });
  });
  cmd("fwSim.repo.openRobot", "open robot", async (arg) => {
    const s = repoOf(arg);
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(s.dir, KINDS.robot.file)));
  });
  cmd("fwSim.repo.reveal", "open folder", async (arg) => {
    await vscode.env.openExternal(vscode.Uri.file(repoOf(arg).dir));
  });

  cmd("fwSim.repo.fetch", "fetch", (arg) => op("fw sim: fetching", () => fetchAsset(repoOf(arg).dir)));
  cmd("fwSim.repo.pull", "pull", (arg) => op("fw sim: pulling", () => pullAsset(repoOf(arg).dir)));
  cmd("fwSim.repo.push", "push", (arg) => op("fw sim: pushing", () => pushAsset(repoOf(arg).dir)));

  cmd("fwSim.repo.commit", "commit", async (arg) => {
    const s = repoOf(arg);
    const message = await ui.ask({ title: `Commit ${s.name}`, prompt: `The message for ${s.changes} changed file(s)` });
    if (!message) return;
    await op("fw sim: committing", () => commitAsset(s.dir, message));
  });

  cmd("fwSim.repo.discard", "discard", async (arg) => {
    const s = repoOf(arg);
    const yes = await ui.confirm(
      `Throw away ${s.changes} change(s) of ${s.name} that are not committed, new files too? This cannot be undone.`,
      "Discard",
    );
    if (!yes || !(await ui.confirm(`Really discard the changes of ${s.name}?`, "Discard"))) return;
    await op("fw sim: discarding", () => discardAsset(s.dir));
  });

  cmd("fwSim.repo.switch", "switch", async (arg) => {
    const s = repoOf(arg);
    const NEW = "$(add) New branch from here…";
    const pick = await ui.pick([NEW, ...(await refsOf(s.dir))], `Switch ${s.name} to a branch, tag or commit`);
    if (!pick) return;
    if (pick === NEW) {
      const b = await ui.ask({ title: `New branch of ${s.name}`, prompt: "Its name" });
      if (b) await op("fw sim: switching", () => checkoutAsset(s.dir, b, true));
      return;
    }
    const ref = pick.startsWith("origin/") ? pick.slice("origin/".length) : pick;
    await op("fw sim: switching", () => checkoutAsset(s.dir, ref));
  });

  cmd("fwSim.repo.log", "history", async (arg) => {
    const s = repoOf(arg);
    const entries = await logAsset(s.dir);
    const pick = await ui.pickItem(
      entries.map((e) => ({ label: e.subject, description: `${e.sha} · ${e.date} · ${e.author}`, sha: e.sha })),
      { title: `History of ${s.name}: pick a commit to switch to it` },
    );
    if (pick) await op("fw sim: switching", () => checkoutAsset(s.dir, pick.sha));
  });

  cmd("fwSim.repo.tag", "tag", async (arg) => {
    const s = repoOf(arg);
    const tag = await ui.ask({ title: `Tag ${s.name} at ${s.head}`, prompt: "The tag (v1.0, …)" });
    if (tag) await op("fw sim: tagging", () => tagAsset(s.dir, tag));
  });

  cmd("fwSim.repo.setRemote", "set remote", async (arg) => {
    const s = repoOf(arg);
    const url = await ui.ask({
      title: `The remote of ${s.name}`,
      prompt: "origin's URL",
      value: s.remote ?? "",
      ignoreFocusOut: true,
    });
    if (url) await op("fw sim: setting the remote", () => setRemote(s.dir, url.trim()));
  });

  cmd("fwSim.repo.delete", "delete", async (arg) => {
    const s = repoOf(arg);
    const text =
      `Delete ${s.kind} ${s.name} from this computer (${s.dir})?` +
      (s.repo && s.remote ? `\n\nIt is compared with its remote (${s.remote}) first; the remote is not touched.` : "");
    if (!(await ui.confirm(text, "Delete"))) return;
    const risks = await busy(`fw sim: checking ${s.name} before deleting it`, () =>
      checkBeforeDelete(s.kind, s.dir, inUse(s)),
    );
    if (risks.length) {
      const again = `Deleting ${s.kind} ${s.name} cannot be undone:\n- ${risks.join("\n- ")}\n\nDelete it anyway?`;
      if (!(await ui.confirm(again, "Delete Anyway"))) return;
    }
    await op("fw sim: deleting", async () => deleteAsset(s.kind, s.dir));
  });
}
