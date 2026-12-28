// Shared TreeItem and TreeDataProvider boilerplate for the fw sim sidebar views.

import { type EventEmitter } from "node:events";
import * as vscode from "vscode";

export class BaseTreeItem<Child extends BaseTreeItem<Child> = BaseTreeItem<never>> extends vscode.TreeItem {
  constructor(
    label: string,
    opts: Partial<vscode.TreeItem> = {},
    readonly children: Child[] = [],
    defaultCollapsible: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.Expanded,
  ) {
    super(label, children.length ? defaultCollapsible : vscode.TreeItemCollapsibleState.None);
    Object.assign(this, opts);
  }
}

export abstract class ReactiveTreeProvider<T extends vscode.TreeItem>
  implements vscode.TreeDataProvider<T>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly unsub: Array<() => void> = [];
  readonly onDidChangeTreeData = this.changed.event;

  protected listen(emitter: EventEmitter, event: string, fn: (...args: unknown[]) => void): void {
    emitter.on(event, fn);
    this.unsub.push(() => emitter.off(event, fn));
  }

  protected fire(): void {
    this.changed.fire();
  }

  getTreeItem(element: T): T {
    return element;
  }

  abstract getChildren(element?: T): T[];

  dispose(): void {
    for (const off of this.unsub.splice(0)) off();
    this.changed.dispose();
  }
}
