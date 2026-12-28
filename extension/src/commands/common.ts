// Shared command registration, prompt helpers, and typed TreeItem argument extractors.

import * as vscode from "vscode";
import { effectiveAssetsRoot } from "../assets/store";
import { type InstalledLibrary } from "../assets/types";
import { type AssetScope, type Vec3 } from "../shared/types";
import { type ThingRef } from "../shared/webview_protocol";
import { type CommandHandler, type CommandRunner, ui } from "../ui/dialogs";
import { type AssetTreeItem } from "../views/assets_view";

export type CommandRegistrar = (id: string, what: string, f: CommandHandler) => void;

/** Creates a command registrar that wraps every handler with unified error handling and registers its disposable. */
export function makeCommandRegistrar(ctx: vscode.ExtensionContext, run: CommandRunner): CommandRegistrar {
  return (id, what, f) => {
    ctx.subscriptions.push(vscode.commands.registerCommand(id, run(what, f)));
  };
}

/** The library that a command was given by its row in the sidebar; undefined: it came from elsewhere. */
export const libraryFromArg = (arg: unknown): InstalledLibrary | undefined =>
  (arg as AssetTreeItem | undefined)?.library;

/** The thing of the world that a command was given: by its row in the Objects list, or the name of an object. */
export function thingFromArg(arg: unknown): ThingRef | undefined {
  if (typeof arg === "string") return { kind: "object", name: arg };
  return (arg as { ref?: ThingRef } | undefined)?.ref;
}

/** Parses three finite numbers separated by whitespace or commas (e.g. "1, 2, 3" or "1 2 3"). */
export function parseVec3Input(raw: string): Vec3 | undefined {
  const parts = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

/** Prompts for project vs global Asset Library scope; auto-selects global if skipIfSingle is true and no world is open. */
export async function pickLibraryScope(
  worldFolder: string | undefined,
  assetsRoot: string,
  opts: { title?: string; skipIfSingle?: boolean } = {},
): Promise<AssetScope | undefined> {
  const globalDir = effectiveAssetsRoot(assetsRoot);
  const items: Array<vscode.QuickPickItem & { scope: AssetScope }> = [];
  if (worldFolder) {
    items.push({
      label: "$(folder) Project library",
      description: "<world>/libraries (overrides global, portable with this world)",
      scope: "project",
    });
  }
  items.push({
    label: "$(globe) Global library",
    description: `${globalDir} (shared across all worlds)`,
    scope: "global",
  });
  if (opts.skipIfSingle && items.length === 1) return items[0].scope;
  const pick = await ui.pickItem(items, { title: opts.title ?? "Select Asset Library scope" });
  return pick?.scope;
}

/** Returns the single open workspace folder, or prompts the user when multiple folders are open. */
export async function pickWorkspaceFolder(title: string, makeEmptyError: () => Error): Promise<string | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  if (!folders.length) throw makeEmptyError();
  return folders.length === 1 ? folders[0] : ui.pick(folders, title);
}
