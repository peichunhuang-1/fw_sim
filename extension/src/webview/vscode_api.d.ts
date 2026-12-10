// Ambient VS Code webview API declaration for browser-targeted webview scripts.

interface VsCodeWebviewApi<S = Record<string, unknown>> {
  postMessage(message: unknown): void;
  getState(): S | undefined;
  setState(newState: S): void;
}

declare function acquireVsCodeApi<S = Record<string, unknown>>(): VsCodeWebviewApi<S>;
