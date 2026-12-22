// A stand-in for the "vscode" module, so the extension's controller and robot list run in plain node
// (test/e2e.ts). Settings come from FW_SIM_E2E_SETTINGS (JSON); dialogs answer nothing.
export const settings: Record<string, unknown> = JSON.parse(process.env.FW_SIM_E2E_SETTINGS || "{}");

export const workspace = {
  getConfiguration: (_section: string) => ({
    get: <T>(key: string, def?: T): T => (key in settings ? (settings[key] as T) : (def as T)),
    update: async (key: string, value: unknown) => {
      settings[key] = value;
    },
  }),
  workspaceFolders: undefined,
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

export const window = {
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

export const commands = { executeCommand: async (..._a: unknown[]) => undefined };

export class CancellationError extends Error {}

export class Memento {
  private m = new Map<string, unknown>();
  get<T>(key: string, def?: T): T {
    return (this.m.has(key) ? this.m.get(key) : def) as T;
  }
  async update(key: string, value: unknown) {
    this.m.set(key, value);
  }
  keys() {
    return [...this.m.keys()];
  }
}

export interface OutputChannel {
  appendLine(s: string): void;
  show(b?: boolean): void;
}
