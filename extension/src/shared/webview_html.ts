// Shared HTML, CSP, nonce, and theme-native base CSS tokens for all extension webviews.

import * as crypto from "node:crypto";

export function createNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

/** `ownFiles`: the page shows pictures that it has the bytes of, and reads files that it does. */
export function webviewCsp(nonce: string, cspSource: string, { ownFiles = false } = {}): string {
  const own = ownFiles ? "data: blob:" : "";
  return (
    `default-src 'none'; img-src ${cspSource} ${own}; connect-src ${own || "'none'"}; ` +
    `style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`
  );
}

/** Escapes `</script` so bundled browser code can be embedded inside an inline `<script>` tag safely. */
export function safeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script");
}

/**
 * Shared theme-native design tokens and base controls for fw sim webviews.
 * Strictly on a 4px spacing grid, nested radii (4px/6px/8px), hairline borders, tabular numerals,
 * and automatic adaptation to VS Code dark, light, and high-contrast themes.
 */
export const WEBVIEW_BASE_CSS = `
  :root {
    --bg: var(--vscode-editor-background, #181a1f);
    --panel: var(--vscode-sideBar-background, #1f232a);
    --surface: var(--vscode-input-background, #14171c);
    --fg: var(--vscode-editor-foreground, #d8dee9);
    --muted: var(--vscode-descriptionForeground, #8b95a5);
    --border: var(--vscode-panel-border, color-mix(in srgb, var(--fg) 12%, transparent));
    --hairline: color-mix(in srgb, var(--fg) 10%, transparent);
    --accent: var(--vscode-focusBorder, #3794ff);
    --primary: var(--vscode-button-background, #0e639c);
    --primary-hover: var(--vscode-button-hoverBackground, #1177bb);
    --primary-fg: var(--vscode-button-foreground, #ffffff);
    --btn: var(--vscode-button-secondaryBackground, color-mix(in srgb, var(--fg) 8%, transparent));
    --btn-hover: var(--vscode-button-secondaryHoverBackground, color-mix(in srgb, var(--fg) 14%, transparent));
    --btn-fg: var(--vscode-button-secondaryForeground, var(--fg));
    --input-border: var(--vscode-input-border, var(--border));
    --ok: var(--vscode-testing-iconPassed, #3fb950);
    --warn: var(--vscode-editorWarning-foreground, #d29922);
    --err: var(--vscode-errorForeground, #f14c4c);
    --font-ui: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    --font-mono: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    --r-sm: 4px;
    --r-md: 6px;
    --r-lg: 8px;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body {
    margin: 0; padding: 0; /* VS Code's own styles give the body 20px on each side */
    background: var(--bg);
    color: var(--fg);
    font: 12px/1.45 var(--font-ui);
    -webkit-font-smoothing: antialiased;
  }
  .num, input[type="number"] {
    font-variant-numeric: tabular-nums;
    font-family: var(--font-mono);
  }
  button, input, select {
    font-family: inherit;
    font-size: 12px;
    transition: background-color 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease), opacity 140ms var(--ease);
  }
  button:focus-visible, input:focus-visible, select:focus-visible, [tabindex]:focus-visible {
    outline: 1.5px solid var(--accent);
    outline-offset: 1px;
  }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    height: 28px; padding: 0 12px;
    border: 1px solid var(--border); border-radius: var(--r-md);
    background: var(--btn); color: var(--btn-fg);
    cursor: pointer; font-weight: 500; white-space: nowrap;
  }
  .btn:hover:not(:disabled) { background: var(--btn-hover); }
  .btn:disabled { opacity: 0.4; cursor: default; }
  .btn.primary {
    background: var(--primary); color: var(--primary-fg); border-color: transparent;
  }
  .btn.primary:hover:not(:disabled) { background: var(--primary-hover); }
  .btn.danger {
    background: color-mix(in srgb, var(--err) 14%, transparent);
    border-color: color-mix(in srgb, var(--err) 38%, transparent);
    color: var(--err);
  }
  .btn.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--err) 22%, transparent);
  }
  input[type="text"], input[type="number"], select {
    height: 28px; padding: 0 8px; min-width: 0;
    background: var(--surface); color: var(--fg);
    border: 1px solid var(--input-border); border-radius: var(--r-md);
  }
  input[type="number"]:disabled { opacity: 0.45; }
  .kbd {
    display: inline-block; padding: 1px 4px;
    border: 1px solid var(--border); border-radius: var(--r-sm);
    background: var(--surface); font-family: var(--font-mono); font-size: 11px; line-height: 1.3;
  }
`;
