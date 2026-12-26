// The whole world check that needs no simulator: world.yaml's own rules, layout, assets and files that must exist,
// robots that must exist, then lint (overlaps, spawns, heights). worldc (fw-sim world check) and the extension's
// Problems panel both run it.

import * as fs from "node:fs";
import * as path from "node:path";
import { assetInfos, listLibraries, resolveAsset } from "../assets/store";
import { WorldError } from "../shared/errors";
import { errorMessage } from "../shared/format";
import { type World, type WorldObject } from "../shared/types";
import { loadWorld } from "./io";
import { expandWorld, framesOf } from "./layout_expand";
import { type Diagnostic, lintOpenings, lintWorld } from "./lint";

/** Every object, group children as parent/child. */
export function walkObjects(
  objects: Record<string, WorldObject>,
  prefix: string,
  f: (name: string, o: WorldObject) => void,
) {
  for (const [n, o] of Object.entries(objects)) {
    const name = prefix ? `${prefix}/${n}` : n;
    f(name, o);
    if (o.group) walkObjects(o.group, name, f);
  }
}

export interface CheckOptions {
  assetsRoot: string;
  robotsRoot?: string;
  /** Check the models this backend would load. */
  backend?: string;
}

/** A world check's answer (`fw-sim world check --json` gives the same, plus the backend's own checks). */
export interface CheckResult {
  ok: boolean;
  file: string;
  objects?: number;
  robots?: number;
  errors: Diagnostic[];
  warnings?: Diagnostic[];
  info?: Diagnostic[];
}

/** Why a backend cannot load a model file (MuJoCo and Genesis do not read USD: a v1 asset made for Isaac). */
export function unloadable(file: string, backend: string | undefined): string | undefined {
  if ((backend === "mujoco" || backend === "genesis") && /\.usd[acz]?$/i.test(file)) {
    return `is USD, which ${backend === "mujoco" ? "MuJoCo" : "Genesis"} cannot load`;
  }
  return undefined;
}

/** checkWorld, then what checkWorld cannot see: assets that do not resolve, files that do not exist, lint. */
export function checkWorldFile(file: string, opts: CheckOptions): CheckResult {
  const errors: Diagnostic[] = [];
  let w: World;
  try {
    w = loadWorld(file);
  } catch (e) {
    if (!(e instanceof WorldError)) throw e;
    return {
      ok: false,
      file: path.resolve(file),
      errors: [{ severity: "error", code: "schema", message: e.message, objects: [] }],
    };
  }
  const root = opts.assetsRoot;
  const libs = listLibraries(w.folder, root);
  const infos = assetInfos(w.folder, root);
  let ew: World;
  const left: Diagnostic[] = [];
  try {
    const frames = framesOf(w, infos);
    ew = expandWorld(w, infos, frames);
    for (const [name, v] of Object.entries(w.views)) {
      if ("follow" in v || !v.parent || !frames.moves(v.parent)) continue;
      left.push({
        severity: "warning",
        code: "left_behind",
        message: `views.${name}: ${v.parent} moves while the world runs, and the view does not go with it: it stays where that is at the start`,
        objects: [name],
      });
    }
  } catch (e) {
    return {
      ok: false,
      file: w.file,
      errors: [{ severity: "error", code: "layout", message: errorMessage(e), objects: [] }],
    };
  }
  walkObjects(ew.objects, "", (name, o) => {
    if (o.asset) {
      try {
        const r = resolveAsset(o.asset, w.folder, root, opts.backend, libs);
        const why = unloadable(r.modelPath, opts.backend);
        if (why) {
          errors.push({
            severity: "error",
            code: "backend_model",
            message:
              `${name}: ${o.asset}'s model ${path.basename(r.modelPath)} ${why}: rebuild its library for every backend ` +
              "(fw-sim asset upgrade <library folder>, or fw sim: Upgrade Asset Library)",
            objects: [name],
          });
        }
      } catch (e) {
        errors.push({
          severity: "error",
          code: "missing_asset",
          message: `${name}: ${errorMessage(e)}`,
          objects: [name],
        });
      }
    }
    if (o.file) {
      const f = path.isAbsolute(o.file) ? o.file : path.resolve(w.folder, o.file);
      if (!fs.existsSync(f)) {
        errors.push({
          severity: "error",
          code: "missing_file",
          message: `${name}: file ${o.file} not found (${f})`,
          objects: [name],
        });
      }
    }
  });
  const robotsRoot = opts.robotsRoot;
  if (robotsRoot) {
    for (const [ns, r] of Object.entries(w.robots)) {
      const y = path.join(robotsRoot, r.robot, "robot.yaml");
      if (!fs.existsSync(y)) {
        errors.push({
          severity: "error",
          code: "missing_robot",
          message: `robots.${ns}: ${y} not found`,
          objects: [ns],
        });
      }
    }
  }
  // a room is one thing with its walls; what the others lay out is many
  const rows = Object.entries(w.layout ?? {}).flatMap(([name, entry]) => ("room" in entry ? [] : [name]));
  const diagnostics = lintWorld(ew, infos, { rows: new Set(rows) });
  const all = [...errors, ...diagnostics, ...lintOpenings(w), ...left];
  return {
    ok: !all.some((d) => d.severity === "error"),
    file: w.file,
    objects: Object.keys(ew.objects).length,
    robots: Object.keys(w.robots).length,
    errors: all.filter((d) => d.severity === "error"),
    warnings: all.filter((d) => d.severity === "warning"),
    info: all.filter((d) => d.severity === "info"),
  };
}

/** The line of an object path (a/b/c) in world.yaml's text: each part searched for as a key below the last one. */
export function lineOf(text: string, objectPath: string): number {
  const lines = text.split(/\r?\n/);
  let from = 0;
  let found = -1;
  let indent = -1;
  for (const part of objectPath.split("/")) {
    const key = new RegExp(`^(\\s*)(?:-\\s+)?${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`);
    let hit = -1;
    for (let i = from; i < lines.length; i++) {
      const m = key.exec(lines[i]);
      if (m && m[1].length > indent) {
        hit = i;
        indent = m[1].length;
        break;
      }
    }
    if (hit < 0) break; // a layout's generated child (row/3): stay at the layout entry
    found = hit;
    from = hit + 1;
  }
  return Math.max(found, 0);
}

/** The line a problem belongs on: its first object's, else the entry its message names ("<file>: objects.desk.box
 * must be ..." is on desk's line), else the first. */
export function problemLine(text: string, d: Pick<Diagnostic, "objects" | "message">): number {
  if (d.objects.length) return lineOf(text, d.objects[0]);
  const m = /(?:^|:\s)((?:objects|robots|views|layout|libraries)\.[A-Za-z0-9_./-]*[A-Za-z0-9_])/.exec(d.message);
  return m ? lineOf(text, m[1].replace(/\./g, "/")) : 0;
}
