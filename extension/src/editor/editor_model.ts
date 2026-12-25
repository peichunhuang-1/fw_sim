// World Editor snapshot assembly and comment-preserving YAML persistence (zero vscode dependencies).
// Undo and redo are in editor_history.ts, geometry, rows and snapping in editor_geometry.ts.

import { assetsByRef, listLibraries } from "../assets/store";
import { type Vec3, type World, type WorldObject } from "../shared/types";
import { type EditorAssetSummary, type EditorProblem, type EditorSnapshot } from "../shared/webview_protocol";
import { checkWorldFile } from "../world/check";
import { changeSection, editWorldFile, forYaml, loadWorld } from "../world/io";
import { DEFAULT_OBJECT_BBOX, type EditorSceneState, estimateObjectBBox, expandWorldPieces } from "./editor_geometry";

/** Builds a serializable snapshot for the World Editor webview from World + installed libraries. */
export function buildEditorSnapshot(
  world: World,
  globalAssetsRoot: string,
  runtime: EditorSnapshot["runtime"],
  history: { canUndo: boolean; canRedo: boolean },
): EditorSnapshot {
  const libs = listLibraries(world.folder, globalAssetsRoot);
  const seenRefs = new Set<string>();
  const assets: EditorAssetSummary[] = [];
  const assetBboxes = new Map<string, Vec3>();
  for (const [ref, a] of assetsByRef(libs)) assetBboxes.set(ref, a.manifest.bbox ?? DEFAULT_OBJECT_BBOX);
  for (const lib of libs) {
    for (const a of lib.assets) {
      if (seenRefs.has(a.ref)) continue; // project scope precedes global scope in listLibraries
      seenRefs.add(a.ref);
      assets.push({
        ref: a.ref,
        library: lib.name,
        id: a.manifest.id,
        name: a.manifest.name,
        category: a.manifest.category,
        scope: lib.scope,
        bbox: a.manifest.bbox ?? DEFAULT_OBJECT_BBOX,
        static: a.manifest.static,
        placement: a.manifest.placement,
      });
    }
  }

  const objectBboxes: Record<string, Vec3> = {};
  for (const [name, obj] of Object.entries(world.objects)) {
    objectBboxes[name] = estimateObjectBBox(obj, assetBboxes);
  }

  const { expanded, pieces: layoutPieces } = expandWorldPieces(world, globalAssetsRoot, assetBboxes);
  const objects: Record<string, WorldObject> = {};
  for (const [name, obj] of Object.entries(world.objects)) {
    const z = expanded?.objects[name]?.position[2];
    objects[name] =
      (obj.autoZ || obj.on) && z !== undefined ? { ...obj, position: [obj.position[0], obj.position[1], z] } : obj;
  }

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

  return {
    worldFile: world.file,
    worldName: world.name,
    version: world.version,
    ground: world.ground,
    objects,
    robots: world.robots,
    objectBboxes,
    layoutPieces,
    problems,
    assets,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    runtime,
  };
}

/** Brings `objects`, `robots` and `layout` of world.yaml in line with `next`: what differs from `was` is written. */
export function applySceneStateToWorldFile(
  file: string,
  next: EditorSceneState,
  was: EditorSceneState = loadWorld(file),
): World {
  const written = (objects: World["objects"]) =>
    Object.fromEntries(Object.entries(objects).map(([name, o]) => [name, forYaml(o)]));
  return editWorldFile(file, (doc) => {
    changeSection(doc, "objects", written(was.objects), written(next.objects));
    changeSection(doc, "robots", was.robots, next.robots);
    if (next.layout) changeSection(doc, "layout", was.layout ?? {}, next.layout);
  });
}
