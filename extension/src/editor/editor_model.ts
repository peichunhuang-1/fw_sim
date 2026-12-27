// World Editor snapshot assembly and comment-preserving YAML persistence (zero vscode dependencies).
// Undo and redo are in editor_history.ts, edits of the tree in scene_tree.ts, geometry and rows in editor_geometry.ts.

import { assetInfos, listLibraries } from "../assets/store";
import { errorMessage } from "../shared/format";
import { type LayoutEntry, type World, type WorldObject } from "../shared/types";
import {
  type EditorAssetSummary,
  type EditorProblem,
  type EditorSceneState,
  type EditorSnapshot,
  type ThingKind,
  type ThingRef,
  type Written,
} from "../shared/webview_protocol";
import { checkWorldFile } from "../world/check";
import { changeSection, editWorldFile, loadWorld } from "../world/io";
import { type Diagnostic } from "../world/lint";
import { checkEntry } from "../world/schema";
import { forYaml, layoutForYaml } from "../world/written";
import { SECTIONS } from "./scene_tree";

/** Builds a serializable snapshot for the World Editor webview from World + installed libraries. */
export function buildEditorSnapshot(
  world: World,
  globalAssetsRoot: string,
  now: Pick<EditorSnapshot, "files" | "runtime" | "canUndo" | "canRedo" | "options">,
): EditorSnapshot {
  const assets = new Map<string, EditorAssetSummary>(); // of one in both scopes the project's, which is listed first
  for (const { ref, manifest, scope } of listLibraries(world.folder, globalAssetsRoot).flatMap((lib) => lib.assets)) {
    if (assets.has(ref)) continue;
    const { id, name, category } = manifest;
    assets.set(ref, { ref, library: ref.split("/")[0], id, name, category, scope });
  }

  const problems: Record<string, EditorProblem[]> = {};
  const layoutNames = new Set(Object.keys(world.layout ?? {}));
  const kindOf = (d: Diagnostic, idx: number, top: string): ThingKind => {
    if (d.kinds?.[idx]) return d.kinds[idx];
    if (d.code === "missing_robot" || (d.code === "spawn_blocked" && idx === 0)) return "robot";
    return layoutNames.has(top) ? "layout" : "object";
  };
  try {
    const res = checkWorldFile(world.file, { assetsRoot: globalAssetsRoot, backend: now.runtime.backend });
    for (const d of [...res.errors, ...(res.warnings ?? []), ...(res.info ?? [])]) {
      const targets = d.objects.length ? d.objects : [""];
      targets.forEach((o, idx) => {
        const top = o.split("/")[0];
        const key = top ? `${kindOf(d, idx, top)}:${top}` : "";
        (problems[key] ??= []).push({ severity: d.severity, code: d.code, message: d.message });
      });
    }
  } catch (e) {
    (problems[""] ??= []).push({ severity: "error", code: "schema", message: errorMessage(e) });
  }

  const { objects, robots, layout = {}, views } = world;
  return {
    worldFile: world.file,
    worldName: world.name,
    version: world.version,
    ground: world.ground,
    scene: { objects, robots, layout, views },
    problems,
    assets: [...assets.values()],
    models: Object.fromEntries(assetInfos(world.folder, globalAssetsRoot)),
    ...now,
  };
}

/** Brings `objects`, `robots`, `layout` and `views` of world.yaml in line with `next`: what differs from `was` is
 * written. */
export function applySceneStateToWorldFile(
  file: string,
  next: EditorSceneState,
  was: EditorSceneState = sceneOf(loadWorld(file)),
): World {
  const each = <T>(all: Record<string, T>, written: (entry: T) => unknown) =>
    Object.fromEntries(Object.entries(all).map(([name, entry]) => [name, written(entry)]));
  return editWorldFile(file, (doc) => {
    changeSection(doc, "objects", each(was.objects, forYaml), each(next.objects, forYaml));
    changeSection(doc, "layout", each(was.layout, layoutForYaml), each(next.layout, layoutForYaml));
    changeSection(doc, "robots", was.robots, next.robots);
    changeSection(doc, "views", was.views, next.views);
  });
}

/** What the page says of a thing, checked as if world.yaml said it: what is half typed there is no entry yet. */
export function checkWritten({ kind, name }: ThingRef, entry: Written, file: string): Written {
  const written =
    kind === "object" ? forYaml(entry as WorldObject) : kind === "layout" ? layoutForYaml(entry as LayoutEntry) : entry;
  return checkEntry(SECTIONS[kind], name, written, file);
}

/** What of a world the editor edits, its own to change. */
export const sceneOf = ({ objects, robots, layout = {}, views }: World): EditorSceneState =>
  structuredClone({ objects, robots, layout, views });
