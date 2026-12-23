// World object placement, removal, and editor-focus commands.

import * as path from "node:path";
import * as vscode from "vscode";
import { sanitizeId } from "../assets/installer";
import { listLibraries } from "../assets/store";
import { readConfig } from "../config";
import { type WorldEditor } from "../editor/world_editor";
import { type Robots } from "../robots";
import { ASSET_MODEL_SUFFIXES, NAME, NAME_RULE } from "../shared/constants";
import { toPosix } from "../shared/paths";
import { type Vec3, type World, type WorldObject } from "../shared/types";
import { notifyAutoPaused, ui } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { ensurePausedForEdit } from "../world/auto_pause";
import { loadWorld, setEntry } from "../world/io";
import { type CommandRegistrar, parseVec3Input } from "./common";

type PlaceKind = "box" | "cylinder" | "sphere" | "asset" | "file";

function parseCylinderInput(raw: string): [number, number] | undefined {
  const parts = raw
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  return parts.length === 2 && parts.every((n) => Number.isFinite(n) && n > 0) ? [parts[0], parts[1]] : undefined;
}

async function pickInstalledAsset(world: World): Promise<string | undefined> {
  const libs = listLibraries(world.folder, readConfig().assetsRoot);
  const assetItems = libs.flatMap((lib) =>
    lib.assets.map((a) => ({
      label: a.ref,
      description: `${lib.scope} · ${a.manifest.category}`,
      detail: a.manifest.model,
      ref: a.ref,
    })),
  );
  if (!assetItems.length) {
    throw new Error(
      "No assets installed yet. Run 'fw sim: Install Asset Library' or 'fw sim: Import 3D Asset File' first.",
    );
  }
  const pick = await ui.pickItem(assetItems, { title: "Select Asset to Place" });
  return pick?.ref;
}

async function pickLocalModelFile(worldFolder: string): Promise<string | undefined> {
  const picked = await ui.pickFile({
    canSelectFolders: false,
    canSelectFiles: true,
    canSelectMany: false,
    openLabel: "Select 3D Model",
    defaultUri: vscode.Uri.file(worldFolder),
    filters: { "3D Models": ASSET_MODEL_SUFFIXES.map((s) => s.slice(1)) },
  });
  if (!picked) return undefined;
  const rel = path.relative(worldFolder, picked);
  return !rel.startsWith("..") && !path.isAbsolute(rel) ? `./${toPosix(rel)}` : picked;
}

async function promptObjectGeometry(
  kind: PlaceKind,
  name: string,
  position: Vec3,
  selectedAsset?: string,
  filePath?: string,
): Promise<WorldObject | undefined> {
  if (kind === "box") {
    const szStr = await ui.ask({
      title: `Box size for ${name} [x, y, z] (m)`,
      value: "1, 1, 1",
      validateInput: (v) => {
        const parsed = parseVec3Input(v);
        return parsed?.every((n) => n > 0) ? undefined : "Enter three positive numbers: sx, sy, sz";
      },
    });
    const box = szStr ? parseVec3Input(szStr) : undefined;
    return box ? { box, position } : undefined;
  }
  if (kind === "cylinder") {
    const dimStr = await ui.ask({
      title: `Cylinder dimensions for ${name} (radius, height in m)`,
      value: "0.3, 1.0",
      validateInput: (v) => (parseCylinderInput(v) ? undefined : "Enter two positive numbers: radius, height"),
    });
    const dims = dimStr ? parseCylinderInput(dimStr) : undefined;
    return dims ? { cylinder: { radius: dims[0], height: dims[1] }, position } : undefined;
  }
  if (kind === "sphere") {
    const radStr = await ui.ask({
      title: `Sphere radius for ${name} (m)`,
      value: "0.5",
      validateInput: (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? undefined : "Enter a positive radius"),
    });
    return radStr ? { sphere: { radius: Number(radStr) }, position } : undefined;
  }
  if (kind === "asset") return selectedAsset ? { asset: selectedAsset, position } : undefined;
  return filePath ? { file: filePath, position } : undefined;
}

