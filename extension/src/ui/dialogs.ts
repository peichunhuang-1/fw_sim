// Dialog wrappers (injectable by test/vscode) and unified command error recovery.

import * as vscode from "vscode";
import { PauseProblem, RootProblem, WorldProblem } from "../shared/errors";
import { errorMessage } from "../shared/format";
import { WorldController } from "../world_controller";

/** The dialogs the commands open: mutable fields so the VS Code tests (test/vscode) can answer them. */
export const ui = {
  pickFolder: async (o: vscode.OpenDialogOptions): Promise<string | undefined> =>
    (await vscode.window.showOpenDialog(o))?.[0]?.fsPath,
  pickFile: async (o: vscode.OpenDialogOptions): Promise<string | undefined> =>
    (await vscode.window.showOpenDialog(o))?.[0]?.fsPath,
  ask: (o: vscode.InputBoxOptions): Thenable<string | undefined> => vscode.window.showInputBox(o),
  confirm: (text: string, yes: string): Thenable<string | undefined> =>
    vscode.window.showWarningMessage(text, { modal: true }, yes),
  confirmChoice: (text: string, ...choices: string[]): Thenable<string | undefined> =>
    vscode.window.showWarningMessage(text, { modal: true }, ...choices),
  pick: (items: string[], title: string): Thenable<string | undefined> => vscode.window.showQuickPick(items, { title }),
  /** A pick among items with descriptions (a world template). */
  pickItem: <T extends vscode.QuickPickItem>(items: T[], o: vscode.QuickPickOptions): Thenable<T | undefined> =>
    vscode.window.showQuickPick(items, o),
  /** Multi-select quick pick among items with descriptions. */
  pickItems: <T extends vscode.QuickPickItem>(
    items: T[],
    o: Omit<vscode.QuickPickOptions, "canPickMany">,
  ): Thenable<T[] | undefined> => vscode.window.showQuickPick(items, { ...o, canPickMany: true }),
  info: (text: string, ...actions: string[]): Thenable<string | undefined> =>
    vscode.window.showInformationMessage(text, ...actions),
  warn: (text: string, ...actions: string[]): Thenable<string | undefined> =>
    vscode.window.showWarningMessage(text, ...actions),
  error: (text: string, ...actions: string[]): Thenable<string | undefined> =>
    vscode.window.showErrorMessage(text, ...actions),
  withProgress: <T>(
    title: string,
    task: (
      progress: vscode.Progress<{ message?: string; increment?: number }>,
      token: vscode.CancellationToken,
    ) => Thenable<T>,
    cancellable = false,
  ): Thenable<T> =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable }, task),
};

export type CommandHandler = (...args: unknown[]) => Promise<unknown>;
export type CommandRunner = (what: string, f: CommandHandler) => (...args: unknown[]) => Promise<void>;

export interface RecoveryDeps {
  ctl: WorldController;
  out: vscode.OutputChannel;
  setRoot: () => Promise<boolean>;
  createWorld: () => Promise<void>;
}

/** Wraps async commands with unified logging and actionable error recovery buttons. */
export function createCommandRunner(deps: RecoveryDeps): CommandRunner {
  const { ctl, out, setRoot, createWorld } = deps;
  const run: CommandRunner =
    (what, f) =>
    async (...args: unknown[]): Promise<void> => {
      try {
        await f(...args);
      } catch (e) {
        if (e instanceof vscode.CancellationError) return; // the user said no on the way
        const msg = errorMessage(e);
        out.appendLine(`${what}: ${msg}`);
        const set = "Set robots root…";
        const restart = "Restart the world";
        const pause = "Pause the world";
        const create = "Create a default world here";
        const open = "Open a folder…";
        const choose = "Pick the world";
        const actions =
          e instanceof RootProblem
            ? [...(e.restart ? [restart] : []), set]
            : e instanceof PauseProblem
              ? [pause]
              : e instanceof WorldProblem
                ? e.candidates.length > 1
                  ? [choose]
                  : [create, open]
                : [];
        const pick = await ui.error(`fw sim: ${what}: ${msg}`, ...actions, "Show log");
        if (pick === set) {
          if (await setRoot()) await run(what, f)(...args);
        } else if (pick === restart) {
          await run("restart", async () => {
            await ctl.stop();
            await ctl.start();
          })();
        } else if (pick === pause) {
          await ctl.request("pause");
          await run(what, f)(...args);
        } else if (pick === choose) {
          const file = await ui.pick((e as WorldProblem).candidates, "The world of this window");
          if (file) {
            ctl.chosen = file;
            await run(what, f)(...args);
          }
        } else if (pick === create) {
          await run("create world", createWorld)();
        } else if (pick === open) {
          await vscode.commands.executeCommand("workbench.action.files.openFolder");
        } else if (pick) {
          out.show(true);
        }
      }
    };
  return run;
}

/** Shows a non-blocking warning when the world is automatically paused, offering a one-click Resume action. */
export function notifyAutoPaused(message: string): void {
  void Promise.resolve(ui.warn(message, "Resume")).then((pick) => {
    if (pick === "Resume") void vscode.commands.executeCommand("fwSim.resume");
  });
}
