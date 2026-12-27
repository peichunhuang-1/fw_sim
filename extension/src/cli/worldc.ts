// worldc: the extension's own reading of world.yaml and the asset libraries, for tools outside VS Code (the fw-sim
// CLI and MCP server, world/fw_world/authoring/worldc.py, run it with node). Bundled by esbuild.mjs into
// world/fw_world/authoring/worldc.cjs, so the Python side never re-implements world.yaml.
//
//   node worldc.cjs check  <world.yaml> [--backend B] [--assets-root DIR]   checkWorld + assets + files + lint
//   node worldc.cjs wire   <world.yaml> [--backend B] [--robots-root DIR] [--assets-root DIR]   the WorldIR, host paths
//   node worldc.cjs wire   --asset <library/id> [--world DIR] [--backend B] [--assets-root DIR]   with that alone in it
//   node worldc.cjs assets [--world DIR] [--assets-root DIR]                 installed assets, with what lint knows
//   node worldc.cjs set    <world.yaml> <objects|robots|views|libraries|layout> <name> <json|null>   one entry
//   node worldc.cjs save   <world.yaml> <json: SaveAsked> [--assets-root DIR]   things of it as an asset of a library
//
// Every command prints one JSON document on stdout; exit 0 when it could answer (check reports problems in it).

import * as path from "node:path";
import { parseArgs as parseCliArgs } from "node:util";
import { robotsDir } from "../assets_dir";
import { type SaveAs, saveAsset } from "../assets/save_asset";
import { assetInfos, assetsByRef, infosOf, listLibraries, resolveAsset } from "../assets/store";
import { type InstalledAsset } from "../assets/types";
import { WorldError } from "../shared/errors";
import { errorMessage } from "../shared/format";
import { type AssetInfo, type World, type WorldObject } from "../shared/types";
import { type ThingRef } from "../shared/webview_protocol";
import { checkWorldFile, walkObjects } from "../world/check";
import { loadWorld, setEntry } from "../world/io";
import { expandWorld } from "../world/layout_expand";
import { assetAt, assetProblems, writtenOut } from "../world/made_of";
import { checkWorld } from "../world/schema";
import { wire } from "../world/wire";

interface Args {
  cmd: string;
  pos: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const [cmd = "", ...rest] = argv;
  const { positionals, values } = parseCliArgs({
    args: rest,
    allowPositionals: true,
    options: {
      backend: { type: "string" },
      "assets-root": { type: "string" },
      "robots-root": { type: "string" },
      world: { type: "string" },
      asset: { type: "string" },
    },
  });
  const flags: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === "string") flags[k] = v;
  }
  return { cmd, pos: positionals, flags };
}

const assetsRootOf = (f: Record<string, string>) => f["assets-root"] ?? process.env.FW_SIM_ASSETS_ROOT ?? "";
const robotsRootOf = (f: Record<string, string>) => f["robots-root"] ?? process.env.FW_SIM_ROBOTS_ROOT ?? robotsDir();

/** What an asset is made of: its parts by the paths that `parts:` in a world has for them, each with its joint. */
function partsOf(asset: string, infos: Map<string, AssetInfo>): Record<string, Pick<WorldObject, "asset" | "joint">> {
  const out: Record<string, Pick<WorldObject, "asset" | "joint">> = {};
  const whole: WorldObject = { asset, position: [0, 0, 0] };
  walkObjects(writtenOut(whole, infos).group ?? {}, "", (path, { joint }) => {
    out[path] = { asset: assetAt(whole, `/${path}`, infos), joint };
  });
  return out;
}

/** An installed asset as tools see it: where it is, how big, which way it faces, how it stands. */
export function assetEntry(a: InstalledAsset, infos: Map<string, AssetInfo>) {
  const m = a.manifest;
  const { bbox, flaw } = infos.get(a.ref) ?? {};
  return {
    ref: a.ref,
    dir: a.assetDir,
    name: m.name,
    category: m.category,
    tags: m.tags,
    scope: a.scope,
    bbox: m.bbox ?? bbox ?? null,
    front: m.front,
    placement: m.placement,
    surface_height: m.surface_height ?? null,
    clearance: m.clearance ?? null,
    layer: m.layer ?? null,
    collision: m.collision ?? null,
    static: m.static,
    version: m.version,
    models: Object.fromEntries(Object.entries(m.models).map(([k, v]) => [k, path.resolve(a.assetDir, v)])),
    ...(m.object ? { parts: partsOf(a.ref, infos) } : {}),
    ...(flaw ? { flaw } : {}),
    thumbnail: m.thumbnail ?? null,
    views: m.views ?? null,
    license: m.license ?? null,
  };
}

