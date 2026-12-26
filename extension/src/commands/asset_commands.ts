// Registers Asset Library, 3D model import, and world object placement commands.

import * as path from "node:path";
import type * as vscode from "vscode";
import { type WorldEditor } from "../editor/world_editor";
import { type CommandRunner } from "../ui/dialogs";
import { type WorldController } from "../world_controller";
import { makeCommandRegistrar } from "./common";
import { registerImportAssetCommand } from "./import_asset_command";
import { registerLibraryCommands } from "./library_commands";
import { registerObjectCommands } from "./object_commands";
import { registerSaveAssetCommand } from "./save_asset_command";

export function registerAssetCommands(
  ctx: vscode.ExtensionContext,
  ctl: WorldController,
  refreshWorldUi: () => void,
  editor: WorldEditor,
  out: vscode.OutputChannel,
  run: CommandRunner,
): void {
  const cmd = makeCommandRegistrar(ctx, run);
  const worldDir = path.join(ctx.extensionPath, "dist", "world");
  const currentWorldFolder = (): string | undefined => {
    const f = ctl.state.worldFile ?? ctl.locate();
    return f ? path.dirname(f) : undefined;
  };

  registerLibraryCommands(cmd, { ctl, out, refreshWorldUi, currentWorldFolder });
  registerImportAssetCommand(cmd, { ctl, worldDir, out, refreshWorldUi, currentWorldFolder });
  registerObjectCommands(cmd, { ctl, editor, out, refreshWorldUi });
  registerSaveAssetCommand(cmd, { ctl, worldDir, out, refreshWorldUi });
}
