// Self-contained HTML/CSS/JS generator for the interactive 2D Top-Down + 3D Perspective World Editor webview.
// Zero external CDN or WebGL2 dependencies so it runs reliably offline, over SSH, and on software GPUs.

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export function worldEditorPage(nonce: string, cspSource: string, title = "fw sim World Editor"): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root {
    --bg: var(--vscode-editor-background, #181a1f);
    --panel: var(--vscode-sideBar-background, #1f232a);
    --border: var(--vscode-panel-border, #303642);
    --fg: var(--vscode-editor-foreground, #d8dee9);
    --muted: var(--vscode-descriptionForeground, #8b95a5);
    --accent: var(--vscode-focusBorder, #4ea1ff);
    --btn: var(--vscode-button-secondaryBackground, #2c323c);
    --btn-hover: var(--vscode-button-secondaryHoverBackground, #3a4250);
    --primary: var(--vscode-button-background, #0e639c);
    --primary-fg: var(--vscode-button-foreground, #ffffff);
    --danger: #d9534f;
    --input-bg: var(--vscode-input-background, #14171c);
    --input-border: var(--vscode-input-border, #3a4150);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--fg);
    font: 12px/1.4 var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);
    user-select: none;
  }
  .app { display: grid; grid-template-rows: 40px 1fr; height: 100vh; }
  .toolbar {
    display: flex; align-items: center; gap: 8px; padding: 0 10px;
    background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 4px; overflow: hidden; }
  .seg button {
    border: 0; border-right: 1px solid var(--border); background: transparent; color: var(--fg);
    padding: 4px 10px; cursor: pointer; font-size: 11px;
  }
  .seg button:last-child { border-right: 0; }
  .seg button.active { background: var(--primary); color: var(--primary-fg); }
  .btn {
    border: 1px solid var(--border); background: var(--btn); color: var(--fg);
    border-radius: 4px; padding: 4px 9px; cursor: pointer; font-size: 11px;
  }
  .btn:hover:not(:disabled) { background: var(--btn-hover); }
  .btn:disabled { opacity: 0.4; cursor: default; }
  .btn.primary { background: var(--primary); color: var(--primary-fg); border-color: transparent; }
  .btn.danger { background: #5a2325; border-color: #843538; color: #ffcccc; }
  .btn.danger:hover:not(:disabled) { background: #732c2f; }
  .sep { width: 1px; height: 20px; background: var(--border); margin: 0 2px; }
  .spacer { flex: 1; }
  .pill {
    font-size: 11px; padding: 2px 8px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--input-bg); color: var(--muted);
  }
  .pill.running { border-color: #3a8f5e; color: #7ee2a8; }
  .pill.paused { border-color: #b5892b; color: #f5d078; }
  select, input[type="text"], input[type="number"] {
    background: var(--input-bg); color: var(--fg); border: 1px solid var(--input-border);
    border-radius: 3px; padding: 3px 6px; font-size: 11px;
  }
  .workspace { display: grid; grid-template-columns: 220px 1fr 260px; min-height: 0; height: 100%; }
  .pane {
    background: var(--panel); overflow-y: auto; padding: 10px;
    display: flex; flex-direction: column; gap: 10px;
  }
  .pane.left { border-right: 1px solid var(--border); }
  .pane.right { border-left: 1px solid var(--border); }
  .pane h3 {
    margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted);
  }
  .palette-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .palette-item {
    display: flex; flex-direction: column; gap: 2px; padding: 7px 8px;
    border: 1px solid var(--border); border-radius: 5px; background: var(--input-bg);
    cursor: grab; font-size: 11px;
  }
  .palette-item:hover { border-color: var(--accent); }
  .palette-item .sub { font-size: 10px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .asset-list { display: flex; flex-direction: column; gap: 5px; }
  .badge {
    display: inline-block; font-size: 9px; padding: 1px 5px; border-radius: 3px;
    background: #283548; color: #9ec5fe; margin-left: 4px; vertical-align: middle;
  }
  .badge.global { background: #333942; color: #b8c0cc; }
  .canvas-wrap { position: relative; overflow: hidden; background: #13161c; }
  canvas { display: block; width: 100%; height: 100%; }
  .hud {
    position: absolute; left: 10px; bottom: 10px; display: flex; gap: 8px;
    pointer-events: none; font-size: 11px; color: #b7c2d4;
  }
  .hud span { background: rgba(18, 22, 28, 0.82); padding: 3px 7px; border-radius: 4px; border: 1px solid #2b3240; }
  .hint {
    position: absolute; right: 10px; bottom: 10px; font-size: 10px; color: #8c98aa;
    background: rgba(18, 22, 28, 0.8); padding: 3px 8px; border-radius: 4px; pointer-events: none;
  }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 11px; color: var(--muted); }
  .row3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 5px; }
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .inline { display: flex; align-items: center; gap: 6px; }
  .empty-note { color: var(--muted); font-size: 11px; line-height: 1.5; }
  .kbd {
    display: inline-block; padding: 1px 4px; border: 1px solid var(--border);
    border-radius: 3px; background: var(--input-bg); font-family: monospace; font-size: 10px;
  }
</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <div class="seg" role="group" aria-label="View Mode">
      <button id="mode2d" class="active">2D Top-Down</button>
      <button id="mode3d">3D Preview</button>
    </div>
    <div class="sep"></div>
    <label style="font-size:11px;color:var(--muted)">Grid</label>
    <select id="gridSnap">
      <option value="0">Off</option>
      <option value="0.1">0.1 m</option>
      <option value="0.25" selected>0.25 m</option>
      <option value="0.5">0.5 m</option>
      <option value="1">1.0 m</option>
    </select>
    <div class="sep"></div>
    <button id="btnUndo" class="btn" disabled title="Undo (Ctrl/Cmd+Z)">Undo</button>
    <button id="btnRedo" class="btn" disabled title="Redo (Ctrl/Cmd+Shift+Z)">Redo</button>
    <button id="btnDup" class="btn" disabled title="Duplicate selected object (D)">Duplicate</button>
    <button id="btnDel" class="btn danger" disabled title="Delete selected (Del)">Delete</button>
    <button id="btnResetView" class="btn" title="Reset camera">Reset View</button>
    <div class="spacer"></div>
    <span id="rtPill" class="pill">stopped</span>
    <button id="btnPauseToggle" class="btn" style="display:none">Pause</button>
  </div>

  <div class="workspace">
    <div class="pane left">
      <h3>Primitives</h3>
      <div class="palette-grid" id="primPalette">
        <div class="palette-item" draggable="true" data-kind="box"><strong>Box</strong><span class="sub">1×1×1 m</span></div>
        <div class="palette-item" draggable="true" data-kind="cylinder"><strong>Cylinder</strong><span class="sub">r=0.3 h=1 m</span></div>
        <div class="palette-item" draggable="true" data-kind="sphere"><strong>Sphere</strong><span class="sub">r=0.35 m</span></div>
        <div class="palette-item" draggable="true" data-kind="plane"><strong>Plane</strong><span class="sub">2×2 m</span></div>
      </div>

      <h3>Asset Libraries</h3>
      <input id="assetSearch" type="text" placeholder="Filter assets…" />
      <div class="asset-list" id="assetList"></div>
      <div class="row2">
        <button id="btnInstallLib" class="btn">+ Library</button>
        <button id="btnImportFile" class="btn">+ 3D File</button>
      </div>
    </div>

    <div class="canvas-wrap" id="canvasWrap">
      <canvas id="canvas"></canvas>
      <div class="hud">
        <span id="hudCursor">x: 0.00  y: 0.00</span>
        <span id="hudCounts">0 objects · 0 robots</span>
      </div>
      <div class="hint" id="hudHint">Drag to move · Drag handle to rotate · Scroll to zoom · Drag empty to pan</div>
    </div>

    <div class="pane right" id="inspector"></div>
  </div>
</div>

<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d");
  const wrap = document.getElementById("canvasWrap");
  const inspectorEl = document.getElementById("inspector");
  const assetListEl = document.getElementById("assetList");
  const assetSearchEl = document.getElementById("assetSearch");
  const hudCursor = document.getElementById("hudCursor");
  const hudCounts = document.getElementById("hudCounts");
  const hudHint = document.getElementById("hudHint");
  const rtPill = document.getElementById("rtPill");
  const btnPauseToggle = document.getElementById("btnPauseToggle");
  const btnUndo = document.getElementById("btnUndo");
  const btnRedo = document.getElementById("btnRedo");
  const btnDup = document.getElementById("btnDup");
  const btnDel = document.getElementById("btnDel");
  const gridSnapEl = document.getElementById("gridSnap");

  let state = null;
  let mode = "2d"; // "2d" | "3d"
  let selected = null; // { kind: "object" | "robot", name: string } | null
  let cam2d = { cx: 0, cy: 0, ppm: 48 }; // world center (m) & pixels per metre
  let cam3d = { yaw: -Math.PI * 0.72, pitch: 0.62, dist: 14, tx: 0, ty: 0, tz: 0.5 };
  let drag = null; // active mouse interaction
  let lastPreviewTs = 0;

  const snap = (v) => {
    const step = Number(gridSnapEl.value);
    if (!step) return Math.round(v * 1000) / 1000;
    return Math.round(v / step) * step;
  };
  const deg2rad = (d) => (d * Math.PI) / 180;
  const rad2deg = (r) => (r * 180) / Math.PI;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function colorCss(c, fallback) {
    if (!Array.isArray(c) || c.length < 3) return fallback;
    const r = Math.round(clamp(c[0], 0, 1) * 255);
    const g = Math.round(clamp(c[1], 0, 1) * 255);
    const b = Math.round(clamp(c[2], 0, 1) * 255);
    return "rgb(" + r + "," + g + "," + b + ")";
  }
  function rgbToHex(c) {
    if (!Array.isArray(c) || c.length < 3) return "#4d9ed1";
    return "#" + c.slice(0, 3).map((v) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, "0")).join("");
  }
  function hexToRgb(hex) {
    const h = hex.replace("#", "");
    return [
      Math.round((parseInt(h.slice(0, 2), 16) / 255) * 1000) / 1000,
      Math.round((parseInt(h.slice(2, 4), 16) / 255) * 1000) / 1000,
      Math.round((parseInt(h.slice(4, 6), 16) / 255) * 1000) / 1000,
    ];
  }

  function worldToScreen(wx, wy) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    return [w / 2 + (wx - cam2d.cx) * cam2d.ppm, h / 2 - (wy - cam2d.cy) * cam2d.ppm];
  }
  function screenToWorld(sx, sy) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    return [cam2d.cx + (sx - w / 2) / cam2d.ppm, cam2d.cy - (sy - h / 2) / cam2d.ppm];
  }

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  new ResizeObserver(resizeCanvas).observe(wrap);

  function getObjBBox(name) {
    return (state && state.objectBboxes && state.objectBboxes[name]) || [1, 1, 1];
  }

  function handlePos2d(pos, yawDeg, radiusM) {
    const r = deg2rad(yawDeg || 0);
    const d = Math.max(0.55, radiusM + 0.45);
    return worldToScreen(pos[0] + Math.cos(r) * d, pos[1] + Math.sin(r) * d);
  }

  function hitTest2d(sx, sy) {
    if (!state) return null;
    // Check rotation handle of currently selected item first
    if (selected) {
      const entry = selected.kind === "object" ? state.objects[selected.name] : state.robots[selected.name];
      if (entry) {
        const bb = selected.kind === "object" ? getObjBBox(selected.name) : [0.6, 0.6, 0.4];
        const [hx, hy] = handlePos2d(entry.position, entry.yaw || 0, Math.max(bb[0], bb[1]) * 0.5);
        if (Math.hypot(sx - hx, sy - hy) <= 10) {
          return { kind: selected.kind, name: selected.name, part: "rotate" };
        }
      }
    }
    const [wx, wy] = screenToWorld(sx, sy);
    // Robots on top
    for (const [ns, r] of Object.entries(state.robots)) {
      const dist = Math.hypot(wx - r.position[0], wy - r.position[1]);
      if (dist <= Math.max(0.35, 16 / cam2d.ppm)) {
        return { kind: "robot", name: ns, part: "body" };
      }
    }
    // Objects (reverse order so newest renders/hits on top)
    const entries = Object.entries(state.objects).reverse();
    for (const [name, o] of entries) {
      const bb = getObjBBox(name);
      const dx = wx - o.position[0], dy = wy - o.position[1];
      const rad = -deg2rad(o.yaw || 0);
      const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
      const hx = Math.max(bb[0] / 2, 10 / cam2d.ppm);
      const hy = Math.max(bb[1] / 2, 10 / cam2d.ppm);
      if (o.cylinder || o.sphere) {
        if (Math.hypot(dx, dy) <= Math.max(hx, hy)) return { kind: "object", name, part: "body" };
      } else if (Math.abs(lx) <= hx && Math.abs(ly) <= hy) {
        return { kind: "object", name, part: "body" };
      }
    }
    return null;
  }

  function draw2d() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.fillStyle = "#13161c";
    ctx.fillRect(0, 0, w, h);

    // Adaptive grid
    const [xMin, yMax] = screenToWorld(0, 0);
    const [xMax, yMin] = screenToWorld(w, h);
    const minor = cam2d.ppm >= 60 ? 0.25 : cam2d.ppm >= 24 ? 0.5 : 1;
    ctx.lineWidth = 1;
    for (let x = Math.floor(xMin / minor) * minor; x <= xMax; x += minor) {
      const isMajor = Math.abs(x - Math.round(x)) < 1e-4;
      const [sx] = worldToScreen(x, 0);
      ctx.strokeStyle = isMajor ? "#262d3b" : "#1b202a";
      ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke();
    }
    for (let y = Math.floor(yMin / minor) * minor; y <= yMax; y += minor) {
      const isMajor = Math.abs(y - Math.round(y)) < 1e-4;
      const [, sy] = worldToScreen(0, y);
      ctx.strokeStyle = isMajor ? "#262d3b" : "#1b202a";
      ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(w, sy); ctx.stroke();
    }

    // Origin axes (+X red, +Y green)
    const [ox, oy] = worldToScreen(0, 0);
    const [xx] = worldToScreen(1.5, 0);
    const [, yy] = worldToScreen(0, 1.5);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#d9534f"; ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(xx, oy); ctx.stroke();
    ctx.strokeStyle = "#5cb85c"; ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox, yy); ctx.stroke();
    ctx.fillStyle = "#8a96a8"; ctx.font = "10px monospace";
    ctx.fillText("+X", xx + 4, oy + 3);
    ctx.fillText("+Y", ox + 4, yy - 4);

    if (!state) return;

    // Draw objects
    for (const [name, o] of Object.entries(state.objects)) {
      const bb = getObjBBox(name);
      const isSel = selected && selected.kind === "object" && selected.name === name;
      const [sx, sy] = worldToScreen(o.position[0], o.position[1]);
      const pw = bb[0] * cam2d.ppm, ph = bb[1] * cam2d.ppm;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(-deg2rad(o.yaw || 0));

      const fill = o.asset ? "#6f5cc4" : o.file ? "#9c6ade" : o.group ? "#3f8f8b" : colorCss(o.color, "#3f8fc4");
      ctx.fillStyle = fill;
      ctx.globalAlpha = o.plane ? 0.35 : 0.72;
      if (o.cylinder || o.sphere) {
        ctx.beginPath();
        ctx.arc(0, 0, Math.max(4, pw / 2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-pw / 2, -ph / 2, pw, ph);
      }

      ctx.globalAlpha = 1;
      ctx.lineWidth = isSel ? 2.5 : 1.2;
      ctx.strokeStyle = isSel ? "#ffd166" : "#d8e4f5";
      if (o.plane || o.group) ctx.setLineDash([4, 3]);
      if (o.cylinder || o.sphere) {
        ctx.beginPath();
        ctx.arc(0, 0, Math.max(4, pw / 2), 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.strokeRect(-pw / 2, -ph / 2, pw, ph);
      }
      ctx.setLineDash([]);

      // Heading tick along local +X
      ctx.strokeStyle = isSel ? "#ffd166" : "rgba(255,255,255,0.65)";
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(Math.max(8, pw / 2), 0); ctx.stroke();
      ctx.restore();

      // Label
      ctx.fillStyle = isSel ? "#ffe599" : "#dce6f5";
      ctx.font = "11px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(name, sx, sy - Math.max(ph, pw) / 2 - 5);
      ctx.textAlign = "left";

      // Rotation handle if selected
      if (isSel) {
        const [hx, hy] = handlePos2d(o.position, o.yaw || 0, Math.max(bb[0], bb[1]) * 0.5);
        ctx.strokeStyle = "#ffd166"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(hx, hy); ctx.stroke();
        ctx.fillStyle = "#ffd166";
        ctx.beginPath(); ctx.arc(hx, hy, 5.5, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Draw robots
    for (const [ns, r] of Object.entries(state.robots)) {
      const isSel = selected && selected.kind === "robot" && selected.name === ns;
      const [sx, sy] = worldToScreen(r.position[0], r.position[1]);
      const rad = Math.max(10, 0.3 * cam2d.ppm);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(-deg2rad(r.yaw || 0));
      ctx.fillStyle = "#f09436";
      ctx.beginPath(); ctx.arc(0, 0, rad, 0, Math.PI * 2); ctx.fill();
      ctx.lineWidth = isSel ? 2.5 : 1.5;
      ctx.strokeStyle = isSel ? "#fff3b0" : "#22160c";
      ctx.stroke();
      // Directional chevron
      ctx.fillStyle = "#1a120a";
      ctx.beginPath();
      ctx.moveTo(rad * 0.8, 0);
      ctx.lineTo(-rad * 0.45, -rad * 0.48);
      ctx.lineTo(-rad * 0.2, 0);
      ctx.lineTo(-rad * 0.45, rad * 0.48);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      ctx.fillStyle = isSel ? "#ffe599" : "#ffd099";
      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(ns + " (" + r.robot + ")", sx, sy - rad - 6);
      ctx.textAlign = "left";

      if (isSel) {
        const [hx, hy] = handlePos2d(r.position, r.yaw || 0, 0.35);
        ctx.strokeStyle = "#fff3b0"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(hx, hy); ctx.stroke();
        ctx.fillStyle = "#fff3b0";
        ctx.beginPath(); ctx.arc(hx, hy, 5.5, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  // Pure Canvas 2D software 3D perspective projector (zero WebGL2 dependency)
  function project3d(x, y, z) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const cy = Math.cos(cam3d.yaw), sy = Math.sin(cam3d.yaw);
    const cp = Math.cos(cam3d.pitch), sp = Math.sin(cam3d.pitch);
    const ex = cam3d.tx + cam3d.dist * cp * cy;
    const ey = cam3d.ty + cam3d.dist * cp * sy;
    const ez = cam3d.tz + cam3d.dist * sp;
    // Camera basis
    let fx = cam3d.tx - ex, fy = cam3d.ty - ey, fz = cam3d.tz - ez;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    // right = normalize(forward x worldUp(0,0,1))
    let rx = fy, ry = -fx, rz = 0;
    const rl = Math.hypot(rx, ry) || 1;
    rx /= rl; ry /= rl;
    // up = right x forward
    const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;

    const dx = x - ex, dy = y - ey, dz = z - ez;
    const cx = dx * rx + dy * ry + dz * rz;
    const cy2 = dx * ux + dy * uy + dz * uz;
    const cz = dx * fx + dy * fy + dz * fz;
    if (cz <= 0.1) return null;
    const focal = Math.min(w, h) * 0.95;
    return [w / 2 + (cx / cz) * focal, h / 2 - (cy2 / cz) * focal, cz];
  }

  function draw3dLine(a, b, color, width = 1) {
    const pa = project3d(a[0], a[1], a[2]);
    const pb = project3d(b[0], b[1], b[2]);
    if (!pa || !pb) return;
    ctx.strokeStyle = color; ctx.lineWidth = width;
    ctx.beginPath(); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]); ctx.stroke();
  }

  function buildBoxFaces(cx, cy, cz, sx, sy, sz, yawDeg, baseColor, isSel) {
    const r = deg2rad(yawDeg || 0), c = Math.cos(r), s = Math.sin(r);
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    const local = [
      [-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
      [-hx, -hy,  hz], [hx, -hy,  hz], [hx, hy,  hz], [-hx, hy,  hz],
    ];
    const pts = local.map(([lx, ly, lz]) => [cx + lx * c - ly * s, cy + lx * s + ly * c, cz + lz]);
    const quads = [
      { idx: [4, 5, 6, 7], shade: 1.0 },
      { idx: [0, 3, 2, 1], shade: 0.5 },
      { idx: [0, 1, 5, 4], shade: 0.78 },
      { idx: [1, 2, 6, 5], shade: 0.88 },
      { idx: [2, 3, 7, 6], shade: 0.68 },
      { idx: [3, 0, 4, 7], shade: 0.72 },
    ];
    const out = [];
    for (const q of quads) {
      const proj = q.idx.map((i) => project3d(pts[i][0], pts[i][1], pts[i][2]));
      if (proj.some((p) => !p)) continue;
      const depth = proj.reduce((acc, p) => acc + p[2], 0) / 4;
      out.push({ proj, depth, color: baseColor, shade: q.shade, stroke: isSel ? "#ffd166" : "rgba(220,235,255,0.45)" });
    }
    return out;
  }

  function shadeRgb(rgb, k) {
    return "rgb(" + rgb.map((v) => Math.round(clamp(v * k, 0, 1) * 255)).join(",") + ")";
  }

  function draw3d() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.fillStyle = "#11141a";
    ctx.fillRect(0, 0, w, h);

    // 10m ground grid
    for (let i = -8; i <= 8; i++) {
      const col = i === 0 ? "#2e3748" : "#1d222e";
      draw3dLine([i, -8, 0], [i, 8, 0], col, 1);
      draw3dLine([-8, i, 0], [8, i, 0], col, 1);
    }
    draw3dLine([0, 0, 0.01], [2, 0, 0.01], "#d9534f", 2);
    draw3dLine([0, 0, 0.01], [0, 2, 0.01], "#5cb85c", 2);
    draw3dLine([0, 0, 0.01], [0, 0, 2], "#4ea1ff", 2);

    if (!state) return;
    const faces = [];
    const labels = [];

    for (const [name, o] of Object.entries(state.objects)) {
      const bb = getObjBBox(name);
      const isSel = selected && selected.kind === "object" && selected.name === name;
      const rgb = Array.isArray(o.color) && o.color.length >= 3
        ? o.color
        : o.asset ? [0.44, 0.36, 0.77] : o.group ? [0.25, 0.56, 0.55] : [0.25, 0.56, 0.77];
      const cz = o.asset || o.file || o.group ? o.position[2] + bb[2] / 2 : o.position[2];
      faces.push(...buildBoxFaces(o.position[0], o.position[1], cz, bb[0], bb[1], bb[2], o.yaw || 0, rgb, isSel));
      const lp = project3d(o.position[0], o.position[1], cz + bb[2] / 2 + 0.15);
      if (lp) labels.push({ x: lp[0], y: lp[1], text: name, color: isSel ? "#ffe599" : "#dce6f5" });
    }
    for (const [ns, r] of Object.entries(state.robots)) {
      const isSel = selected && selected.kind === "robot" && selected.name === ns;
      faces.push(...buildBoxFaces(r.position[0], r.position[1], r.position[2] + 0.2, 0.55, 0.42, 0.35, r.yaw || 0, [0.94, 0.58, 0.21], isSel));
      const lp = project3d(r.position[0], r.position[1], r.position[2] + 0.55);
      if (lp) labels.push({ x: lp[0], y: lp[1], text: ns, color: isSel ? "#ffe599" : "#ffd099" });
    }

    faces.sort((a, b) => b.depth - a.depth);
    for (const f of faces) {
      ctx.fillStyle = shadeRgb(f.color, f.shade);
      ctx.strokeStyle = f.stroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(f.proj[0][0], f.proj[0][1]);
      for (let i = 1; i < f.proj.length; i++) ctx.lineTo(f.proj[i][0], f.proj[i][1]);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    ctx.font = "11px sans-serif"; ctx.textAlign = "center";
    for (const l of labels) {
      ctx.fillStyle = l.color;
      ctx.fillText(l.text, l.x, l.y);
    }
    ctx.textAlign = "left";
  }

  function draw() {
    if (mode === "3d") draw3d();
    else draw2d();
  }

  function renderPalette() {
    if (!state) return;
    const q = (assetSearchEl.value || "").trim().toLowerCase();
    const list = state.assets.filter((a) => !q || a.ref.toLowerCase().includes(q) || a.category.toLowerCase().includes(q));
    assetListEl.innerHTML = "";
    if (!list.length) {
      assetListEl.innerHTML = '<div class="empty-note">No installed assets' + (q ? " match filter" : " yet") + ".</div>";
      return;
    }
    for (const a of list) {
      const div = document.createElement("div");
      div.className = "palette-item";
      div.draggable = true;
      div.dataset.kind = "asset";
      div.dataset.ref = a.ref;
      div.innerHTML =
        '<div><strong>' + a.id + '</strong><span class="badge ' + (a.scope === "global" ? "global" : "") + '">' + a.scope + '</span></div>' +
        '<span class="sub">' + a.library + " · " + a.category + "</span>";
      div.addEventListener("click", () => {
        vscode.postMessage({ type: "addObject", kind: "asset", ref: a.ref, x: snap(cam2d.cx), y: snap(cam2d.cy) });
      });
      div.addEventListener("dragstart", (ev) => {
        ev.dataTransfer.setData("application/x-fw-sim", JSON.stringify({ kind: "asset", ref: a.ref }));
      });
      assetListEl.appendChild(div);
    }
  }

  function renderInspector() {
    btnDup.disabled = !(selected && selected.kind === "object");
    btnDel.disabled = !selected;
    if (!state || !selected) {
      inspectorEl.innerHTML =
        '<h3>Inspector</h3>' +
        '<div class="empty-note">' +
        (state
          ? "<strong>" + state.worldName + "</strong> (fw_world: " + state.version + ")<br>" +
            Object.keys(state.objects).length + " object(s), " + Object.keys(state.robots).length + " robot(s)<br><br>"
          : "") +
        'Click an object or robot on the canvas to inspect or edit it.<br><br>' +
        '<span class="kbd">Drag</span> Move on XY plane<br>' +
        '<span class="kbd">Handle</span> Rotate yaw (+Shift: 15°)<br>' +
        '<span class="kbd">Ctrl/⌘Z</span> Undo · <span class="kbd">Ctrl/⌘⇧Z</span> Redo<br>' +
        '<span class="kbd">D</span> Duplicate · <span class="kbd">Del</span> Delete' +
        "</div>";
      return;
    }
    if (selected.kind === "robot") {
      const r = state.robots[selected.name];
      if (!r) { selected = null; renderInspector(); return; }
      inspectorEl.innerHTML =
        '<h3>Robot: ' + selected.name + '</h3>' +
        '<div class="empty-note">kind: <strong>' + r.robot + '</strong></div>' +
        '<div class="field"><label>Position [X, Y, Z] (m)</label><div class="row3">' +
          '<input id="inpX" type="number" step="0.1" value="' + r.position[0] + '">' +
          '<input id="inpY" type="number" step="0.1" value="' + r.position[1] + '">' +
          '<input id="inpZ" type="number" step="0.1" value="' + r.position[2] + '">' +
        '</div></div>' +
        '<div class="field"><label>Yaw (°)</label>' +
          '<input id="inpYaw" type="number" step="5" value="' + (r.yaw || 0) + '">' +
        '</div>' +
        '<button id="btnApply" class="btn primary">Apply</button>';
      document.getElementById("btnApply").addEventListener("click", () => {
        vscode.postMessage({
          type: "updateRobot",
          name: selected.name,
          robot: {
            robot: r.robot,
            position: [Number(inpX.value), Number(inpY.value), Number(inpZ.value)],
            yaw: Number(inpYaw.value),
          },
        });
      });
      return;
    }

    const o = state.objects[selected.name];
    if (!o) { selected = null; renderInspector(); return; }
    const shapeType = o.box ? "box" : o.cylinder ? "cylinder" : o.sphere ? "sphere" : o.plane ? "plane" : o.asset ? "asset (" + o.asset + ")" : o.file ? "file" : "group";
    let dimHtml = "";
    if (o.box) {
      dimHtml = '<div class="field"><label>Box Size [X, Y, Z] (m)</label><div class="row3">' +
        '<input id="dim0" type="number" step="0.1" min="0.01" value="' + o.box[0] + '">' +
        '<input id="dim1" type="number" step="0.1" min="0.01" value="' + o.box[1] + '">' +
        '<input id="dim2" type="number" step="0.1" min="0.01" value="' + o.box[2] + '">' +
      '</div></div>';
    } else if (o.cylinder) {
      dimHtml = '<div class="field"><label>Cylinder [Radius, Height] (m)</label><div class="row2">' +
        '<input id="dim0" type="number" step="0.05" min="0.01" value="' + o.cylinder.radius + '">' +
        '<input id="dim1" type="number" step="0.1" min="0.01" value="' + o.cylinder.height + '">' +
      '</div></div>';
    } else if (o.sphere) {
      dimHtml = '<div class="field"><label>Sphere Radius (m)</label>' +
        '<input id="dim0" type="number" step="0.05" min="0.01" value="' + o.sphere.radius + '"></div>';
    } else if (o.plane) {
      dimHtml = '<div class="field"><label>Plane Size [X, Y] (m)</label><div class="row2">' +
        '<input id="dim0" type="number" step="0.2" min="0.01" value="' + o.plane[0] + '">' +
        '<input id="dim1" type="number" step="0.2" min="0.01" value="' + o.plane[1] + '">' +
      '</div></div>';
    } else {
      const sc = o.scale || [1, 1, 1];
      dimHtml = '<div class="field"><label>Scale [X, Y, Z]</label><div class="row3">' +
        '<input id="dim0" type="number" step="0.1" min="0.01" value="' + sc[0] + '">' +
        '<input id="dim1" type="number" step="0.1" min="0.01" value="' + sc[1] + '">' +
        '<input id="dim2" type="number" step="0.1" min="0.01" value="' + sc[2] + '">' +
      '</div></div>';
    }

    const colVal = o.collision === false ? "none" : o.collision === true || !o.collision ? "coacd" : String(o.collision);
    inspectorEl.innerHTML =
      '<h3>Object: ' + selected.name + '</h3>' +
      '<div class="empty-note">type: <strong>' + shapeType + '</strong></div>' +
      '<div class="field"><label>Position [X, Y, Z] (m)</label><div class="row3">' +
        '<input id="inpX" type="number" step="0.1" value="' + o.position[0] + '">' +
        '<input id="inpY" type="number" step="0.1" value="' + o.position[1] + '">' +
        '<input id="inpZ" type="number" step="0.1" value="' + o.position[2] + '">' +
      '</div></div>' +
      '<div class="field"><label>Yaw (°)</label>' +
        '<input id="inpYaw" type="number" step="5" value="' + (o.yaw || 0) + '">' +
      '</div>' +
      dimHtml +
      '<div class="row2">' +
        '<div class="field"><label>Color</label><input id="inpColor" type="color" value="' + rgbToHex(o.color) + '" style="width:100%;height:26px;background:none;border:1px solid var(--border)"></div>' +
        '<div class="field"><label>Collision</label><select id="inpCollision">' +
          '<option value="coacd"' + (colVal === "coacd" ? " selected" : "") + '>coacd</option>' +
          '<option value="convex_hull"' + (colVal === "convex_hull" ? " selected" : "") + '>convex_hull</option>' +
          '<option value="box"' + (colVal === "box" ? " selected" : "") + '>box</option>' +
          '<option value="none"' + (colVal === "none" ? " selected" : "") + '>none</option>' +
        '</select></div>' +
      '</div>' +
      '<div class="row2">' +
        '<label class="inline" style="font-size:11px"><input id="inpStatic" type="checkbox"' + (o.static !== false ? " checked" : "") + '> Static</label>' +
        '<div class="field"><label>Mass (kg)</label><input id="inpMass" type="number" step="0.5" min="0.01" value="' + (o.mass || 1) + '"' + (o.static !== false ? " disabled" : "") + '></div>' +
      '</div>' +
      '<button id="btnApply" class="btn primary">Apply Changes</button>';

    const inpStatic = document.getElementById("inpStatic");
    const inpMass = document.getElementById("inpMass");
    inpStatic.addEventListener("change", () => { inpMass.disabled = inpStatic.checked; });

    document.getElementById("btnApply").addEventListener("click", () => {
      const next = JSON.parse(JSON.stringify(o));
      next.position = [Number(inpX.value), Number(inpY.value), Number(inpZ.value)];
      const yaw = Number(inpYaw.value);
      if (yaw !== 0 || "yaw" in next) next.yaw = yaw;
      if (next.box) next.box = [Number(dim0.value), Number(dim1.value), Number(dim2.value)];
      else if (next.cylinder) next.cylinder = { radius: Number(dim0.value), height: Number(dim1.value) };
      else if (next.sphere) next.sphere = { radius: Number(dim0.value) };
      else if (next.plane) next.plane = [Number(dim0.value), Number(dim1.value)];
      else {
        const sc = [Number(dim0.value), Number(dim1.value), Number(dim2.value)];
        if (sc[0] !== 1 || sc[1] !== 1 || sc[2] !== 1) next.scale = sc;
        else delete next.scale;
      }
      next.color = hexToRgb(inpColor.value);
      if (inpCollision.value !== "coacd" || "collision" in next) next.collision = inpCollision.value;
      if (!inpStatic.checked) {
        next.static = false;
        next.mass = Math.max(0.01, Number(inpMass.value) || 1);
      } else {
        delete next.static;
        delete next.mass;
      }
      vscode.postMessage({ type: "updateObject", name: selected.name, object: next });
    });
  }

  function updateToolbar() {
    if (!state) return;
    btnUndo.disabled = !state.canUndo;
    btnRedo.disabled = !state.canRedo;
    const nObj = Object.keys(state.objects).length;
    const nRob = Object.keys(state.robots).length;
    hudCounts.textContent = nObj + " object" + (nObj === 1 ? "" : "s") + " · " + nRob + " robot" + (nRob === 1 ? "" : "s");
    const rt = state.runtime;
    rtPill.className = "pill" + (rt.running ? (rt.paused ? " paused" : " running") : "");
    rtPill.textContent = rt.backend + " · " + (rt.running ? (rt.paused ? "paused" : "running") : "stopped");
    btnPauseToggle.style.display = rt.running ? "" : "none";
    btnPauseToggle.textContent = rt.paused ? "Resume" : "Pause";
  }

  // Primitive palette clicks & drag
  for (const el of document.querySelectorAll("#primPalette .palette-item")) {
    const kind = el.dataset.kind;
    el.addEventListener("click", () => {
      vscode.postMessage({ type: "addObject", kind, x: snap(cam2d.cx), y: snap(cam2d.cy) });
    });
    el.addEventListener("dragstart", (ev) => {
      ev.dataTransfer.setData("application/x-fw-sim", JSON.stringify({ kind }));
    });
  }
  canvas.addEventListener("dragover", (ev) => { ev.preventDefault(); });
  canvas.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const raw = ev.dataTransfer.getData("application/x-fw-sim");
    if (!raw) return;
    const payload = JSON.parse(raw);
    const rect = canvas.getBoundingClientRect();
    const [wx, wy] = mode === "2d" ? screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top) : [cam2d.cx, cam2d.cy];
    vscode.postMessage({ type: "addObject", kind: payload.kind, ref: payload.ref, x: snap(wx), y: snap(wy) });
  });

  // Mouse interactions on canvas
  canvas.addEventListener("mousedown", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    if (mode === "3d") {
      drag = { type: "orbit3d", sx, sy, yaw0: cam3d.yaw, pitch0: cam3d.pitch };
      return;
    }
    const hit = ev.button === 0 ? hitTest2d(sx, sy) : null;
    if (!hit) {
      if (ev.button === 0) { selected = null; renderInspector(); draw(); }
      drag = { type: "pan2d", sx, sy, cx0: cam2d.cx, cy0: cam2d.cy };
      return;
    }
    selected = { kind: hit.kind, name: hit.name };
    renderInspector();
    draw();
    const entry = hit.kind === "object" ? state.objects[hit.name] : state.robots[hit.name];
    const [wx, wy] = screenToWorld(sx, sy);
    if (hit.part === "rotate") {
      drag = { type: "rotate", kind: hit.kind, name: hit.name, origYaw: entry.yaw || 0, changed: false };
    } else {
      drag = {
        type: "move",
        kind: hit.kind,
        name: hit.name,
        offX: entry.position[0] - wx,
        offY: entry.position[1] - wy,
        origPos: [...entry.position],
        changed: false,
      };
    }
  });

  window.addEventListener("mousemove", (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    if (mode === "2d") {
      const [wx, wy] = screenToWorld(sx, sy);
      hudCursor.textContent = "x: " + wx.toFixed(2) + "  y: " + wy.toFixed(2);
    }
    if (!drag || !state) return;
    if (drag.type === "orbit3d") {
      cam3d.yaw = drag.yaw0 - (sx - drag.sx) * 0.01;
      cam3d.pitch = clamp(drag.pitch0 + (sy - drag.sy) * 0.01, 0.1, 1.45);
      draw();
      return;
    }
    if (drag.type === "pan2d") {
      cam2d.cx = drag.cx0 - (sx - drag.sx) / cam2d.ppm;
      cam2d.cy = drag.cy0 + (sy - drag.sy) / cam2d.ppm;
      draw();
      return;
    }
    const entry = drag.kind === "object" ? state.objects[drag.name] : state.robots[drag.name];
    if (!entry) return;
    const [wx, wy] = screenToWorld(sx, sy);
    if (drag.type === "move") {
      const nx = snap(wx + drag.offX), ny = snap(wy + drag.offY);
      if (nx !== entry.position[0] || ny !== entry.position[1]) {
        entry.position[0] = nx;
        entry.position[1] = ny;
        drag.changed = true;
        draw();
        const now = performance.now();
        if (drag.kind === "object" && now - lastPreviewTs > 50) {
          lastPreviewTs = now;
          vscode.postMessage({ type: "previewPose", name: drag.name, position: entry.position, yaw: entry.yaw || 0 });
        }
      }
    } else if (drag.type === "rotate") {
      let deg = rad2deg(Math.atan2(wy - entry.position[1], wx - entry.position[0]));
      deg = ev.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
      if (deg !== (entry.yaw || 0)) {
        entry.yaw = deg;
        drag.changed = true;
        draw();
        const now = performance.now();
        if (drag.kind === "object" && now - lastPreviewTs > 50) {
          lastPreviewTs = now;
          vscode.postMessage({ type: "previewPose", name: drag.name, position: entry.position, yaw: deg });
        }
      }
    }
  });

  window.addEventListener("mouseup", () => {
    if (!drag || !state) { drag = null; return; }
    const d = drag;
    drag = null;
    if ((d.type === "move" || d.type === "rotate") && d.changed) {
      const entry = d.kind === "object" ? state.objects[d.name] : state.robots[d.name];
      if (!entry) return;
      renderInspector();
      if (d.kind === "object") {
        vscode.postMessage({ type: "commitPose", name: d.name, position: entry.position, yaw: entry.yaw || 0 });
      } else {
        vscode.postMessage({ type: "updateRobot", name: d.name, robot: entry });
      }
    }
  });

  canvas.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    if (mode === "3d") {
      cam3d.dist = clamp(cam3d.dist * (ev.deltaY > 0 ? 1.12 : 0.89), 2, 60);
      draw();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top;
    const [wx0, wy0] = screenToWorld(sx, sy);
    cam2d.ppm = clamp(cam2d.ppm * (ev.deltaY > 0 ? 0.88 : 1.14), 8, 240);
    const [wx1, wy1] = screenToWorld(sx, sy);
    cam2d.cx += wx0 - wx1;
    cam2d.cy += wy0 - wy1;
    draw();
  }, { passive: false });

  // Toolbar controls
  document.getElementById("mode2d").addEventListener("click", () => {
    mode = "2d";
    document.getElementById("mode2d").classList.add("active");
    document.getElementById("mode3d").classList.remove("active");
    hudHint.textContent = "Drag to move · Drag handle to rotate · Scroll to zoom · Drag empty to pan";
    draw();
  });
  document.getElementById("mode3d").addEventListener("click", () => {
    mode = "3d";
    document.getElementById("mode3d").classList.add("active");
    document.getElementById("mode2d").classList.remove("active");
    hudHint.textContent = "3D Perspective Preview · Drag to orbit · Scroll to zoom";
    draw();
  });
  document.getElementById("btnResetView").addEventListener("click", () => {
    cam2d = { cx: 0, cy: 0, ppm: 48 };
    cam3d = { yaw: -Math.PI * 0.72, pitch: 0.62, dist: 14, tx: 0, ty: 0, tz: 0.5 };
    draw();
  });
  btnUndo.addEventListener("click", () => vscode.postMessage({ type: "undo" }));
  btnRedo.addEventListener("click", () => vscode.postMessage({ type: "redo" }));
  btnDup.addEventListener("click", () => {
    if (selected && selected.kind === "object") vscode.postMessage({ type: "duplicateObject", name: selected.name });
  });
  btnDel.addEventListener("click", () => {
    if (selected) vscode.postMessage({ type: "deleteSelection", kind: selected.kind, name: selected.name });
  });
  btnPauseToggle.addEventListener("click", () => vscode.postMessage({ type: "togglePause" }));
  document.getElementById("btnInstallLib").addEventListener("click", () => vscode.postMessage({ type: "openCommand", command: "fwSim.installLibrary" }));
  document.getElementById("btnImportFile").addEventListener("click", () => vscode.postMessage({ type: "openCommand", command: "fwSim.importAssetFile" }));
  assetSearchEl.addEventListener("input", renderPalette);

  // Keyboard shortcuts (ignore when typing in an input)
  window.addEventListener("keydown", (ev) => {
    if (ev.target && ["INPUT", "SELECT", "TEXTAREA"].includes(ev.target.tagName)) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      vscode.postMessage({ type: ev.shiftKey ? "redo" : "undo" });
    } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "y") {
      ev.preventDefault();
      vscode.postMessage({ type: "redo" });
    } else if ((ev.key === "Delete" || ev.key === "Backspace") && selected) {
      ev.preventDefault();
      vscode.postMessage({ type: "deleteSelection", kind: selected.kind, name: selected.name });
    } else if (ev.key.toLowerCase() === "d" && selected && selected.kind === "object") {
      ev.preventDefault();
      vscode.postMessage({ type: "duplicateObject", name: selected.name });
    }
  });

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m.type === "snapshot") {
      const prev = state;
      state = m.snapshot;
      // Keep the pose being dragged: the snapshot holds the pose on disk, not the one under the mouse.
      if (prev && drag && (drag.type === "move" || drag.type === "rotate")) {
        const coll = drag.kind === "object" ? "objects" : "robots";
        const live = prev[coll][drag.name], next = state[coll][drag.name];
        if (live && next) {
          next.position = live.position;
          next.yaw = live.yaw;
        }
      }
      const prevSel = prev && selected
        ? JSON.stringify(prev[selected.kind === "object" ? "objects" : "robots"][selected.name])
        : undefined;
      if (m.select) selected = m.select;
      if (selected) {
        const exists = selected.kind === "object" ? !!state.objects[selected.name] : !!state.robots[selected.name];
        if (!exists) selected = null;
      }
      updateToolbar();
      renderPalette();
      // Rebuilding the inspector drops the field being typed in: skip it while one has focus
      // and the selected entry did not change.
      const editing = inspectorEl.contains(document.activeElement) && document.activeElement !== inspectorEl;
      const selNow = selected
        ? JSON.stringify(state[selected.kind === "object" ? "objects" : "robots"][selected.name])
        : undefined;
      if (!(editing && !m.select && selNow === prevSel)) renderInspector();
      draw();
    } else if (m.type === "focusObject" && state && state.objects[m.name]) {
      const o = state.objects[m.name];
      selected = { kind: "object", name: m.name };
      cam2d.cx = o.position[0];
      cam2d.cy = o.position[1];
      renderInspector();
      draw();
    }
  });

  resizeCanvas();
  vscode.postMessage({ type: "ready" });
})();
</script>
</body></html>`;
}
