// World authoring commands: the `fw-sim` tools from VS Code. Check the world (Problems panel), draw it, load-test it,
// import a whole kit, upgrade a library, fetch from Poly Haven, and set up the MCP server for an AI assistant.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { ensureAuthoringPython, mcpServerEntry, runAuthoring } from "../authoring/cli_bridge";
import { listLibraries } from "../assets/store";
import { type InstalledLibrary } from "../assets/types";
import { readConfig } from "../config";
import { NAME, NAME_RULE } from "../shared/constants";
import { count, errorMessage } from "../shared/format";
import { type CommandRunner, ui } from "../ui/dialogs";
import { type CheckResult } from "../world/check";
import { type WorldProblems } from "../world/world_problems";
import { type WorldController } from "../world_controller";
import { libraryFromArg, makeCommandRegistrar, pickLibraryScope, pickWorkspaceFolder } from "./common";

interface Preset {
  title?: string;
  scale?: number;
  url?: string;
}

interface AuthoringCtx {
  ctl: WorldController;
  problems: WorldProblems;
  out: vscode.OutputChannel;
  worldDir: string;
  refreshAssets: () => void;
  python: () => Promise<string>;
  busy: <T>(title: string, f: () => Promise<T>) => Thenable<T>;
  worldFolder: () => string;
  openImage: (file: string) => Thenable<unknown>;
  whereArgs: (lib: string) => Promise<string[] | undefined>;
}

async function cmdCheckWorld(a: AuthoringCtx): Promise<void> {
  const res = a.problems.update(a.ctl.worldFile()) as CheckResult;
  const n = res.errors.length + (res.warnings?.length ?? 0);
  await vscode.commands.executeCommand("workbench.actions.view.problems");
  void ui.info(
    n
      ? `fw sim: ${res.errors.length} error(s), ${res.warnings?.length ?? 0} warning(s) in world.yaml (Problems panel)`
      : "fw sim: world.yaml looks right",
  );
}

async function cmdRenderWorld(a: AuthoringCtx): Promise<void> {
  const view = await ui.pickItem(
    [
      { label: "Top", description: "from above, a plan", id: "top" },
      { label: "Iso", description: "from a corner, above", id: "iso" },
      { label: "Front", description: "from -Y", id: "front" },
      { label: "Side", description: "from +X", id: "side" },
    ],
    { title: "Draw the world (no simulator needed; problems outlined in red)" },
  );
  if (!view) return;
  const py = await a.python();
  const file = a.ctl.worldFile();
  const outFile = path.join(os.tmpdir(), `fw-sim-${path.basename(a.worldFolder())}-${view.id}.png`);
  const res = await a.busy("drawing the world…", () =>
    runAuthoring<{ image: string }>(py, a.worldDir, ["world", "render", file, "--view", view.id, "--out", outFile], {
      out: a.out,
    }),
  );
  await a.openImage(res.image);
}

async function cmdTestWorld(a: AuthoringCtx): Promise<void> {
  const backend = await ui.pickItem(
    [
      { label: "MuJoCo", description: "here, in the authoring environment", id: "mujoco", docker: false },
      {
        label: "MuJoCo in Docker",
        description: "a throw-away container of fw_sim's image",
        id: "mujoco",
        docker: true,
      },
      {
        label: "Genesis in Docker",
        description: "a throw-away container of fw_sim's image",
        id: "genesis",
        docker: true,
      },
    ],
    { title: "Load the world, step it 1 s, report what falls through, flies off or explodes" },
  );
  if (!backend) return;
  const py = await a.python();
  const file = a.ctl.worldFile();
  const pic = path.join(os.tmpdir(), `fw-sim-${path.basename(a.worldFolder())}-test.png`);
  const res = await a.busy(`loading the world in ${backend.label}…`, () =>
    runAuthoring<{
      ok: boolean;
      loaded: boolean;
      error?: string;
      moved?: Array<{ object: string; what: string }>;
      image?: string;
    }>(
      py,
      a.worldDir,
      ["world", "test", file, "--backend", backend.id, "--render", pic, ...(backend.docker ? ["--docker"] : [])],
      { out: a.out, okCodes: [1] },
    ),
  );
  a.out.appendLine(JSON.stringify(res, null, 1));
  if (!res.loaded) throw new Error(`the world did not load in ${backend.label}: ${res.error}`);
  const moved = res.moved ?? [];
  const msg = res.ok
    ? `fw sim: the world loads in ${backend.label} and stays put`
    : `fw sim: ${moved.length} object(s) moved in ${backend.label}: ${moved
        .slice(0, 3)
        .map((m) => `${m.object} ${m.what}`)
        .join("; ")}`;
  const pick = await (res.ok ? ui.info : ui.warn)(msg, ...(res.image ? ["Show picture"] : []), "Show log");
  if (pick === "Show picture" && res.image) await a.openImage(res.image);
  if (pick === "Show log") a.out.show(true);
}

