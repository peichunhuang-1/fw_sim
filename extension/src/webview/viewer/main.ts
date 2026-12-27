// Browser entry point for the live camera / spectator Viewer webview.
// Decodes H.264 access units via WebCodecs or PNG/JPEG frames via createImageBitmap,
// handles free-camera orbit/pan/zoom, and reports frame telemetry.

import { roundVec } from "../../shared/pose";
import type { HostToViewerMessage, ViewerToHostMessage, ViewerWorldStats } from "../../shared/webview_protocol";
import { byId } from "../dom";
import { type FreeView, orbited, panned, zoomed } from "./mouse";
import { Playout } from "./playout";

interface ViewerPersistedState {
  detail?: boolean;
}

interface StreamConfig {
  codec: string;
  width: number;
  height: number;
  pixelated: boolean;
}

const vscode = acquireVsCodeApi<ViewerPersistedState>();
const post = (msg: ViewerToHostMessage): void => vscode.postMessage(msg);

const canvas = byId<HTMLCanvasElement>("c");
const ctx = canvas.getContext("2d");
if (!ctx) throw new Error("2D canvas context unavailable");
const statusEl = byId<HTMLElement>("status");
const statsEl = byId<HTMLElement>("stats");
const hintEl = byId<HTMLElement>("hint");
const saveEl = byId<HTMLElement>("save");

let world: ViewerWorldStats | null = null;
let worldAt = 0;
let detail = Boolean(vscode.getState()?.detail);

const SKIP_QUEUE = 120;
let skipped = 0;
let lastSkipped = 0;
let dec: VideoDecoder | null = null;
let cfg: StreamConfig | null = null;
let waitKey = true;
/** Decoders that failed one after another without a picture. After a few the page says so and tries only now and then. */
let failures = 0;
const FEW_FAILURES = 3;
const NEXT_TRY_MS = 5000;
let nextTry: ReturnType<typeof setTimeout> | undefined;
let decoded = 0;
let errors = 0;
let shown = 0;
let lastShown = performance.now();
const playout = new Playout<VideoFrame>();
let lastFps = 0;
let sizeKey = "";
let streamGen = 0;
let rafId = 0;
let decodingImage = false;
let pendingImage: { mime?: string; data: Uint8Array | ArrayLike<number> } | null = null;

// Free-camera state
const MOVE_MS = 16;
const HURRY_MS = 300;
const HINT = "Drag: orbit · Right/Shift drag: pan · Wheel: zoom · Double-click: reset";
let hinted = false;
let hintTimer: ReturnType<typeof setTimeout> | null = null;
let cam: FreeView | null = null;
let grab: { x: number; y: number; pan: boolean } | null = null;
let lastMove = -Infinity;
let moveTimer: ReturnType<typeof setTimeout> | null = null;

/** Where it is, as it is told: to a tenth of a millimetre. */
const whereIs = ({ position, look_at }: FreeView) => ({
  position: roundVec(position, 4),
  look_at: roundVec(look_at, 4),
});

function renderStats(): void {
  const now = performance.now();
  const fps = lastFps;
  const simHz = world && now - worldAt < 3000 && typeof world.sim_hz === "number" ? world.sim_hz : null;
  let text = cfg ? `${fps.toFixed(0)} fps${simHz !== null ? ` · ${simHz.toFixed(1)} Hz sim` : ""}` : "";
  if (cfg && detail) {
    text = `shown     ${fps.toFixed(1)} fps · ${cfg.width}×${cfg.height}${lastSkipped ? ` · ${lastSkipped} skipped` : ""}${cfg.codec === "image" ? "" : ` · smoothing ${playout.delay.toFixed(0)} ms`}`;
    if (world && now - worldAt < 3000) {
      const cost =
        world.encode_ms !== undefined && world.encode_ms !== null
          ? ` + encode ${world.encode_ms} ms (${world.kib ?? 0} KiB)`
          : "";
      text =
        `world     ${world.fps.toFixed(1)} fps${simHz !== null ? ` · ${simHz.toFixed(2)} Hz of sim time` : ""} · render ${world.render_ms} ms${world.render_scope === "cpu" ? " CPU" : ""}${cost}` +
        `${world.dropped ? ` · ${world.dropped} dropped` : ""}\n` +
        `received  ${world.recv.toFixed(1)} fps · ${world.kibps} KiB/s\n` +
        text;
    }
  }
  statsEl.textContent = text;
  statsEl.classList.toggle("open", Boolean(cfg && detail));
}