/** checkWorld, then what checkWorld cannot see: assets that do not resolve, files that do not exist, lint. */
export function check(file: string, flags: Record<string, string>) {
  return checkWorldFile(file, {
    assetsRoot: assetsRootOf(flags),
    robotsRoot: robotsRootOf(flags),
    backend: flags.backend,
  });
}

/** The WorldIR with host paths: assets as their model for --backend, robots as <robots-root>/<robot>/robot.yaml. */
export function wireWorld(w: World, flags: Record<string, string>) {
  const root = assetsRootOf(flags);
  const robotsRoot = robotsRootOf(flags);
  const libs = listLibraries(w.folder, root);
  const ew = expandWorld(w, assetInfos(w.folder, root));
  const ir = wire(
    ew,
    (robot) => path.join(robotsRoot, robot, "robot.yaml"),
    (ref) => {
      const r = resolveAsset(ref, w.folder, root, flags.backend, libs);
      return { file: r.modelPath, collision: r.manifest.collision, static: r.manifest.static, mass: r.manifest.mass };
    },
    (rel) => (path.isAbsolute(rel) ? rel : path.resolve(w.folder, rel)),
  );
  // what was asked for, by object: the asset each came from (a picture or a check names it)
  const sources: Record<string, string> = {};
  walkObjects(ew.objects, "", (name, o) => {
    if (o.asset) sources[name] = o.asset;
  });
  return { ...ir, _sources: sources };
}

/** A world with an asset at its origin and nothing else. */
function worldOf(asset: string, folder = ""): World {
  const world = checkWorld({ fw_world: 1, objects: { asset: { asset, position: [0, 0, 0] } } }, "world.yaml");
  return { ...world, folder };
}

/** Which things to save, by their names, and as what. */
interface SaveAsked extends SaveAs {
  things: string[];
}

function save(file: string, { things, ...as }: SaveAsked, flags: Record<string, string>) {
  const w = loadWorld(file);
  const refs = things.map((name): ThingRef => {
    if (name in w.objects) return { kind: "object", name };
    if (name in (w.layout ?? {})) return { kind: "layout", name };
    throw new WorldError(`no object or layout entry is called ${name}`);
  });
  return saveAsset(w, refs, as, assetsRootOf(flags));
}

function main(argv: string[]): number {
  const { cmd, pos, flags } = parseArgs(argv);
  let out: unknown;
  switch (cmd) {
    case "check":
      if (!pos[0]) throw new Error("usage: worldc check <world.yaml>");
      out = check(pos[0], flags);
      break;
    case "wire":
      if (!pos[0] && !flags.asset) throw new Error("usage: worldc wire <world.yaml>, or --asset <library/id>");
      out = wireWorld(pos[0] ? loadWorld(pos[0]) : worldOf(flags.asset, flags.world), flags);
      break;
    case "assets": {
      const libs = listLibraries(flags.world, assetsRootOf(flags));
      const infos = infosOf(assetsByRef(libs));
      out = {
        libraries: libs.map((l) => ({
          name: l.name,
          scope: l.scope,
          dir: l.dir,
          license: l.manifest.license ?? null,
          assets: l.assets.length,
        })),
        assets: libs.flatMap((l) => l.assets.map((a) => assetEntry(a, infos))),
      };
      break;
    }
    case "set": {
      const [file, section, name, json] = pos;
      if (!file || !section || !name || json === undefined) {
        throw new Error("usage: worldc set <world.yaml> <objects|robots|views|libraries|layout> <name> <json|null>");
      }
      if (!["objects", "robots", "views", "libraries", "layout"].includes(section))
        throw new Error(`unknown section ${section}`);
      const entry = JSON.parse(json);
      setEntry(file, section as "objects", name, entry === null ? undefined : entry, (w) => {
        const wrong = assetProblems(w, assetInfos(w.folder, assetsRootOf(flags))).find((it) => it.name === name);
        if (wrong) throw new WorldError(wrong.message);
      });
      out = { ok: true, file: path.resolve(file), section, name };
      break;
    }
    case "save":
      if (!pos[0] || !pos[1]) throw new Error("usage: worldc save <world.yaml> <json>");
      out = save(pos[0], JSON.parse(pos[1]) as SaveAsked, flags);
      break;
    default:
      throw new Error(`unknown command ${JSON.stringify(cmd)}: check, wire, assets, set or save`);
  }
  process.stdout.write(JSON.stringify(out, null, 1) + "\n");
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: errorMessage(e) }) + "\n");
    process.exitCode = 2;
  }
}
