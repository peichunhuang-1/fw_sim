// Viewer panels: a view of the world's (world.yaml's views, or a robot's camera "<instance>/<sensor>") in a webview,
// streamed from the world over RTSP (rtsp.ts; world/fw_world/views.py) and decoded there (viewer_page.ts). A view is
// open in the world only while its panel is visible: the world renders it only while it is open, so a hidden or
// closed panel closes it, and showing the panel again opens it again. The panel waits while the world is not running
// and opens the view once it is. A free view (world.yaml's free: true) is moved by the mouse on the panel: the page
// sends where to, this passes it on (move_view), one request at a time, the latest only.

import { EventEmitter } from "node:events";
import * as vscode from "vscode";
import { H264HttpClient } from "./h264_http";
import { ImageFrame, MjpegClient } from "./mjpeg";
import { AccessUnit, RtspClient } from "./rtsp";
import { errorMessage } from "./shared/format";
import { StreamTransportKind } from "./shared/types";
import { createNonce } from "./shared/webview_html";
import type { HostToViewerMessage, ViewCamera, ViewerStats, ViewerToHostMessage } from "./shared/webview_protocol";
import { viewerPage } from "./viewer_page";
import { isCamera, sizeFor, VIEW_SIZES } from "./view_size";
import { waitingText, type ViewFrameStats } from "./world_client";
import type { WorldController } from "./world_controller";

export type { ViewCamera, ViewerStats };

interface OpenView {
  url: string;
  transport?: StreamTransportKind;
  codec?: string;
  width: number;
  height: number;
  kind: string;
  camera?: ViewCamera;
}
type MoveRequest = { position: number[]; look_at: number[] } | { reset: true };
type StreamClient = RtspClient | H264HttpClient | MjpegClient;

const RETRY_MS = 3000;
const RESIZE_MS = 1000;

export class ViewerPanel {
  readonly panel: vscode.WebviewPanel;
  private client: StreamClient | undefined;
  private starting = false;
  private startGen = 0;
  private ready = false;
  private want: [number, number] = VIEW_SIZES[0]; // the size the panel would show best
  private open: [number, number] | undefined; // the size open in the world
  private retry: NodeJS.Timeout | undefined;
  private resize: NodeJS.Timeout | undefined;
  private said = "";
  private moving = false; // a move_view in flight
  private nextMove: MoveRequest | undefined; // the latest move asked for meanwhile
  stats: ViewerStats = { decoded: 0, fps: 0, errors: 0, queue: 0 };
  aus = 0; // access units passed to the page
  bytes = 0; // their bytes: what goes to the page (over the network, with VS Code remote)
  private ausAt: [number, number, number] = [0, 0, Date.now()]; // aus, bytes and when, at the world's last stats
  disposed = false;

