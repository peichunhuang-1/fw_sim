// Self-contained HTML/CSS shell of the World Editor's page: the plan and the 3D preview with their toolbar, palette and
// inspector. Its script is compiled from src/webview/editor/main.ts and injected via `webview:editor`.

import editorScript from "webview:editor";
import { escapeHtml } from "../shared/format";
import { safeInlineScript, WEBVIEW_BASE_CSS, webviewCsp } from "../shared/webview_html";

export function worldEditorPage(nonce: string, cspSource: string, title = "fw sim World Editor"): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${webviewCsp(nonce, cspSource, { ownFiles: true })}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  ${WEBVIEW_BASE_CSS}
  body {
    height: 100vh; overflow: hidden; user-select: none;
    --canvas-bg: #13161c;
    --canvas-bg-3d: #11141a;
    --grid-major: #262d3b;
    --grid-minor: #1b202a;
    --canvas-muted: #8a96a8;
    --canvas-label: #dce6f5;
    --canvas-label-sel: #ffe599;
    --canvas-robot-label: #ffd099;
    --canvas-view-label: #d3c2ff;
    --canvas-stroke: #d8e4f5;
    --canvas-selection: #ffd166;
    --canvas-selection-soft: #ffe9a8;
    --canvas-front-bar: rgba(255, 255, 255, 0.82);
    --canvas-hud-bg: rgba(18, 22, 28, 0.84);
    --canvas-hud-fg: #c6d0df;
    --canvas-hud-border: rgba(255, 255, 255, 0.1);
  }
  body.vscode-light, body.vscode-high-contrast-light {
    --canvas-bg: #f4f6f9;
    --canvas-bg-3d: #eef1f6;
    --grid-major: #cfd7e3;
    --grid-minor: #e3e8f0;
    --canvas-muted: #5c687a;
    --canvas-label: #1c2430;
    --canvas-label-sel: #8a5600;
    --canvas-robot-label: #9a4a00;
    --canvas-view-label: #5b3fb5;
    --canvas-stroke: #324259;
    --canvas-selection: #c97d00;
    --canvas-selection-soft: #e09f24;
    --canvas-front-bar: rgba(28, 36, 48, 0.78);
    --canvas-hud-bg: rgba(255, 255, 255, 0.88);
    --canvas-hud-fg: #2c3645;
    --canvas-hud-border: rgba(28, 36, 48, 0.12);
  }
  .app { display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); height: 100vh; }
  .toolbar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 40px; padding: 4px 12px;
    background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .toolbar > * { flex: none; white-space: nowrap; } /* beside open side bars it takes another line; nothing is squeezed */
  .seg {
    display: inline-flex; height: 28px;
    border: 1px solid var(--border); border-radius: var(--r-md); overflow: hidden;
    background: var(--surface);
  }
  .seg button {
    border: 0; border-right: 1px solid var(--border); background: transparent; color: var(--fg);
    padding: 0 12px; cursor: pointer; font-weight: 500;
  }
  .seg button:last-child { border-right: 0; }
  .seg button:hover:not(.active) { background: var(--btn-hover); }
  .seg button.active { background: var(--primary); color: var(--primary-fg); }
  .sep { width: 1px; height: 20px; background: var(--hairline); margin: 0 4px; }
  .btn[aria-pressed="true"] { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
  .btn[aria-pressed="true"]:hover { background: var(--primary-hover); }
  .toolbar-label { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); }
  .rt-status {
    display: inline-flex; align-items: center; gap: 8px;
    height: 28px; padding: 0 12px;
    border: 1px solid var(--border); border-radius: var(--r-md);
    background: var(--surface); color: var(--muted);
    font-family: var(--font-mono); font-size: 11px;
  }
  .rt { display: flex; gap: 8px; margin-left: auto; }
  .rt-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
  .rt-status.running { color: var(--fg); border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); }
  .rt-status.running .rt-dot { background: var(--ok); }
  .rt-status.paused { color: var(--fg); border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); }
  .rt-status.paused .rt-dot { background: var(--warn); }
  .workspace {
    display: grid; grid-template: minmax(0, 1fr) / 240px minmax(200px, 1fr) 264px;
    overflow-x: auto; /* narrower than that, it scrolls */
  }
  .pane {
    background: var(--panel); overflow-y: auto; padding: 12px;
    display: flex; flex-direction: column; gap: 12px;
  }
  .pane > * { flex-shrink: 0; } /* a long list scrolls; it does not squeeze what is beside it */
  .pane.left { border-right: 1px solid var(--border); }
  .pane.right { border-left: 1px solid var(--border); }
  .pane h3 {
    margin: 0; font-size: 12px; font-weight: 600; color: var(--fg); letter-spacing: -0.01em;
  }
  .section-divider { height: 1px; background: var(--hairline); margin: 4px 0; }
  .palette-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .palette-item {
    display: flex; flex-direction: column; gap: 4px; padding: 8px;
    border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface);
    cursor: grab; font-size: 12px;
  }
  .palette-item:hover { border-color: var(--accent); }
  .palette-head { display: flex; align-items: center; justify-content: space-between; gap: 4px; }
  .palette-item strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .palette-item .sub {
    font-size: 11px; color: var(--muted);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .asset-list { display: flex; flex-direction: column; gap: 8px; }
  .asset-list .palette-item { display: grid; grid-template-columns: 48px minmax(0, 1fr); gap: 4px 8px; padding: 4px 8px 4px 4px; }
  .palette-head:nth-child(2) { align-self: end; }
  .picture { grid-row: 1 / 3; width: 48px; height: 48px; fill: none; stroke: var(--muted); stroke-linejoin: round; }
  .badge {
    display: inline-block; font-size: 10px; font-weight: 500; padding: 1px 4px;
    border-radius: var(--r-sm); flex-shrink: 0;
  }
  .badge.project {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
  }
  .badge.global {
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    color: var(--muted);
  }
  .canvas-wrap { position: relative; overflow: hidden; background: var(--canvas-bg); }
  .canvas-wrap > * { position: absolute; inset: 0; }
  #solid, #names { display: block; width: 100%; height: 100%; }
  #grips, #names { pointer-events: none; } /* the mouse is for what is below them */
  #plan.held * { cursor: inherit !important; } /* over whatever it is while it holds something */
  #look {
    inset: 12px 12px auto auto; width: min(320px, 35%); margin: 0; pointer-events: none;
    border: 1px solid var(--border); border-radius: var(--r-sm); overflow: hidden; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
  }
  #look.left { inset: 12px auto auto 12px; }
  #look canvas { display: block; width: 100%; aspect-ratio: 16 / 9; }
  #look figcaption { padding: 2px 8px; background: var(--panel); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
  #noWebgl { display: grid; place-content: center; padding: 24px; text-align: center; }
  .hud {
    inset: auto 12px 12px; display: flex; flex-wrap: wrap; align-items: end; gap: 8px;
    pointer-events: none; font-size: 11px; color: var(--canvas-hud-fg);
  }
  .hud span {
    background: var(--canvas-hud-bg); padding: 4px 8px;
    border-radius: var(--r-sm); border: 1px solid var(--canvas-hud-border);
  }
  .hud .hint { margin-left: auto; }
  .summary-card {
    padding: 8px 12px; border: 1px solid var(--border); border-radius: var(--r-lg);
    background: var(--surface); display: flex; flex-direction: column; gap: 4px;
  }
  .summary-title { font-weight: 600; color: var(--fg); }
  .summary-meta { font-size: 11px; color: var(--muted); }
  .shortcut-list { display: flex; flex-direction: column; gap: 8px; font-size: 11px; color: var(--muted); }
  .problem-list { display: flex; flex-direction: column; gap: 4px; }
  .problem-item { font-size: 11px; padding: 4px 8px; border-radius: var(--r-sm); border: 1px solid var(--border); }
  .problem-item.error { color: var(--err); border-color: color-mix(in srgb, var(--err) 40%, transparent); }
  .problem-item.warning { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
  .problem-item.info { color: var(--muted); }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label, .field .label { font-size: 11px; color: var(--muted); }
  .color { display: flex; gap: 8px; align-items: center; }
  .color > :is(.color-swatch, [type="number"]) { flex: 1; min-width: 0; }
  .color-swatch {
    width: 100%; height: 28px; padding: 2px;
    background: var(--surface); border: 1px solid var(--input-border); border-radius: var(--r-md); cursor: pointer;
  }
  .color-swatch:is(.left-out, :disabled) { opacity: 0.4; }
  .color-swatch:disabled { cursor: default; }
  .row1, .row2, .row3 { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .row2, .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .row3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  :is(.row3, .joint-row) ::-webkit-inner-spin-button { appearance: none; } /* its place, for -120.25 */
  .fields { display: grid; gap: 12px 8px; align-items: end; }
  .fields > .wide { grid-column: 1 / -1; }
  .fields > .inline { min-height: 28px; }
  .fields ::placeholder { color: var(--muted); opacity: 0.7; }
  .left-out select { color: var(--muted); }
  .left-out option { color: var(--fg); }
  .left-out [type="checkbox"] { accent-color: var(--muted); }
  details { border-top: 1px solid var(--hairline); padding-top: 8px; }
  details > :not(summary) { margin-top: 8px; }
  summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--fg); }
  .item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: end; }
  .item > .fields { grid-column: 1 / -1; }
  .item + .item { margin-top: 12px; }
  .item > .btn, .color > .btn { width: 28px; padding: 0; }
  #entry { display: flex; flex-direction: column; gap: 12px; }
  #btnApply { position: sticky; bottom: 0; box-shadow: 0 0 0 12px var(--panel); } /* in reach of a long list */
  .parts { display: flex; flex-direction: column; gap: 4px; }
  .part { display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; }
  .part[aria-pressed="true"], .part[aria-pressed="true"]:hover {
    background: var(--btn-hover); color: var(--btn-fg); border-color: var(--accent);
  }
  .part span:first-child { overflow: hidden; text-overflow: ellipsis; }
  .beside { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  .joint-row { display: grid; grid-template-columns: minmax(0, 1fr) 72px; gap: 8px; align-items: center; }
  .joint-row input[type="range"] { width: 100%; margin: 0; accent-color: var(--accent); }
  .joint.chosen label { color: var(--fg); font-weight: 600; }
  .inline { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--fg); }
  .empty-note { color: var(--muted); font-size: 12px; line-height: 1.5; }
