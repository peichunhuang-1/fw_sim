// The import dialog for one model file: its four sides (from `fw-sim asset inspect`), where the user clicks the side
// showing its front, sets a real size (or a factor) and how it is placed, and sees the size it will have.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import importScript from "webview:import";
import { errorMessage, escapeHtml } from "../shared/format";
import { createNonce, safeInlineScript, WEBVIEW_BASE_CSS, webviewCsp } from "../shared/webview_html";
import type { HostToImportMessage, ImportToHostMessage, InspectResult } from "../shared/webview_protocol";
import { type ImportChoice } from "./import_args";

/** Shows the dialog; resolves with the choice, or undefined when closed. reinspect redraws the views with another up / unit. */
export function showImportPanel(
  inspected: InspectResult,
  reinspect: (up: "Y" | "Z", unit: number) => Promise<InspectResult>,
): Promise<ImportChoice | undefined> {
  const panel = vscode.window.createWebviewPanel(
    "fwSim.importAsset",
    `Import ${path.basename(inspected.file)}`,
    vscode.ViewColumn.Active,
    { enableScripts: true },
  );
  panel.webview.html = importPage(createNonce(), panel.webview.cspSource, inspected);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: ImportChoice | undefined) => {
      if (done) return;
      done = true;
      resolve(v);
      panel.dispose();
    };
    const post = (msg: HostToImportMessage) => {
      if (!done) void panel.webview.postMessage(msg);
    };
    panel.onDidDispose(() => finish(undefined));
    panel.webview.onDidReceiveMessage(async (m: ImportToHostMessage) => {
      if (m.type === "cancel") finish(undefined);
      else if (m.type === "import") finish(m.choice);
      else if (m.type === "reinspect") {
        try {
          const res = await reinspect(m.up, m.unit);
          post({ type: "inspected", data: res, image: imageData(res.views), seq: m.seq });
        } catch (e) {
          post({ type: "error", message: errorMessage(e), seq: m.seq });
        }
      }
    });
  });
}

function imageData(file: string | undefined): string {
  if (!file || !fs.existsSync(file)) return "";
  return `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
}

export function importPage(nonce: string, cspSource: string, r: InspectResult): string {
  const initialPayload = escapeHtml(JSON.stringify({ info: r, image: imageData(r.views) }));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${webviewCsp(nonce, cspSource, { ownFiles: true })}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Import ${escapeHtml(path.basename(r.file))}</title>
<style>
  ${WEBVIEW_BASE_CSS}
  body { padding: 16px 24px 24px; }
  .shell { max-width: 840px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .head { display: flex; flex-direction: column; gap: 4px; }
  h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
  .muted { color: var(--muted); font-size: 12px; }
  .preview-frame {
    background: #ffffff; border: 1px solid var(--border); border-radius: var(--r-lg);
    overflow: hidden; line-height: 0;
  }
  .preview-frame img { display: block; width: 100%; height: auto; }
  .card {
    border: 1px solid var(--border); border-radius: var(--r-lg);
    background: var(--panel); padding: 16px;
    display: flex; flex-direction: column; gap: 12px;
  }
  .card-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--fg); }
  .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  .fronts { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
  .fronts button.on { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
  .field-inline { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; }
  input[type="number"] { width: 88px; }
  .size-readout { font-size: 14px; font-weight: 600; color: var(--fg); }
  .warn { color: var(--warn); font-size: 12px; }
  .warn ul { margin: 0; padding-left: 16px; }
  .actions {
    display: flex; align-items: center; gap: 8px; padding-top: 8px;
    border-top: 1px solid var(--hairline);
  }
</style></head><body>
<div class="shell">
  <div class="head">
    <h2>${escapeHtml(path.basename(r.file))}</h2>
    <div class="muted num" id="facts"></div>
    <div class="warn" role="status"><ul id="warnings"></ul></div>
  </div>
  <div class="preview-frame"><img id="views" alt="Four orthographic sides of the model"></div>
  <section class="card">
    <h3 class="card-title">1. Front direction</h3>
    <div class="fronts">
      <button class="btn" data-front="-Y">-Y (1st)</button>
      <button class="btn" data-front="+X">+X (2nd)</button>
      <button class="btn" data-front="+Y">+Y (3rd)</button>
      <button class="btn" data-front="-X">-X (4th)</button>
    </div>
    <div class="row muted">
      <span>Rotated so the chosen front faces -Y at yaw 0.</span>
      <span class="field-inline">Up axis <select id="up"><option>Y</option><option>Z</option></select></span>
      <span class="field-inline">Meters/unit <input id="unit" type="number" step="any"></span>
      <button class="btn" id="redo">Redraw</button>
    </div>
  </section>
  <section class="card">
    <h3 class="card-title">2. Real-world size</h3>
    <div class="row">
      <label class="field-inline"><input type="radio" name="mode" value="to" checked> Set</label>
      <select id="side"><option>height</option><option>width</option><option>depth</option><option>max</option></select>
      <input id="meters" type="number" step="any" min="0">
      <span class="muted">m</span>
      <label class="field-inline"><input type="radio" name="mode" value="factor"> or scale by</label>
      <input id="factor" type="number" step="any" min="0" value="1">
    </div>
    <div class="row">
      <span class="muted">Imported size (X × Y × Z):</span>
      <span class="size-readout num" id="result"></span>
      <span class="warn" id="sizewarn"></span>
    </div>
  </section>
  <section class="card">
    <h3 class="card-title">3. Placement and physics</h3>
    <div class="row">
      <label class="field-inline">Placement <select id="placement">
        <option value="floor">floor: stands on the floor</option>
        <option value="ground">ground: flat ground piece (road, rug)</option>
        <option value="on_top">on_top: stands on furniture</option>
        <option value="wall">wall: hangs on a wall</option>
        <option value="ceiling">ceiling</option></select></label>
      <label class="field-inline">Collision <select id="collision">
        <option value="box">box around it</option><option value="convex_hull">convex hull</option>
        <option value="pieces">its pieces: a shelf stays open</option>
        <option value="coacd">cut into pieces (CoACD)</option><option value="none">none</option></select></label>
      <label class="field-inline">Category <input id="category" type="text" value="general"></label>
    </div>
    <div class="row" id="moving" hidden>
      <label class="field-inline"><input type="checkbox" id="joints" checked> Keep its joints:</label>
      <span class="muted" id="moves"></span>
    </div>
    <div class="row">
      <label class="field-inline"><input type="checkbox" id="surface"> Detect top support surface (table, shelf)</label>
      <label class="field-inline"><input type="checkbox" id="dynamic"> Dynamic body, mass <input id="mass" type="number" step="any" min="0" value="5"> kg</label>
    </div>
  </section>
  <div class="actions">
    <button class="btn primary" id="go">Import</button>
    <button class="btn" id="cancel">Cancel</button>
    <span class="warn" id="err"></span>
  </div>
</div>
<div id="initial-data" hidden data-init="${initialPayload}"></div>
<script nonce="${nonce}">${safeInlineScript(importScript)}</script>
</body></html>`;
}