  constructor(
    readonly name: string,
    private readonly ctl: WorldController,
    private readonly log: (s: string) => void,
    private readonly gone: (p: ViewerPanel) => void,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      "fwSim.viewer",
      `View: ${name}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: false },
    );
    this.page();
    this.panel.webview.onDidReceiveMessage((m) => this.message(m));
    this.panel.onDidChangeViewState(() => {
      if (!this.panel.visible) this.stop("hidden: the world does not render it");
      // shown again: the page loads again (retainContextWhenHidden off) and says ready
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      this.stop();
      this.gone(this);
    });
  }

  private post(msg: HostToViewerMessage) {
    void this.panel.webview.postMessage(msg);
  }

  private page() {
    this.ready = false;
    this.panel.webview.html = viewerPage(createNonce(), this.panel.webview.cspSource, this.name);
  }

  /** The world's side of a frame beside the panel's: made in the world, received here, shown on the page. */
  worldStats(s: ViewFrameStats | undefined) {
    const now = Date.now();
    const dt = Math.max(1, now - this.ausAt[2]) / 1000;
    const recv = (this.aus - this.ausAt[0]) / dt;
    const kibps = (this.bytes - this.ausAt[1]) / 1024 / dt;
    this.ausAt = [this.aus, this.bytes, now];
    if (!this.ready || !s || !this.client) return;
    this.post({
      type: "worldStats",
      ...s,
      recv: Math.round(recv * 10) / 10,
      kibps: Math.round(kibps),
    });
  }

  /** The page's camera: where the view is (free ones take the mouse). */
  camera(c: ViewCamera | undefined) {
    if (this.ready) this.post({ type: "camera", camera: c?.free ? c : null });
  }

  private move(req: MoveRequest) {
    if (this.moving) {
      this.nextMove = req;
      return;
    }
    if (!this.client || !this.ctl.running) return;
    this.moving = true;
    this.ctl
      .request<ViewCamera>("move_view", { name: this.name, ...req }, 2000)
      .then((r) => {
        if ("reset" in req) this.camera(r);
      })
      .catch((e: unknown) => this.log(`view ${this.name}: moving it: ${errorMessage(e)}`))
      .finally(() => {
        this.moving = false;
        const next = this.nextMove;
        this.nextMove = undefined;
        if (next) this.move(next);
      });
  }

  private message(m: ViewerToHostMessage) {
    if (m.type === "ready") {
      this.ready = true;
      this.said = "";
      this.stop(); // a page that loaded again has no decoder: a new stream from its key frame
      this.sync();
    } else if (m.type === "size" && m.width && !isCamera(this.name)) {
      const want = sizeFor(m.width);
      if (want[0] === this.want[0]) return;
      this.want = want;
      if (this.resize) clearTimeout(this.resize);
      this.resize = setTimeout(() => {
        // opened again at the new size once the panel holds still
        this.resize = undefined;
        if (this.open && this.open[0] !== this.want[0]) {
          this.stop();
          this.sync();
        }
      }, RESIZE_MS);
    } else if (m.type === "stats") {
      this.stats = { decoded: m.decoded, fps: m.fps, errors: m.errors, queue: m.queue };
    } else if (m.type === "error") {
      this.log(`view ${this.name}: the decoder: ${m.text}`);
    } else if (m.type === "move") {
      if ("reset" in m && m.reset) this.move({ reset: true });
      else if ("position" in m && "look_at" in m) this.move({ position: m.position, look_at: m.look_at });
    }
  }

  private say(text: string, live = false) {
    // "connecting…" and "no answer" are what the compile looks like from here
    if (this.ctl.state.compiling && this.ctl.running && !live && this.panel.visible) {
      text = "compiling the shaders for the first pictures: several minutes, only the first time";
    }
    const key = `${live}${text}`;
    if (key === this.said || !this.ready) return;
    this.said = key;
    this.post({ type: "status", text, live });
  }

  /** Opens the view when it can be shown (the page is up, the panel visible, the world running), else says why not. */
  sync() {
    if (this.disposed || !this.ready || !this.panel.visible) return;
    if (!this.ctl.running) {
      this.stop();
      const phase = this.ctl.state.phase;
      this.say(
        phase === "starting"
          ? "the world is starting…"
          : phase === "elsewhere"
            ? "another folder's world is running"
            : "the world is not running",
      );
      return;
    }
    if (this.client && this.ctl.state.compiling) {
      this.say("");
      return;
    }
    if (this.client) {
      this.say(this.ctl.state.status?.paused ? "paused" : waitingText(this.ctl.state.status), true);
      return;
    }
    if (!this.starting && !this.retry) void this.start();
  }

  private later() {
    if (this.retry || this.disposed) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.sync();
    }, RETRY_MS);
  }

  private attachCloseHandler(client: StreamClient): void {
    client.on("close", (why?: string) => {
      if (this.client !== client) return;
      this.client = undefined;
      this.open = undefined;
      if (why) {
        this.say(why);
        this.later();
      }
    });
  }

  private async attachMjpegStream(r: OpenView): Promise<StreamClient> {
    const httpClient = new MjpegClient(r.url);
    this.client = httpClient;
    void this.panel.webview.postMessage({
      type: "stream",
      codec: "image",
      width: r.width,
      height: r.height,
      pixelated: isCamera(this.name),
    });
    // Backpressure over VS Code Remote / Wi-Fi: keep at most one image postMessage in flight, overwriting stale frames
    let inFlight = false;
    let pending: ImageFrame | undefined;
    const flush = (frame: ImageFrame) => {
      inFlight = true;
      void Promise.resolve(this.panel.webview.postMessage({ type: "frame", mime: frame.mime, data: frame.data }))
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (this.client === httpClient && pending) {
            const next = pending;
            pending = undefined;
            flush(next);
          }
        });
    };
    httpClient.on("frame", (f: ImageFrame) => {
      this.aus++;
      this.bytes += f.data.length;
      if (inFlight) pending = f;
      else flush(f);
    });
    this.attachCloseHandler(httpClient);
    this.say("connecting…");
    await httpClient.start();
    return httpClient;
  }

  private async attachH264HttpStream(r: OpenView): Promise<StreamClient> {
    const h264Client = new H264HttpClient(r.url);
    this.client = h264Client;
    let configured = false;
    const configure = (codec: string) => {
      configured = true;
      void this.panel.webview.postMessage({
        type: "stream",
        codec,
        width: r.width,
        height: r.height,
        pixelated: isCamera(this.name),
      });
    };
    h264Client.on("codec", configure);
    h264Client.on("au", (au: AccessUnit) => {
      this.aus++;
      this.bytes += au.data.length;
      void this.panel.webview.postMessage({ type: "au", data: au.data, key: au.key, ts: au.ts });
    });
    this.attachCloseHandler(h264Client);
    this.say("connecting…");
    await h264Client.start();
    if (!configured) configure(r.codec || "avc1.4d401f");
    return h264Client;
  }

  private async attachRtspStream(r: OpenView): Promise<StreamClient> {
    const rtspClient = new RtspClient(r.url);
    this.client = rtspClient;
    let configured = false;
    const configure = (codec: string) => {
      configured = true;
      void this.panel.webview.postMessage({
        type: "stream",
        codec,
        width: r.width,
        height: r.height,
        pixelated: isCamera(this.name),
      });
    };
    rtspClient.on("codec", configure); // from DESCRIBE, before any access unit
    rtspClient.on("au", (au) => {
      this.aus++;
      this.bytes += au.data.length;
      void this.panel.webview.postMessage({ type: "au", data: au.data, key: au.key, ts: au.ts });
    });
    this.attachCloseHandler(rtspClient);
    this.say("connecting…");
    await rtspClient.start();
    if (!configured) configure("avc1.4d401e");
    return rtspClient;
  }

  private async start() {
    this.starting = true;
    const gen = ++this.startGen;
    let client: StreamClient | undefined;
    try {
      const size = this.want;
      const r = await this.ctl.request<OpenView>(
        "open_view",
        isCamera(this.name) ? { name: this.name } : { name: this.name, width: size[0], height: size[1] },
      );
      if (gen !== this.startGen || this.disposed || !this.panel.visible || !this.ctl.running) {
        this.stop();
        return;
      }
      this.open = [r.width, r.height];
      this.camera(r.camera);
      if (r.transport === "h264_http") {
        client = await this.attachH264HttpStream(r);
      } else if (r.transport === "mjpeg_http" || r.url.startsWith("http://") || r.url.startsWith("https://")) {
        client = await this.attachMjpegStream(r);
      } else {
        client = await this.attachRtspStream(r);
      }
      if (gen !== this.startGen || this.disposed || !this.panel.visible || !this.ctl.running) {
        this.stop();
        return;
      }
      this.said = "";
      this.sync();
    } catch (e) {
      if (client && this.client === client) {
        client.close();
        this.client = undefined;
      }
      this.open = undefined;
      if (!this.disposed && gen === this.startGen) {
        this.say(errorMessage(e));
        this.later();
      }
    } finally {
      this.starting = false;
    }
  }

  /** Closes the stream and the view in the world (it renders it no more). */
  stop(why?: string) {
    this.startGen++;
    if (this.resize) {
      clearTimeout(this.resize);
      this.resize = undefined;
    }
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    const c = this.client;
    this.client = undefined;
    c?.close();
    if (c || this.open) {
      this.open = undefined;
      if (this.ctl.running) void this.ctl.request("close_view", { name: this.name }).catch(() => undefined);
    }
    if (why) this.say(why);
  }

  /** The world closed the view by itself (gone from world.yaml, the robot removed, nobody watched it). */
  closedByWorld(why: string) {
    if (!this.client && !this.open) return;
    const c = this.client;
    this.client = undefined;
    this.open = undefined;
    c?.close();
    this.say(`closed by the world: ${why}`);
    this.later();
  }

  get streaming(): boolean {
    return !!this.client;
  }
}

/** The open viewer panels, one per view. "change": a panel opened or closed. */
export class Viewers extends EventEmitter {
  readonly panels = new Map<string, ViewerPanel>();
  private readonly onCtlChange: () => void;
  private readonly onViewStats: (stats: Record<string, ViewFrameStats>) => void;
  private readonly onCameras: (cameras: Record<string, ViewCamera>) => void;
  private readonly onViewEvent: (e: { name: string; open: boolean; why?: string }) => void;

  constructor(
    private readonly ctl: WorldController,
    private readonly log: (s: string) => void,
  ) {
    super();
    this.onCtlChange = () => {
      for (const p of this.panels.values()) p.sync();
    };
    this.onViewStats = (stats) => {
      for (const p of this.panels.values()) p.worldStats(stats[p.name]);
    };
    this.onCameras = (cameras) => {
      for (const p of this.panels.values()) if (p.streaming) p.camera(cameras[p.name]);
    };
    this.onViewEvent = (e) => {
      if (!e.open && !/^opened again at |^closed$/.test(e.why ?? ""))
        this.panels.get(e.name)?.closedByWorld(e.why ?? "");
    };
    ctl.on("change", this.onCtlChange);
    ctl.on("viewStats", this.onViewStats);
    ctl.on("cameras", this.onCameras);
    ctl.on("view", this.onViewEvent);
  }

  /** The panel of view `name`, made or brought to the front. */
  open(name: string): ViewerPanel {
    const have = this.panels.get(name);
    if (have) {
      have.panel.reveal(undefined, true);
      return have;
    }
    const p = new ViewerPanel(name, this.ctl, this.log, (gone) => {
      if (this.panels.get(name) === gone) this.panels.delete(name);
      this.emit("change");
    });
    this.panels.set(name, p);
    this.emit("change");
    return p;
  }

  dispose() {
    this.ctl.off("change", this.onCtlChange);
    this.ctl.off("viewStats", this.onViewStats);
    this.ctl.off("cameras", this.onCameras);
    this.ctl.off("view", this.onViewEvent);
    for (const p of [...this.panels.values()]) p.panel.dispose();
  }
}