async function cmdImportAssetPack(a: AuthoringCtx): Promise<void> {
  const py = await a.python();
  const presets = await runAuthoring<Record<string, Preset>>(py, a.worldDir, ["asset", "presets"], { out: a.out });
  const preset = await ui.pickItem(
    Object.entries(presets).map(([name, p]) => ({
      label: name,
      description: `${p.title ?? ""} (scale ${p.scale ?? 1})`,
      detail: p.url ? `download it from ${p.url}` : undefined,
    })),
    { title: "Which kit (its preset sets the scale, categories and placement of every model)" },
  );
  if (!preset) return;
  const picked = await ui.pickFile({
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: "Import this kit",
    title: `The ${preset.label} kit: its downloaded .zip, or the unpacked folder`,
    filters: { "Kit archive": ["zip"] },
  });
  if (!picked) return;
  const lib = await ui.ask({
    title: "Library name",
    value: preset.label.replace(/-/g, "_"),
    validateInput: (v) => (NAME.test(v) ? undefined : NAME_RULE),
  });
  if (!lib) return;
  const where = await a.whereArgs(lib);
  if (!where) return;
  const res = await a.busy(`importing the ${preset.label} kit (every model, every backend: minutes)…`, () =>
    runAuthoring<{ imported: unknown[]; skipped: unknown[] }>(
      py,
      a.worldDir,
      ["asset", "import-pack", picked, "--preset", preset.label, ...where],
      { out: a.out },
    ),
  );
  a.refreshAssets();
  void ui.info(
    `fw sim: imported ${res.imported.length} model(s) into ${lib}${res.skipped.length ? `, skipped ${res.skipped.length} (see the log)` : ""}`,
  );
}

/** Any installed library that has assets; undefined: none, after all. */
async function pickLibrary(a: AuthoringCtx, title: string): Promise<InstalledLibrary | undefined> {
  const world = a.ctl.state.worldFile ?? a.ctl.locate();
  const all = listLibraries(world ? path.dirname(world) : undefined, readConfig().assetsRoot);
  const libs = all.filter((lib) => lib.assets.length);
  if (!libs.length) throw new Error("no asset library is installed");
  if (libs.length === 1) return libs[0];
  const rows = libs.map((lib) => ({
    label: lib.name,
    description: `${lib.scope}, ${count(lib.assets.length, "asset")}`,
    detail: lib.dir,
    lib,
  }));
  return (await ui.pickItem(rows, { title }))?.lib;
}

async function cmdUpgradeLibrary(a: AuthoringCtx, given?: InstalledLibrary): Promise<void> {
  const lib = given ?? (await pickLibrary(a, "Whose assets to rebuild"));
  if (!lib) return;
  const all = lib.assets.length;
  const old = lib.assets.filter((asset) => asset.manifest.version === 1).length;
  const [every, some] = [`Rebuild all ${all}`, `Only the ${old} in the old format`];
  const git = lib.isGit ? " It is a Git repository: a later update can fail over files that are changed here." : "";
  const how = await ui.confirmChoice(
    `Rebuild the assets of ${lib.name}? Each one's models, size and pictures are made anew from the file it was ` +
      `imported from, so what was changed in them by hand is lost. The rest of its asset.yaml stays.${git}\n\n` +
      fs.realpathSync(lib.dir),
    every,
    ...(old && old < all ? [some] : []),
  );
  if (!how) return;
  const py = await a.python();
  const res = await a.busy(`rebuilding the assets of ${lib.name}…`, () =>
    runAuthoring<Record<"upgraded" | "skipped" | "failed", Array<{ asset: string; why: string }>>>(
      py,
      a.worldDir,
      ["asset", "upgrade", lib.dir, ...(how === every ? ["--overwrite"] : [])],
      { out: a.out },
    ),
  );
  a.refreshAssets();
  const done = `fw sim: rebuilt ${count(res.upgraded.length, "asset")} of ${lib.name}`;
  // of those in the new format nothing was asked, unless all were to be rebuilt
  const left = [...(how === every ? res.skipped : []), ...res.failed];
  if (!left.length) {
    void ui.info(done);
    return;
  }
  for (const { asset, why } of left) a.out.appendLine(`${lib.name}/${asset} is as it was: ${why}`);
  const names = left.slice(0, 5).map(({ asset }) => asset);
  const rest = left.length > names.length ? ` and ${left.length - names.length} more` : "";
  const tell = res.failed.length ? ui.warn : ui.info;
  const pick = await tell(`${done}, but not ${names.join(", ")}${rest}`, "Show log");
  if (pick) a.out.show(true);
}