export function registerObjectCommands(
  cmd: CommandRegistrar,
  deps: {
    ctl: WorldController;
    robots: Robots;
    editor: WorldEditor;
    out: vscode.OutputChannel;
    refreshWorldUi: () => void;
  },
): void {
  const { ctl, robots, editor, out, refreshWorldUi } = deps;

  async function writeAndSyncObject(name: string, obj: WorldObject | undefined, actionLabel: string): Promise<void> {
    const worldFile = ctl.worldFile();
    await ensurePausedForEdit(ctl, actionLabel, notifyAutoPaused);
    setEntry(worldFile, "objects", name, obj);
    if (ctl.running) {
      for (const line of await robots.apply()) out.appendLine(`world.yaml: ${line}`);
      ctl.noteApplied(loadWorld(worldFile));
    }
    refreshWorldUi();
  }

  cmd("fwSim.openWorldEditor", "open world editor", async () => {
    editor.open();
  });

  cmd("fwSim.focusObjectInEditor", "focus object in world editor", async (arg?: unknown) => {
    const name = typeof arg === "string" ? arg : (arg as { name?: string } | undefined)?.name;
    editor.open(name);
  });

  cmd("fwSim.refreshAssets", "refresh asset libraries", async () => {
    refreshWorldUi();
  });

  cmd("fwSim.placeObject", "place object", async (arg?: unknown) => {
    const worldFile = ctl.worldFile();
    const world = loadWorld(worldFile);
    const presetAsset = (arg as { asset?: string } | undefined)?.asset;

    let kind: PlaceKind = "asset";
    let selectedAsset = presetAsset;
    if (!presetAsset) {
      const choice = await ui.pickItem(
        [
          { label: "$(symbol-struct) Box", description: "Static/dynamic box primitive", id: "box" as const },
          {
            label: "$(circle-outline) Cylinder",
            description: "Cylinder primitive (radius, height)",
            id: "cylinder" as const,
          },
          { label: "$(globe) Sphere", description: "Sphere primitive (radius)", id: "sphere" as const },
          {
            label: "$(library) Asset from Library",
            description: "Place an installed asset (<lib>/<id>)",
            id: "asset" as const,
          },
          {
            label: "$(file) 3D File",
            description: "Reference a local .glb/.obj/.stl/.usd/.xml file",
            id: "file" as const,
          },
        ],
        { title: "Place Object in world.yaml" },
      );
      if (!choice) return;
      kind = choice.id;
    }

    if (kind === "asset" && !selectedAsset) {
      selectedAsset = await pickInstalledAsset(world);
      if (!selectedAsset) return;
    }
    const filePath = kind === "file" ? await pickLocalModelFile(world.folder) : undefined;
    if (kind === "file" && !filePath) return;

    const baseName = sanitizeId(
      kind === "asset" && selectedAsset
        ? (selectedAsset.split("/").pop() ?? "asset")
        : kind === "file" && filePath
          ? path.basename(filePath, path.extname(filePath))
          : kind,
    );
    let suggested = baseName;
    for (let i = 1; world.objects[suggested]; i++) suggested = `${baseName}_${i}`;

    const name = await ui.ask({
      title: "Object name",
      value: suggested,
      validateInput: (v) => (!NAME.test(v) ? NAME_RULE : world.objects[v] ? `object '${v}' already exists` : undefined),
    });
    if (!name) return;

    const posStr = await ui.ask({
      title: `Position for ${name} [x, y, z] (m)`,
      value: kind === "box" || kind === "cylinder" || kind === "sphere" ? "2, 0, 0.5" : "2, 0, 0",
      validateInput: (v) => (parseVec3Input(v) ? undefined : "Enter three numbers: x, y, z"),
    });
    const position = posStr ? parseVec3Input(posStr) : undefined;
    if (!position) return;

    const obj = await promptObjectGeometry(kind, name, position, selectedAsset, filePath);
    if (!obj) return;
    await writeAndSyncObject(name, obj, `place object ${name}`);
    out.appendLine(`placed object '${name}' into ${worldFile}`);
  });

  cmd("fwSim.removeObject", "remove object", async (arg?: unknown) => {
    const worldFile = ctl.worldFile();
    const world = loadWorld(worldFile);
    const names = Object.keys(world.objects).sort();
    if (!names.length) throw new Error("world.yaml has no objects to remove");
    const name =
      typeof arg === "string"
        ? arg
        : ((arg as { name?: string } | undefined)?.name ?? (await ui.pick(names, "Select object to remove")));
    if (!name || !world.objects[name]) return;
    await writeAndSyncObject(name, undefined, `remove object ${name}`);
    out.appendLine(`removed object '${name}' from ${worldFile}`);
  });
}
