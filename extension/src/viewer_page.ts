// The viewer panel's page (a webview): decodes the view's H.264 access units with WebCodecs (or MJPEG/PNG frames)
// and draws them on a canvas that fills the panel. Browser script is compiled from src/webview/viewer/main.ts.

import viewerScript from "webview:viewer";
import { escapeHtml } from "./shared/format";
import { safeInlineScript, WEBVIEW_BASE_CSS, webviewCsp } from "./shared/webview_html";

export function viewerPage(nonce: string, cspSource: string, title: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${webviewCsp(nonce, cspSource)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  ${WEBVIEW_BASE_CSS}
  html, body { height: 100%; background: #0e1014; overflow: hidden; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  canvas.pixelated { image-rendering: pixelated; }
  canvas.idle { opacity: 0.45; transition: opacity 200ms var(--ease); }
  #status {
    position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%);
    padding: 4px 12px; border-radius: var(--r-md);
    background: rgba(14, 16, 20, 0.78); border: 1px solid rgba(255, 255, 255, 0.1);
    color: #e2e8f0; font-size: 12px; pointer-events: none; display: none;
  }
  #status.visible { display: block; }
  #stats {
    position: absolute; right: 12px; bottom: 12px;
    padding: 4px 8px; border-radius: var(--r-sm);
    background: rgba(14, 16, 20, 0.72); border: 1px solid rgba(255, 255, 255, 0.08);
    color: #cbd5e1; cursor: pointer; white-space: pre;
    max-width: calc(100% - 24px); overflow: hidden; user-select: none;
    font-family: var(--font-mono); font-variant-numeric: tabular-nums; font-size: 11px; line-height: 1.45;
  }
  #stats:empty { display: none; }
  #stats.open {
    background: rgba(14, 16, 20, 0.88); border-color: rgba(255, 255, 255, 0.14);
    padding: 8px 12px; border-radius: var(--r-md);
  }
  #hint {
    position: absolute; left: 12px; top: 12px; max-width: calc(100% - 24px);
    padding: 4px 8px; border-radius: var(--r-sm);
    background: rgba(14, 16, 20, 0.78); border: 1px solid rgba(255, 255, 255, 0.1);
    color: #cbd5e1; font-size: 11px; opacity: 0;
    transition: opacity 400ms var(--ease); pointer-events: none;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  #hint.on { opacity: 1; }
  #save {
    position: absolute; right: 12px; top: 12px; background: rgba(14, 16, 20, 0.88);
    border-color: rgba(255, 255, 255, 0.24); color: #e2e8f0;
  }
  #save:hover { background: rgba(44, 50, 60, 0.92); }
  body.free canvas { cursor: grab; }
  body.free.dragging canvas { cursor: grabbing; }
</style></head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <div id="status" class="visible">Waiting for the world…</div>
  <div id="stats" title="Click to toggle pipeline breakdown (world → received → shown)"></div>
  <div id="hint"></div>
  <button id="save" class="btn" hidden title="Writes where the view is now to world.yaml: a double-click goes back to here then">Save view</button>
  <script nonce="${nonce}">${safeInlineScript(viewerScript)}</script>
</body></html>`;
}