async function cmdFetchPolyHaven(a: AuthoringCtx): Promise<void> {
  const words = await ui.ask({
    title: "Search Poly Haven's free (CC0) models",
    placeHolder: "chair, table, lamp, barrel…",
  });
  if (words === undefined) return;
  const py = await a.python();
  const found = await a.busy("searching Poly Haven…", () =>
    runAuthoring<Array<{ ref: string; name: string; categories: string[] }>>(
      py,
      a.worldDir,
      ["asset", "search", ...words.split(/\s+/).filter(Boolean)],
      { out: a.out },
    ),
  );
  if (!found.length) {
    void ui.info(`fw sim: nothing on Poly Haven for "${words}"`);
    return;
  }
  const pick = await ui.pickItem(
    found.map((f) => ({ label: f.name, description: f.ref, detail: f.categories.join(", "), ref: f.ref })),
    { title: "Poly Haven models are real size; their front faces -Y once imported (check its views)" },
  );
  if (!pick) return;
  const placement = await ui.pick(["floor", "on_top", "wall", "ground", "ceiling"], "How it is placed");
  if (!placement) return;
  const where = await a.whereArgs("polyhaven");
  if (!where) return;
  const res = await a.busy(`downloading and importing ${pick.label}…`, () =>
    runAuthoring<{ ref: string; bbox: number[]; views?: string }>(
      py,
      a.worldDir,
      ["asset", "fetch", pick.ref, ...where, "--placement", placement],
      { out: a.out },
    ),
  );
  a.refreshAssets();
  const act = await ui.info(
    `fw sim: imported ${res.ref} (${res.bbox.map((v) => v.toFixed(2)).join(" × ")} m)`,
    "Show its sides",
    ...(a.ctl.state.worldFile ? ["Place in world"] : []),
  );
  if (act === "Show its sides" && res.views) await a.openImage(res.views);
  if (act === "Place in world") await vscode.commands.executeCommand("fwSim.placeObject", { asset: res.ref });
}

async function cmdSetupMcp(a: AuthoringCtx): Promise<void> {
  const folder = await pickWorkspaceFolder(
    "Write .mcp.json in",
    () => new Error("open a folder first: .mcp.json goes at its root"),
  );
  if (!folder) return;
  const py = await a.python();
  const file = path.join(folder, ".mcp.json");
  let config: { mcpServers?: Record<string, unknown> } = {};
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(fs.readFileSync(file, "utf8")) as typeof config;
    } catch (e) {
      throw new Error(`${file} is not valid JSON (${errorMessage(e)}): fix it first`);
    }
  }
  const servers = config.mcpServers ?? {};
  if (servers["fw-sim"]) {
    const yes = await ui.confirm(`${file} already has an fw-sim server. Replace it?`, "Replace");
    if (!yes) return;
  }
  config.mcpServers = { ...servers, "fw-sim": mcpServerEntry(py, a.worldDir) };
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  a.out.appendLine(`wrote the fw-sim MCP server into ${file}`);
  const pick = await ui.info(
    "fw sim: an AI assistant that reads .mcp.json (Claude Code, for one) now has the fw-sim tools: asset list / " +
      "import, world check / render / test. It may ask you to approve the server once.",
    "Open .mcp.json",
  );
  if (pick) await vscode.window.showTextDocument(vscode.Uri.file(file));
}

export function registerAuthoringCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  problems: WorldProblems,
  out: vscode.OutputChannel,
  run: CommandRunner,
  refreshAssets: () => void,
): void {
  const cmd = makeCommandRegistrar(ctx, run);
  const worldDir = path.join(ctx.extensionPath, "dist", "world");
  const a: AuthoringCtx = {
    ctl,
    problems,
    out,
    worldDir,
    refreshAssets,
    python: async () => {
      const py = await ensureAuthoringPython(worldDir, out);
      if (!py) throw new vscode.CancellationError();
      return py;
    },
    busy: <T>(title: string, f: () => Promise<T>) => ui.withProgress(`fw sim: ${title}`, f),
    worldFolder: () => path.dirname(ctl.worldFile()),
    openImage: (file: string) => vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file)),
    whereArgs: async (lib: string) => {
      const world = ctl.state.worldFile ?? ctl.locate();
      const scope = await pickLibraryScope(world ? path.dirname(world) : undefined, readConfig().assetsRoot, {
        title: "Into which library scope",
        skipIfSingle: true,
      });
      if (!scope) return undefined;
      return scope === "project" && world ? ["--world", path.dirname(world), "--lib", lib] : ["--global", "--lib", lib];
    },
  };

  cmd("fwSim.checkWorld", "check world", () => cmdCheckWorld(a));
  cmd("fwSim.renderWorld", "draw world", () => cmdRenderWorld(a));
  cmd("fwSim.testWorld", "load-test world", () => cmdTestWorld(a));
  cmd("fwSim.importAssetPack", "import asset kit", () => cmdImportAssetPack(a));
  cmd("fwSim.upgradeLibrary", "upgrade asset library", (row) => cmdUpgradeLibrary(a, libraryFromArg(row)));
  cmd("fwSim.fetchPolyHaven", "get a Poly Haven model", () => cmdFetchPolyHaven(a));
  cmd("fwSim.setupMcp", "set up MCP", () => cmdSetupMcp(a));
}
