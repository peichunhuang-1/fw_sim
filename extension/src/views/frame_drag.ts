// A thing dragged onto another one in the sidebar goes with it from then on: it is in the frame of that object, layout
// entry or part, and stays where it is. Onto the header of Objects: it goes with nothing any more.

import * as vscode from "vscode";
import { type ThingRef } from "../shared/webview_protocol";
import { ObjectItem } from "./objects_view";
import { SectionItem } from "./sidebar_view";

export class FrameDrag implements vscode.TreeDragAndDropController<vscode.TreeItem> {
  private readonly mime: string;
  readonly dragMimeTypes: string[] = [];
  readonly dropMimeTypes: string[];

  constructor(
    view: string,
    private readonly setParent: (things: ThingRef[], parent: string | undefined) => Promise<void>,
  ) {
    this.mime = `application/vnd.code.tree.${view.toLowerCase()}`; // what VS Code calls a drag within that tree
    this.dropMimeTypes = [this.mime];
  }

  handleDrag(items: readonly vscode.TreeItem[], data: vscode.DataTransfer): void {
    const things = items.flatMap((item) => (item as { ref?: ThingRef }).ref ?? []);
    if (things.length) data.set(this.mime, new vscode.DataTransferItem(things));
  }

  async handleDrop(target: vscode.TreeItem | undefined, data: vscode.DataTransfer): Promise<void> {
    const things = data.get(this.mime)?.value as ThingRef[] | undefined;
    if (!Array.isArray(things) || !things.length) return; // a drag of something that is no thing in the world
    if (target instanceof ObjectItem) await this.setParent(things, target.path);
    else if (target instanceof SectionItem && target.spec.key === "objects") await this.setParent(things, undefined);
  }
}
