// World Editor snapshot assembly and comment-preserving YAML persistence (zero vscode dependencies).
// Undo and redo are in editor_history.ts, edits of the tree in scene_tree.ts, geometry and rows in editor_geometry.ts.

import { assetsByRef, collectAssetRefs, listLibraries } from "../assets/store";
import { DEFAULT_OBJECT_BBOX } from "../shared/constants";
import { type Placed, type World, type WorldObject } from "../shared/types";
import { type EditorAssetSummary, type EditorProblem, type EditorSnapshot } from "../shared/webview_protocol";
import { checkWorldFile } from "../world/check";
import { changeSection, editWorldFile, forYaml, layoutForYaml, loadWorld } from "../world/io";
import { assetInfos, expandWorld, framesOf, putAt } from "../world/layout_expand";
import { type EditorSceneState } from "./scene_tree";

/** Builds a serializable snapshot for the World Editor webview from World + installed libraries. */
export function buildEditorSnapshot(
  world: World,
  globalAssetsRoot: string,
  now: Pick<EditorSnapshot, "runtime" | "canUndo" | "canRedo" | "options">,
): EditorSnapshot {
  const libs = listLibraries(world.folder, globalAssetsRoot);
  const assets = new Map<string, EditorAssetSummary>(); // of one in both scopes the project's, which is listed first
  for (const { ref, manifest, scope } of libs.flatMap((lib) => lib.assets)) {
    if (assets.has(ref)) continue;
    const { id, name, category, placement } = manifest;
    const bbox = manifest.bbox ?? DEFAULT_OBJECT_BBOX;
    assets.set(ref, {
      ref,
      library: ref.split("/")[0],
      id,
      name,
      category,
      scope,
      bbox,
      static: manifest.static,
      placement,
    });
  }

  let there = world; // as it is written, if it does not work out: the problems say why
  const held: string[] = [];
  try {
    const infos = assetInfos(world.folder, globalAssetsRoot);
    const frames = framesOf(world, infos);
    there = expandWorld(world, infos, frames);
    for (const [name, o] of Object.entries(there.objects)) {
      if (!o.parent) continue;
      held.push(name);
      there.objects[name] = putAt(o, frames.placed(name));
    }
  } catch {
    // checkWorldFile below comes to the same
  }
  const layout = world.layout ?? {};
  /** Those of `placed` that are in a section of world.yaml, with what it says of them for the editor alone. */
  const shown = <T extends Placed>(section: Record<string, Placed>, placed: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(section).flatMap(([name, { parent, locked }]) =>
        placed[name] ? [[name, { ...placed[name], parent, locked }] as const] : [],
      ),
    );

  const problems: Record<string, EditorProblem[]> = {};
  try {
    const res = checkWorldFile(world.file, { assetsRoot: globalAssetsRoot });
    for (const d of [...res.errors, ...(res.warnings ?? []), ...(res.info ?? [])]) {
      for (const o of d.objects.length ? d.objects : [""]) {
        const top = o.split("/")[0];
        (problems[top] ??= []).push({ severity: d.severity, code: d.code, message: d.message });
      }
    }
  } catch {
    // a world the editor could load checks; nothing to add otherwise
  }

  const byRef = assetsByRef(libs); // a world may call a library by another name
  const used = collectAssetRefs(there.objects).map((ref) => {
    const { bbox, placement } = byRef.get(ref)?.manifest ?? {};
    return [ref, { size: bbox ?? DEFAULT_OBJECT_BBOX, ground: placement === "ground" }] as const;
  });
  return {
    worldFile: world.file,
    worldName: world.name,
    version: world.version,
    ground: world.ground,
    objects: shown<WorldObject>(world.objects, there.objects),
    layout: shown<WorldObject>(layout, there === world ? {} : there.objects),
    robots: shown(world.robots, there.robots),
    written: { objects: world.objects, robots: world.robots, layout },
    held,
    problems,
    assets: [...assets.values()],
    models: Object.fromEntries(used),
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

/** What of a world the editor edits, its own to change. */
export const sceneOf = ({ objects, robots, layout = {}, views }: World): EditorSceneState =>
  structuredClone({ objects, robots, layout, views });
