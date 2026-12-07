// The viewer panel's page (a webview): decodes the view's H.264 access units with WebCodecs and draws them on a
// canvas that fills the panel. Messages from the extension (viewer.ts):
//   {type: "stream", codec, width, height, pixelated}  a new stream: (re)configure the decoder, wait for a key frame
//   {type: "au", data: Uint8Array, key, ts}             an access unit (Annex B)
//   {type: "status", text, live}                        what the panel says over the picture (live: the picture moves)
// and to it: {type: "ready"}, {type: "size", width, height} (device pixels, on resize), {type: "stats", decoded, fps,
// errors, queue} once a second.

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
  #stats { position: absolute; right: 6px; bottom: 4px; color: #aaa; text-shadow: 0 0 3px #000; }
</style></head>
<body><canvas id="c" width="640" height="360"></canvas><div id="status">waiting for the world…</div><div id="stats"></div>
<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const canvas = document.getElementById("c"), ctx = canvas.getContext("2d");
  const statusEl = document.getElementById("status"), statsEl = document.getElementById("stats");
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
      if (waitKey && !m.key) return;
      if (!m.key && dec.decodeQueueSize > 4) { waitKey = true; return; } // behind: skip to the next key frame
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
  setInterval(() => {
    const now = performance.now(), fps = shown * 1000 / (now - lastShown);
    shown = 0; lastShown = now;
    statsEl.textContent = cfg ? cfg.width + "×" + cfg.height + " · " + fps.toFixed(1) + " fps" : "";
    vscode.postMessage({ type: "stats", decoded, fps, errors, queue: dec ? dec.decodeQueueSize : 0 });
  }, 1000);
  report();
  vscode.postMessage({ type: "ready" });
})();
</script></body></html>`;
}
