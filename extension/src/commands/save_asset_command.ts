// "Save as Asset": things of the world as an asset of a library (assets/save_asset.ts), and its pictures, which the
// authoring tools draw.

import * as fs from "node:fs";
import * as path from "node:path";
import type * as vscode from "vscode";
import { assetFolder, saveAsset } from "../assets/save_asset";
import { libraryName, listLibraries, sanitizeId, scopeRootDir } from "../assets/store";
import { authoringPython, ensureAuthoringPython, runAuthoring } from "../authoring/cli_bridge";
import { readConfig } from "../config";
import { NAME, NAME_RULE } from "../shared/constants";
import { count, errorMessage } from "../shared/format";
import { type World } from "../shared/types";
import { type ThingRef } from "../shared/webview_protocol";
import { ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { loadWorld } from "../world/io";
import { type CommandRegistrar, pickLibraryScope, thingFromArg } from "./common";

/** What the command was given, by the World Editor or an item of the Objects list; or else what is chosen here. */
async function thingsToSave(arg: unknown, { objects, layout = {} }: World): Promise<ThingRef[]> {
  if (Array.isArray(arg)) return arg as ThingRef[];
  const given = thingFromArg(arg);
  if (given) return [given];
  const rows = [
    ...Object.entries(objects).map(([name, { parent }]) => ({ ref: { kind: "object" as const, name }, parent })),
    ...Object.entries(layout).map(([name, { parent }]) => ({ ref: { kind: "layout" as const, name }, parent })),
  ].map(({ ref, parent }) => ({ label: ref.name, description: parent ? `in the frame of ${parent}` : "", ref }));
  if (!rows.length) throw new Error("world.yaml has no objects to save");
  const title = "What the asset is made of: these, with all that is in their frames";
  return ((await ui.pickItems(rows, { title })) ?? []).map(({ ref }) => ref);
}

/** The folder of a library that is there, or of a new one. */
async function pickLibrary({ folder }: World): Promise<string | undefined> {
  const { assetsRoot } = readConfig();
  const there = listLibraries(folder, assetsRoot).map(({ name, scope, assets, isGit, dir }) => ({
    label: name,
    description: `${scope}, ${count(assets.length, "asset")}`,
    detail: isGit ? "A Git repository: a later update can fail over files that are changed here" : undefined,
    dir,
  }));
  const fresh = { label: "$(add) New library…", dir: undefined };
  const pick = there.length ? await ui.pickItem([...there, fresh], { title: "Into which asset library" }) : fresh;
  if (!pick || pick.dir) return pick?.dir;
  const scope = await pickLibraryScope(folder, assetsRoot, { title: "Where the new library is" });
  if (!scope) return undefined;
  const name = await ui.ask({
    title: "Name of the new library",
    value: "local_assets",
    validateInput: (v) => (NAME.test(v) ? undefined : NAME_RULE),
  });
  return name && path.join(scopeRootDir(scope, folder, assetsRoot), name);
}

/** What it is to be called: as the asset of that library that the one thing is, or else as the thing. */
function pickId(library: string, [{ kind, name }]: ThingRef[], { objects }: World): Thenable<string | undefined> {
  const [from, id] = (kind === "object" && objects[name]?.asset?.split("/")) || [];
  return ui.ask({
    title: "Name of the asset",
    value: id && from === libraryName(library) ? id : sanitizeId(name),
    validateInput: (v) => (NAME.test(sanitizeId(v)) ? undefined : NAME_RULE),
  });
}

export function registerSaveAssetCommand(
  cmd: CommandRegistrar,
  deps: { ctl: WorldController; worldDir: string; out: vscode.OutputChannel; refreshWorldUi: () => void },
): void {
  const { ctl, worldDir, out, refreshWorldUi } = deps;

  const draw = async (python: string, ref: string, folder: string): Promise<void> => {
    await ui.withProgress(`fw sim: drawing ${ref}…`, () =>
      runAuthoring(python, worldDir, ["asset", "draw", ref, "--world", folder], { out }),
    );
    refreshWorldUi();
  };

  cmd("fwSim.saveAsAsset", "save as asset", async (arg?: unknown) => {
    const world = loadWorld(ctl.worldFile());
    const things = await thingsToSave(arg, world);
    if (!things.length) return;
    const library = await pickLibrary(world);
    const name = library && (await pickId(library, things, world));
    if (!library || !name) return;
    const id = sanitizeId(name);
    const replace = fs.existsSync(assetFolder(library, id));
    const says = `${libraryName(library)}/${id} is there already. Replace it? Every world that has it has the new one then.`;
    if (replace && !(await ui.confirm(says, "Replace"))) return;

    const { ref, dir, left } = saveAsset(world, things, { library, id, replace }, readConfig().assetsRoot);
    out.appendLine(`saved ${things.map((it) => it.name).join(", ")} as the asset ${ref} at ${dir}`);
    refreshWorldUi();
    const without = left.map((it) => it.name).join(", ");
    const done = `fw sim: saved ${ref}${without ? `, without ${without}: no robot or view can be part of an asset` : ""}`;
    const python = await authoringPython(worldDir);
    if (python) {
      const problem = await draw(python, ref, world.folder).then(() => "", errorMessage);
      if (problem) out.appendLine(`${ref} has no picture: ${problem}`);
      void ui.info(problem ? `${done}. Its picture could not be drawn: ${problem}` : done);
      return;
    }
    if (!(await ui.info(`${done}. It has no picture yet`, "Draw it"))) return;
    const installed = await ensureAuthoringPython(worldDir, out);
    if (installed) await draw(installed, ref, world.folder);
  });
}
