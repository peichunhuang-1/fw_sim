// A stand-in for the "vscode" module, so the extension's controller and robot list run in plain node
// (test/e2e.ts). Settings come from FW_SIM_E2E_SETTINGS (JSON); dialogs answer nothing.

/** Never the extension's defaults for these: that container and those ports are of the world the developer has running,
 * and the start of another one takes its place. */
export const settings: Record<string, unknown> = {
  containerName: "fw_sim_test",
  controlPort: 28900,
  viewPort: 28901,
  ...JSON.parse(process.env.FW_SIM_E2E_SETTINGS || "{}"),
};

/** The files the extension watches: a test says by these what became of one. */
export const watchers: Record<"change" | "create" | "delete", (uri: { fsPath: string }) => void>[] = [];

export const workspace = {
  getConfiguration: (_section: string) => ({
    get: <T>(key: string, def?: T): T => (key in settings ? (settings[key] as T) : (def as T)),
    update: async (key: string, value: unknown) => {
      settings[key] = value;
    },
  }),
  workspaceFolders: undefined,
  onDidChangeWorkspaceFolders: () => undefined,
  createFileSystemWatcher: (_glob: string) => {
    const on = {} as (typeof watchers)[number];
    watchers.push(on);
    return {
      onDidChange: (f: typeof on.change) => void (on.change = f),
      onDidCreate: (f: typeof on.create) => void (on.create = f),
      onDidDelete: (f: typeof on.delete) => void (on.delete = f),
    };
  },
};

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
  Two = 2,
}

/** A webview panel whose page is the test: what the extension posted to it, and what the page says back. */
export class FakePanel {
  visible = true;
  readonly posted: Record<string, unknown>[] = [];
  /** How the page takes a message (a slow link: a promise that waits). */
  take: () => Promise<boolean> = async () => true;
  private onMessage: (m: unknown) => unknown = () => undefined;
  private onViewState: () => void = () => {};
  private onDispose: () => void = () => {};
  readonly webview = {
    html: "",
    cspSource: "self",
    postMessage: (m: Record<string, unknown>) => {
      this.posted.push(m);
      return this.take();
    },
    onDidReceiveMessage: (f: (m: unknown) => unknown) => void (this.onMessage = f),
  };
  onDidChangeViewState(f: () => void) {
    this.onViewState = f;
  }
  onDidDispose(f: () => void) {
    this.onDispose = f;
  }
  reveal() {}
  dispose() {
    this.onDispose();
  }
  /** What the panel does with it: once the promise its listener gave back is done, so is that. */
  say(m: unknown): Promise<unknown> {
    return Promise.resolve(this.onMessage(m));
  }
  show(visible: boolean) {
    this.visible = visible;
    this.onViewState();
  }
  of(type: string) {
    return this.posted.filter((m) => m.type === type);
  }
}
export const panels: FakePanel[] = [];

export const window = {
  createWebviewPanel: (..._a: unknown[]) => {
    panels.push(new FakePanel());
    return panels[panels.length - 1];
  },
  withProgress: async <R>(
    _o: unknown,
    task: (
      p: { report(v: unknown): void },
      t: { isCancellationRequested: boolean; onCancellationRequested(f: () => void): void },
    ) => Promise<R>,
  ) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested() {} }),
  showWarningMessage: async (..._a: unknown[]) => undefined,
  showErrorMessage: async (..._a: unknown[]) => undefined,
  showInformationMessage: async (..._a: unknown[]) => undefined,
  showQuickPick: async (..._a: unknown[]) => undefined,
  showInputBox: async (..._a: unknown[]) => undefined,
  showOpenDialog: async (..._a: unknown[]) => undefined,
};

type Command = (...args: unknown[]) => unknown;
/** The commands that the extension has, by their ids. */
export const registered = new Map<string, Command>();
export const commands = {
  registerCommand: (id: string, run: Command) => {
    registered.set(id, run);
    return { dispose: () => undefined };
  },
  executeCommand: async (..._a: unknown[]) => undefined,
};

export class CancellationError extends Error {}

export interface OutputChannel {
  appendLine(s: string): void;
  show(b?: boolean): void;
}

// ------------------------------------------------------------------------------------------------- trees and drags

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export class ThemeIcon {
  constructor(readonly id: string) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

export class MarkdownString {
  constructor(readonly value: string) {}
}

export class FileDecoration {
  constructor(
    readonly badge: string,
    readonly tooltip: string,
    readonly color: ThemeColor,
  ) {}
}

export class TreeItem {
  constructor(
    readonly label: string,
    readonly collapsibleState = TreeItemCollapsibleState.None,
  ) {}
}

export class EventEmitter<T> {
  private readonly hear: ((e: T) => void)[] = [];
  readonly event = (f: (e: T) => void) => {
    this.hear.push(f);
    return { dispose: () => undefined };
  };
  fire(e: T): void {
    for (const f of this.hear) f(e);
  }
  dispose(): void {}
}

export const Uri = { from: (parts: { path: string }) => parts };

export class DataTransferItem {
  constructor(readonly value: unknown) {}
}

export class DataTransfer extends Map<string, DataTransferItem> {}
