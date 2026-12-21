// worldc: the extension's own reading of world.yaml and the asset libraries, for tools outside VS Code (the fw-sim
// CLI and MCP server, world/fw_world/authoring/worldc.py, run it with node). Bundled by esbuild.mjs into
// world/fw_world/authoring/worldc.cjs, so the Python side never re-implements world.yaml.
//
//   node worldc.cjs check  <world.yaml> [--backend B] [--assets-root DIR]   checkWorld + assets + files + lint
//   node worldc.cjs wire   <world.yaml> [--backend B] [--robots-root DIR] [--assets-root DIR]   the WorldIR, host paths
//   node worldc.cjs assets [--world DIR] [--assets-root DIR]                 installed assets, with what lint knows
//   node worldc.cjs set    <world.yaml> <objects|robots|views|libraries|layout> <name> <json|null>   one entry
//
// Every command prints one JSON document on stdout; exit 0 when it could answer (check reports problems in it).

import * as path from "node:path";
import { robotsDir } from "../assets_dir";
import { listLibraries, resolveAsset } from "../assets/store";
import { InstalledAsset } from "../assets/types";
import { errorMessage } from "../shared/format";
import { assetInfos, expandWorld } from "../world/layout";
import { checkWorldFile, walkObjects } from "../world/check";
import { loadWorld, resolveObjectForWire, setEntry, wire } from "../world_file";

interface Args {
  cmd: string;
  pos: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): Args {
  const [cmd = "", ...rest] = argv;
  const pos: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      flags[a.slice(2)] = rest[i + 1] ?? "";
      i++;
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

const assetsRootOf = (f: Record<string, string>) => f["assets-root"] ?? process.env.FW_SIM_ASSETS_ROOT ?? "";
const robotsRootOf = (f: Record<string, string>) => f["robots-root"] ?? process.env.FW_SIM_ROBOTS_ROOT ?? robotsDir();

/** An installed asset as tools see it: where it is, how big, which way it faces, how it stands. */
export function assetEntry(a: InstalledAsset) {
  const m = a.manifest;
  return {
    ref: a.ref,
    name: m.name,
    category: m.category,
    tags: m.tags,
    scope: a.scope,
    bbox: m.bbox ?? null,
    front: m.front,
    placement: m.placement,
    surface_height: m.surface_height ?? null,
    clearance: m.clearance ?? null,
    layer: m.layer ?? null,
    collision: m.collision ?? null,
    static: m.static,
    version: m.version,
    models: Object.fromEntries(Object.entries(m.models).map(([k, v]) => [k, path.resolve(a.assetDir, v as string)])),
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
export function wireWorld(file: string, flags: Record<string, string>) {
  const w = loadWorld(file);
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

function main(argv: string[]): number {
  const { cmd, pos, flags } = parseArgs(argv);
  let out: unknown;
  switch (cmd) {
    case "check":
      if (!pos[0]) throw new Error("usage: worldc check <world.yaml>");
      out = check(pos[0], flags);
      break;
    case "wire":
      if (!pos[0]) throw new Error("usage: worldc wire <world.yaml>");
      out = wireWorld(pos[0], flags);
      break;
    case "assets": {
      const libs = listLibraries(flags.world, assetsRootOf(flags));
      out = {
        libraries: libs.map((l) => ({
          name: l.name,
          scope: l.scope,
          dir: l.dir,
          license: l.manifest.license ?? null,
          assets: l.assets.length,
        })),
        assets: libs.flatMap((l) => l.assets.map(assetEntry)),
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
      setEntry(file, section as "objects", name, entry === null ? undefined : entry);
      out = { ok: true, file: path.resolve(file), section, name };
      break;
    }
    default:
      throw new Error(`unknown command ${JSON.stringify(cmd)}: check, wire, assets or set`);
  }
  process.stdout.write(JSON.stringify(out, null, 1) + "\n");
  return 0;
}

// keep the resolver in the bundle's public surface (tests import it)
export { resolveObjectForWire };

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: errorMessage(e) }) + "\n");
    process.exitCode = 2;
  }
}