</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <div class="seg" role="group" aria-label="View mode">
      <button id="mode2d" class="active">2D Top-Down</button>
      <button id="mode3d">3D Preview</button>
    </div>
    <div class="seg" id="tools" role="group" aria-label="What is on what is selected" hidden>
      <button id="toolMove" title="Arrows: move what is selected along an axis, up too (W)">Move</button>
      <button id="toolTurn" title="Rings: turn what is selected about an axis (E)">Turn</button>
      <button id="toolShape" title="Grips: its size, openings, joints, the points of a path or a view, as on the plan (R)">Shape</button>
    </div>
    <div class="sep"></div>
    <label class="toolbar-label" for="gridSnap">Grid
      <select id="gridSnap" class="num">
        <option value="0">Off</option>
        <option value="0.1">0.1 m</option>
        <option value="0.25" selected>0.25 m</option>
        <option value="0.5">0.5 m</option>
        <option value="1">1.0 m</option>
      </select>
    </label>
    <div class="sep"></div>
    <button id="btnLock" class="btn" aria-pressed="false" title="Every drag moves the view, and nothing else; a click still selects (L)">Lock</button>
    <button id="btnFollow" class="btn" aria-pressed="true" title="What is in the frame of a thing goes with it; with Ctrl/Cmd held as you drag it stays">Children follow</button>
    <div class="sep"></div>
    <button id="btnUndo" class="btn" disabled title="Undo (Ctrl/Cmd+Z)">Undo</button>
    <button id="btnRedo" class="btn" disabled title="Redo (Ctrl/Cmd+Shift+Z)">Redo</button>
    <button id="btnDup" class="btn" disabled title="Duplicate what is selected, with what is in its frame (D)">Duplicate</button>
    <button id="btnDel" class="btn danger" disabled title="Delete what is selected; what is in its frame stays (Del)">Delete</button>
    <button id="btnResetView" class="btn" title="Look at the origin again">Reset view</button>
    <div class="rt">
      <span id="rtPill" class="rt-status stopped"><span class="rt-dot" aria-hidden="true"></span><span id="rtLabel">stopped</span></span>
      <button id="btnPauseToggle" class="btn" style="display:none">Pause</button>
    </div>
  </div>

  <div class="workspace">
    <div class="pane left">
      <h3>Primitives</h3>
      <div class="palette-grid" id="primPalette">
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="box"><strong>Box</strong><span class="sub num">1 × 1 × 1 m</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="cylinder"><strong>Cylinder</strong><span class="sub num">r 0.3, h 1 m</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="sphere"><strong>Sphere</strong><span class="sub num">r 0.35 m</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="plane"><strong>Plane</strong><span class="sub num">2 × 2 m</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="room" title="Four walls and a floor, with doors in the walls"><strong>Room</strong><span class="sub num">4 × 3 m</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="walls" title="Walls along a path of any shape, with openings in them"><strong>Walls</strong><span class="sub num">along a path</span></div>
        <div class="palette-item" role="button" draggable="true" tabindex="0" data-kind="view" title="A camera to watch the world with, in a panel of its own; no part of the simulation"><strong>View</strong><span class="sub num">a camera</span></div>
      </div>

      <div class="section-divider"></div>
      <h3>Asset libraries</h3>
      <input id="assetSearch" type="text" placeholder="Filter assets…" />
      <div class="asset-list" id="assetList"></div>
      <div class="row2">
        <button id="btnInstallLib" class="btn">Add library</button>
        <button id="btnImportFile" class="btn">Import 3D</button>
      </div>
    </div>

    <div class="canvas-wrap" id="canvasWrap">
      <div id="plan"></div>
      <canvas id="solid" hidden></canvas>
      <div id="grips"></div>
      <canvas id="names"></canvas>
      <figure id="look" hidden aria-label="What the selected view sees"><canvas id="lookPicture"></canvas><figcaption id="lookName"></figcaption></figure>
      <div id="noWebgl" class="empty-note" hidden>3D Preview needs WebGL 2, which is not available here: VS Code's hardware acceleration may be off. The 2D view does without.</div>
      <div class="hud">
        <span id="hudCursor" class="num">x 0.00  y 0.00</span>
        <span id="hudCounts" class="num">0 objects · 0 robots</span>
        <span id="hudHint" class="hint"></span>
      </div>
    </div>

    <div class="pane right" id="inspector"></div>
  </div>
</div>

<script nonce="${nonce}">${safeInlineScript(editorScript)}</script>
</body></html>`;
}
