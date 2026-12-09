// The viewer panel's page (a webview): decodes the view's H.264 access units with WebCodecs and draws them on a
// canvas that fills the panel. Messages from the extension (viewer.ts):
//   {type: "stream", codec, width, height, pixelated}  a new stream: (re)configure the decoder, wait for a key frame
//   {type: "au", data: Uint8Array, key, ts}             an access unit (Annex B)
//   {type: "status", text, live}                        what the panel says over the picture (live: the picture moves)
//   {type: "camera", camera: {position, look_at, fov} | null}  a free view's pose: the mouse moves it (null: it does not)
//   {type: "worldStats", fps, render_ms, encode_ms, kib, dropped, recv, kibps}  once a second: frames made in the
//                                                       world and their cost, and received by the extension (KiB/s:
//                                                       what goes on to this page, over the network with VS Code remote)
// and to it: {type: "ready"}, {type: "size", width, height} (device pixels, on resize), {type: "stats", decoded, fps,
// errors, queue} once a second, {type: "move", position, look_at} (at most every MOVE_MS while the mouse moves a free
// view) or {type: "move", reset: true} (double-click: back to world.yaml's pose).

export function viewerPage(nonce: string, cspSource: string, title: string): string {
  const esc = (s: string) =>
    s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  html, body { margin: 0; height: 100%; background: #111; overflow: hidden; font: 12px var(--vscode-font-family, sans-serif); }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  canvas.pixelated { image-rendering: pixelated; }
  canvas.idle { opacity: 0.45; }
  #status { position: absolute; left: 0; right: 0; top: 45%; text-align: center; color: #ddd; text-shadow: 0 0 4px #000; }
  #stats { position: absolute; right: 6px; bottom: 4px; color: #aaa; text-shadow: 0 0 3px #000; cursor: pointer;
    white-space: pre; max-width: calc(100% - 12px); overflow: hidden; user-select: none; }
  #stats.open { background: rgba(0, 0, 0, 0.55); padding: 4px 6px; border-radius: 3px; text-shadow: none;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; }
  #hint { position: absolute; left: 6px; top: 4px; right: 6px; color: #ccc; text-shadow: 0 0 3px #000; opacity: 0;
    transition: opacity 0.6s; pointer-events: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #hint.on { opacity: 1; }
  body.free canvas { cursor: grab; }
  body.free.dragging canvas { cursor: grabbing; }
</style></head>
<body><canvas id="c" width="640" height="360"></canvas><div id="status">waiting for the world…</div><div id="stats" title="Click: where the frames go (world → received → shown)"></div><div id="hint"></div>
<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const canvas = document.getElementById("c"), ctx = canvas.getContext("2d");
  const statusEl = document.getElementById("status"), statsEl = document.getElementById("stats");
  let world = null, worldAt = 0; // the world's last worldStats
  let detail = !!(vscode.getState() || {}).detail; // the stats opened (a click), kept while the panel is
  statsEl.addEventListener("click", () => {
    detail = !detail;
    vscode.setState({ ...(vscode.getState() || {}), detail });
    renderStats(); // at once, with the last second's numbers: not at the next tick
  });
  const SKIP_QUEUE = 60; // access units waiting in the decoder: behind by about 2 s
  let skipped = 0, lastSkipped = 0; // access units thrown away waiting for a key frame (all, and in the last second)
  let dec = null, cfg = null, waitKey = true, decoded = 0, errors = 0, shown = 0, lastShown = performance.now(), size = "";
  function configure() {
    if (dec) { try { dec.close(); } catch (e) {} }
    waitKey = true;
    if (!cfg) return;
    canvas.width = cfg.width; canvas.height = cfg.height;
    canvas.classList.toggle("pixelated", !!cfg.pixelated);
    dec = new VideoDecoder({
      output: (f) => { ctx.drawImage(f, 0, 0, canvas.width, canvas.height); f.close(); decoded++; shown++; },
      error: (e) => { errors++; vscode.postMessage({ type: "error", text: String(e) }); setTimeout(configure, 0); },
    });
    dec.configure({ codec: cfg.codec, codedWidth: cfg.width, codedHeight: cfg.height, optimizeForLatency: true });
  }
  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m.type === "stream") {
      cfg = m;
      if (m.codec === "image") {
        if (dec) { try { dec.close(); } catch (e) {} dec = null; }
        canvas.width = cfg.width; canvas.height = cfg.height;
        canvas.classList.toggle("pixelated", !!cfg.pixelated);
      } else {
        configure();
      }
    } else if (m.type === "frame") {
      const data = m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data);
      const blob = new Blob([data], { type: m.mime || "image/png" });
      createImageBitmap(blob).then((bmp) => {
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width; canvas.height = bmp.height;
        }
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close();
        decoded++; shown++;
      }).catch((e) => { errors++; vscode.postMessage({ type: "error", text: String(e) }); });
    } else if (m.type === "au") {
      if (!dec || dec.state !== "configured") return;
      if (waitKey && !m.key) { skipped++; return; }
      // far behind (the decoder stuck): skip to the next key frame. Not sooner: a delta frame needs the one before, so
      // a skip loses every frame up to the next key frame (seconds apart), and over VS Code remote the frames come in
      // bursts that fill the queue for a moment and drain at once
      if (!m.key && dec.decodeQueueSize > SKIP_QUEUE) { waitKey = true; skipped++; return; }
      waitKey = false;
      const data = m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data);
      dec.decode(new EncodedVideoChunk({ type: m.key ? "key" : "delta", timestamp: m.ts, data }));
    } else if (m.type === "status") {
      statusEl.textContent = m.text || "";
      canvas.classList.toggle("idle", !m.live);
    }
  });
  const report = () => {
    const r = window.devicePixelRatio || 1, s = Math.round(document.body.clientWidth * r) + "x" + Math.round(document.body.clientHeight * r);
    if (s !== size) { size = s; vscode.postMessage({ type: "size", width: Math.round(document.body.clientWidth * r), height: Math.round(document.body.clientHeight * r) }); }
  };
  new ResizeObserver(report).observe(document.body);
  let lastFps = 0; // the fps over the last second (renderStats between ticks)
  function renderStats() {
    const now = performance.now(), fps = lastFps;
    // closed: the fps shown here; open (a click): made in the world → received by the extension → shown here, so
    // where the rate falls is where the time goes
    let text = cfg ? fps.toFixed(0) + " fps" : "";
    if (cfg && detail) {
      text = "shown     " + fps.toFixed(1) + " fps · " + cfg.width + "×" + cfg.height +
        (lastSkipped ? " · " + lastSkipped + " skipped" : "");
      if (world && now - worldAt < 3000) {
        const cost = world.encode_ms != null ? " + encode " + world.encode_ms + " ms (" + world.kib + " KiB)" : "";
        text = "world     " + world.fps.toFixed(1) + " fps · render " + world.render_ms + " ms" + cost +
          (world.dropped ? " · " + world.dropped + " dropped" : "") + "\\n" +
          "received  " + world.recv.toFixed(1) + " fps · " + world.kibps + " KiB/s\\n" + text;
      }
    }
    statsEl.textContent = text;
    statsEl.classList.toggle("open", !!(cfg && detail));
  }
  setInterval(() => {
    const now = performance.now();
    lastFps = shown * 1000 / (now - lastShown);
    lastSkipped = skipped; skipped = 0;
    shown = 0; lastShown = now;
    renderStats();
    vscode.postMessage({ type: "stats", decoded, fps: lastFps, errors, queue: dec ? dec.decodeQueueSize : 0 });
  }, 1000);
  // a free view: orbit about look_at, pan, zoom; the pose goes to the world, the picture follows
  const MOVE_MS = 33;
  const HINT = "drag: orbit · right/Shift drag: pan · wheel: zoom · double-click: back to world.yaml's";
  const hintEl = document.getElementById("hint");
  let hinted = false, hintTimer = null; // the hint shows for a few seconds once a page, then as the canvas' tooltip
  let cam = null, grab = null, lastMove = 0, moveTimer = null;
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  const norm = (a) => { const l = len(a) || 1; return mul(a, 1 / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const round = (a) => a.map((x) => Math.round(x * 1e4) / 1e4);
  function sendMove() {
    moveTimer = null;
    lastMove = performance.now();
    vscode.postMessage({ type: "move", position: round(cam.position), look_at: round(cam.look_at) });
  }
  function moved() {
    if (moveTimer) return;
    const wait = MOVE_MS - (performance.now() - lastMove);
    if (wait <= 0) sendMove(); else moveTimer = setTimeout(sendMove, wait);
  }
  function orbit(dx, dy) {
    const d = sub(cam.position, cam.look_at), r = len(d) || 1;
    const yaw = Math.atan2(d[1], d[0]) - dx * 0.005;
    const pitch = Math.max(-1.5, Math.min(1.5, Math.asin(Math.max(-1, Math.min(1, d[2] / r))) + dy * 0.005));
    cam.position = add(cam.look_at, [r * Math.cos(pitch) * Math.cos(yaw), r * Math.cos(pitch) * Math.sin(yaw), r * Math.sin(pitch)]);
  }
  function pan(dx, dy) {
    const f = norm(sub(cam.look_at, cam.position));
    let right = cross(f, [0, 0, 1]);
    if (len(right) < 1e-6) right = [0, -1, 0]; // looking straight down or up
    right = norm(right);
    const up = cross(right, f);
    const k = len(sub(cam.position, cam.look_at)) * 2 * Math.tan((cam.fov * Math.PI) / 360) / Math.max(1, document.body.clientWidth);
    const t = add(mul(right, -dx * k), mul(up, dy * k));
    cam.position = add(cam.position, t);
    cam.look_at = add(cam.look_at, t);
  }
  canvas.addEventListener("mousedown", (ev) => {
    if (!cam) return;
    ev.preventDefault();
    grab = { x: ev.clientX, y: ev.clientY, pan: ev.button === 2 || ev.button === 1 || ev.shiftKey };
    document.body.classList.add("dragging");
  });
  window.addEventListener("mousemove", (ev) => {
    if (!grab || !cam) return;
    const dx = ev.clientX - grab.x, dy = ev.clientY - grab.y;
    grab.x = ev.clientX; grab.y = ev.clientY;
    if (grab.pan) pan(dx, dy); else orbit(dx, dy);
    moved();
  });
  window.addEventListener("mouseup", () => {
    grab = null;
    document.body.classList.remove("dragging");
  });
  canvas.addEventListener("wheel", (ev) => {
    if (!cam) return;
    ev.preventDefault();
    const d = sub(cam.position, cam.look_at), r = len(d) || 1;
    const r2 = Math.max(0.1, Math.min(500, r * Math.exp(ev.deltaY * 0.001)));
    cam.position = add(cam.look_at, mul(d, r2 / r));
    moved();
  }, { passive: false });
  canvas.addEventListener("dblclick", (ev) => {
    if (!cam) return;
    ev.preventDefault();
    if (moveTimer) { clearTimeout(moveTimer); moveTimer = null; }
    vscode.postMessage({ type: "move", reset: true });
  });
  canvas.addEventListener("contextmenu", (ev) => { if (cam) ev.preventDefault(); });
  window.addEventListener("message", (ev) => {
    if (ev.data.type === "worldStats") { world = ev.data; worldAt = performance.now(); return; }
    if (ev.data.type !== "camera") return;
    const c = ev.data.camera;
    cam = c && c.position ? { position: c.position.slice(), look_at: c.look_at.slice(), fov: c.fov } : null;
    if (!cam) grab = null;
    document.body.classList.toggle("free", !!cam);
    canvas.title = cam ? HINT : "";
    if (cam && !hinted) {
      hinted = true;
      hintEl.textContent = HINT;
      hintEl.classList.add("on");
      hintTimer = setTimeout(() => hintEl.classList.remove("on"), 3000);
    } else if (!cam) {
      if (hintTimer) clearTimeout(hintTimer);
      hintEl.classList.remove("on");
    }
  });

  report();
  vscode.postMessage({ type: "ready" });
})();
</script></body></html>`;
}
