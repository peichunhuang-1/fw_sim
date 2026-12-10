// World Editor snapshot assembly and comment-preserving YAML persistence (zero vscode dependencies).
// History lives in editor_history.ts; geometry/layout/snapping helpers live in editor_geometry.ts.

import * as fs from "node:fs";
import { isMap, parseDocument, YAMLMap } from "yaml";
import { listLibraries } from "../assets/store";
import { WorldError } from "../shared/errors";
import { Vec3, World, WorldObject } from "../shared/types";
import { EditorAssetSummary, EditorProblem, EditorSnapshot } from "../shared/webview_protocol";
import { checkWorldFile } from "../world/check";
import { checkWorld, forYaml } from "../world_file";
import { DEFAULT_OBJECT_BBOX, estimateObjectBBox, expandWorldPieces } from "./editor_geometry";
import { EditorSceneState } from "./editor_history";

export {
  arrangeObjects,
  arrayObject,
  createPaletteObject,
  DEFAULT_OBJECT_BBOX,
  estimateObjectBBox,
  expandWorldPieces,
  flattenPieces,
  nextUniqueName,
  roundNum,
  snapToWall,
  snapValue,
  wallSegments,
} from "./editor_geometry";
export type { ArrangeOp, LayoutPiece, PrimitivePaletteKind, WallSegment } from "./editor_geometry";
export { EditorHistory } from "./editor_history";
export type { EditorSceneState } from "./editor_history";
export type { EditorAssetSummary, EditorProblem, EditorSnapshot };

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
  for (const lib of libs) {
    for (const a of lib.assets) {
      if (seenRefs.has(a.ref)) continue; // project scope precedes global scope in listLibraries
      seenRefs.add(a.ref);
      const bbox: Vec3 = a.manifest.bbox ?? DEFAULT_OBJECT_BBOX;
      assetBboxes.set(a.ref, bbox);
      assets.push({
        ref: a.ref,
        library: lib.name,
        id: a.manifest.id,
        name: a.manifest.name,
        category: a.manifest.category,
        scope: lib.scope,
        bbox,
        static: a.manifest.static ?? true,
        ...(a.manifest.placement ? { placement: a.manifest.placement } : {}),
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

/**
 * Atomically updates `objects` and `robots` in world.yaml while preserving comments and other keys.
 * Validates the resulting YAML with `checkWorld` before touching disk.
 */
export function applySceneStateToWorldFile(file: string, next: EditorSceneState): World {
  const doc = parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);

  const syncMap = (key: "objects" | "robots" | "layout", entries: Record<string, unknown>) => {
    let m = doc.get(key);
    if (!isMap(m)) {
      if (!Object.keys(entries).length) return; // nothing to write: leave an absent or empty section as it is
      m = new YAMLMap();
      doc.set(key, m);
    }
    const map = m as YAMLMap;
    for (const item of [...map.items]) {
      const k = String(item.key);
      if (!(k in entries)) map.delete(k);
    }
    for (const [k, val] of Object.entries(entries)) {
      const now = map.get(k, true) as { toJSON?: () => unknown } | undefined;
      if (now && sameValue(now.toJSON?.() ?? now, val)) continue;
      const node = doc.createNode(val as Record<string, unknown>);
      node.flow = true;
      map.set(k, node);
    }
  };

  syncMap("objects", Object.fromEntries(Object.entries(next.objects).map(([k, o]) => [k, forYaml(o)])));
  syncMap("robots", next.robots);
  if (next.layout) syncMap("layout", next.layout);

  const validated = checkWorld(doc.toJS(), file);
  fs.writeFileSync(file, doc.toString({ lineWidth: 0 }));
  return validated;
}

/** Deep equality of plain YAML values, key order aside. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
    const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
    return (
      ka.length === kb.length &&
      ka.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
    );
  }
  return a === b;
}