statsEl.addEventListener("click", () => {
  detail = !detail;
  vscode.setState({ ...(vscode.getState() ?? {}), detail });
  renderStats();
});

function stopPlayoutLoop(): void {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function startPlayoutLoop(): void {
  if (!rafId) rafId = requestAnimationFrame(showDue);
}

function closeDecoder(): void {
  stopPlayoutLoop();
  if (!dec) return;
  try {
    dec.close();
  } catch {
    // ignore already-closed decoder
  }
  dec = null;
}

function showStatus(text: string): void {
  statusEl.textContent = text;
  statusEl.classList.toggle("visible", Boolean(text));
}

function configureDecoder(): void {
  clearTimeout(nextTry);
  closeDecoder();
  waitKey = true;
  playout.clear();
  if (!cfg) return;
  canvas.classList.toggle("pixelated", Boolean(cfg.pixelated));
  const { codec } = cfg;
  dec = new VideoDecoder({
    output: (frame) => {
      if (failures >= FEW_FAILURES) showStatus("");
      failures = 0;
      decoded++;
      playout.push(frame, frame.timestamp / 1000, performance.now());
    },
    error: (err) => {
      errors++;
      failures++;
      post({ type: "error", text: String(err) });
      if (failures >= FEW_FAILURES) showStatus(`This view's video (${codec}) cannot be decoded here: ${err.message}`);
      nextTry = setTimeout(configureDecoder, failures < FEW_FAILURES ? 0 : NEXT_TRY_MS);
    },
  });
  dec.configure({ codec: cfg.codec, codedWidth: cfg.width, codedHeight: cfg.height, optimizeForLatency: true });
  startPlayoutLoop();
}

/** At each refresh of the screen: the picture that is due. While the mouse moves the camera, the newest at once. */
function showDue(now: number): void {
  rafId = dec ? requestAnimationFrame(showDue) : 0;
  const frame = playout.take(now, now - lastMove < HURRY_MS);
  if (!frame || !ctx || !cfg) return frame?.close();
  if (canvas.width !== cfg.width || canvas.height !== cfg.height) {
    // only now: setting it clears the canvas, which shows the last stream's picture until here
    canvas.width = cfg.width;
    canvas.height = cfg.height;
  }
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
  frame.close();
  shown++;
}

function reportSize(): void {
  const r = window.devicePixelRatio || 1;
  const width = Math.round(document.body.clientWidth * r);
  const height = Math.round(document.body.clientHeight * r);
  const key = `${width}x${height}`;
  if (key !== sizeKey) {
    sizeKey = key;
    post({ type: "size", width, height });
  }
}

new ResizeObserver(reportSize).observe(document.body);

setInterval(() => {
  const now = performance.now();
  lastFps = (shown * 1000) / Math.max(1, now - lastShown);
  lastSkipped = skipped;
  skipped = 0;
  shown = 0;
  lastShown = now;
  renderStats();
  post({ type: "stats", decoded, fps: lastFps, errors, queue: dec ? dec.decodeQueueSize : 0 });
}, 1000);

function sendMove(): void {
  moveTimer = null;
  if (!cam) return;
  lastMove = performance.now();
  saveEl.hidden = false;
  post({ type: "move", ...whereIs(cam) });
}
saveEl.addEventListener("click", () => {
  if (cam) post({ type: "save", ...whereIs(cam) });
});

function scheduleMove(): void {
  if (moveTimer) return;
  const wait = MOVE_MS - (performance.now() - lastMove);
  if (wait <= 0) sendMove();
  else moveTimer = setTimeout(sendMove, wait);
}

canvas.addEventListener("mousedown", (ev) => {
  if (!cam) return;
  ev.preventDefault();
  grab = { x: ev.clientX, y: ev.clientY, pan: ev.button === 2 || ev.button === 1 || ev.shiftKey };
  document.body.classList.add("dragging");
});
window.addEventListener("mousemove", (ev) => {
  if (!grab || !cam) return;
  const dx = ev.clientX - grab.x;
  const dy = ev.clientY - grab.y;
  grab.x = ev.clientX;
  grab.y = ev.clientY;
  cam = grab.pan ? panned(cam, dx, dy, document.body.clientWidth) : orbited(cam, dx, dy);
  scheduleMove();
});
window.addEventListener("mouseup", () => {
  grab = null;
  document.body.classList.remove("dragging");
});
canvas.addEventListener(
  "wheel",
  (ev) => {
    if (!cam) return;
    ev.preventDefault();
    cam = zoomed(cam, ev.deltaY);
    scheduleMove();
  },
  { passive: false },
);
canvas.addEventListener("dblclick", (ev) => {
  if (!cam) return;
  ev.preventDefault();
  if (moveTimer) {
    clearTimeout(moveTimer);
    moveTimer = null;
  }
  post({ type: "move", reset: true });
});
canvas.addEventListener("contextmenu", (ev) => {
  if (cam) ev.preventDefault();
});

function decodeNextImage(): void {
  if (decodingImage || !pendingImage || !ctx) return;
  const next = pendingImage;
  const gen = streamGen;
  pendingImage = null;
  decodingImage = true;
  const raw = next.data instanceof Uint8Array ? next.data : new Uint8Array(next.data);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const blob = new Blob([copy], { type: next.mime || "image/png" });
  void createImageBitmap(blob)
    .then((bmp) => {
      if (gen !== streamGen) {
        bmp.close();
        return;
      }
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      bmp.close();
      decoded++;
      shown++;
    })
    .catch((err) => {
      errors++;
      post({ type: "error", text: String(err) });
    })
    .finally(() => {
      decodingImage = false;
      if (pendingImage) decodeNextImage();
    });
}

// Single unified host -> webview message handler
window.addEventListener("message", (ev: MessageEvent<HostToViewerMessage>) => {
  const m = ev.data;
  switch (m.type) {
    case "stream":
      streamGen++;
      pendingImage = null;
      failures = 0;
      clearTimeout(nextTry);
      cfg = { codec: m.codec, width: m.width, height: m.height, pixelated: m.pixelated };
      if (m.codec === "image") {
        closeDecoder();
        playout.clear();
        canvas.classList.toggle("pixelated", Boolean(cfg.pixelated));
      } else {
        configureDecoder();
      }
      return;
    case "frame": {
      if (pendingImage) skipped++;
      pendingImage = { mime: m.mime, data: m.data };
      decodeNextImage();
      return;
    }
    case "au": {
      if (dec?.state !== "configured") return;
      if (waitKey && !m.key) {
        skipped++;
        return;
      }
      if (!m.key && dec.decodeQueueSize > SKIP_QUEUE) {
        waitKey = true;
        skipped++;
        return;
      }
      waitKey = false;
      const data = m.data instanceof Uint8Array ? m.data : new Uint8Array(m.data);
      try {
        dec.decode(new EncodedVideoChunk({ type: m.key ? "key" : "delta", timestamp: m.ts, data }));
      } catch (err) {
        errors++;
        waitKey = true;
        post({ type: "error", text: String(err) });
      }
      return;
    }
    case "status":
      showStatus(m.text);
      canvas.classList.toggle("idle", !m.live);
      return;
    case "worldStats":
      world = m;
      worldAt = performance.now();
      return;
    case "camera": {
      const c = m.camera;
      if (!grab || !c?.position) {
        cam = c?.position ? { position: c.position, look_at: c.look_at, up: c.up, fov: c.fov } : null;
      }
      saveEl.hidden = !cam || !c?.moved;
      if (!cam) grab = null;
      document.body.classList.toggle("free", Boolean(cam));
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
      return;
    }
  }
});

reportSize();
post({ type: "ready" });
