// Viewer panels: a view of the world's (world.yaml's views, or a robot's camera "<instance>/<sensor>") in a webview,
// streamed from the world over RTSP (rtsp.ts; world/fw_world/views.py) and decoded there (viewer_page.ts). A view is
// open in the world only while its panel is visible: the world renders it only while it is open, so a hidden or
// closed panel closes it, and showing the panel again opens it again. The panel waits while the world is not running
// and opens the view once it is. A free view (world.yaml's free: true) is moved by the mouse on the panel: the page
// sends where to, this passes it on (move_view), one request at a time, the latest only.

import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as vscode from "vscode";
import { ImageFrame, MjpegClient } from "./mjpeg";
import { RtspClient } from "./rtsp";
import { StreamTransportKind } from "./shared/types";
import { viewerPage } from "./viewer_page";
import { isCamera, sizeFor, VIEW_SIZES } from "./view_size";
import type { ViewFrameStats } from "./world_client";
import type { WorldController } from "./world_controller";

/** Where a view of world.yaml's is now (open_view's camera, move_view's reply). */
export interface ViewCamera {
  free: boolean;
  position: [number, number, number] | null;
  look_at: [number, number, number];
  fov: number;
}
interface OpenView {
  url: string;
  transport?: StreamTransportKind;
  width: number;
  height: number;
  kind: string;
  camera?: ViewCamera;
}
type MoveRequest = { position: number[]; look_at: number[] } | { reset: true };
type StreamClient = RtspClient | MjpegClient;
export interface ViewerStats {
  decoded: number;
  fps: number;
  errors: number;
  queue: number;
}

const RETRY_MS = 3000;
const RESIZE_MS = 1000;

export class ViewerPanel {
  readonly panel: vscode.WebviewPanel;
  private client: StreamClient | undefined;
  private starting = false;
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

  private page() {
    this.ready = false;
    this.panel.webview.html = viewerPage(
      crypto.randomBytes(16).toString("base64"),
      this.panel.webview.cspSource,
      this.name,
    );
  }

  /** The world's side of a frame beside the panel's: made in the world, received here, shown on the page. */
  worldStats(s: ViewFrameStats | undefined) {
    const now = Date.now();
    const dt = Math.max(1, now - this.ausAt[2]) / 1000;
    const recv = (this.aus - this.ausAt[0]) / dt;
    const kibps = (this.bytes - this.ausAt[1]) / 1024 / dt;
    this.ausAt = [this.aus, this.bytes, now];
    if (!this.ready || !s || !this.client) return;
    void this.panel.webview.postMessage({
      type: "worldStats",
      ...s,
      recv: Math.round(recv * 10) / 10,
      kibps: Math.round(kibps),
    });
  }

  /** The page's camera: where the view is (free ones take the mouse). */
  camera(c: ViewCamera | undefined) {
    if (this.ready) void this.panel.webview.postMessage({ type: "camera", camera: c?.free ? c : null });
  }

  private move(req: MoveRequest) {
    if (this.moving) {
      this.nextMove = req;
      return;
    }
    if (!this.client || !this.ctl.running) return;
    this.moving = true;
    this.ctl
      .request("move_view", { name: this.name, ...req }, 2000)
      .then((r) => {
        if ("reset" in req) this.camera(r as unknown as ViewCamera);
      })
      .catch((e: Error) => this.log(`view ${this.name}: moving it: ${e.message}`))
      .finally(() => {
        this.moving = false;
        const next = this.nextMove;
        this.nextMove = undefined;
        if (next) this.move(next);
      });
  }

  private message(
    m: {
      type: string;
      width?: number;
      text?: string;
      position?: number[];
      look_at?: number[];
      reset?: boolean;
    } & Partial<ViewerStats>,
  ) {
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
      this.stats = { decoded: m.decoded ?? 0, fps: m.fps ?? 0, errors: m.errors ?? 0, queue: m.queue ?? 0 };
    } else if (m.type === "error") {
      this.log(`view ${this.name}: the decoder: ${m.text}`);
    } else if (m.type === "move") {
      if (m.reset) this.move({ reset: true });
      else if (m.position && m.look_at) this.move({ position: m.position, look_at: m.look_at });
    }
  }

  private say(text: string, live = false) {
    const key = `${live}${text}`;
    if (key === this.said || !this.ready) return;
    this.said = key;
    void this.panel.webview.postMessage({ type: "status", text, live });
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
    if (this.client) {
      this.say(this.ctl.state.status?.paused ? "paused" : "", true);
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

  private async start() {
    this.starting = true;
    let client: StreamClient | undefined;
    try {
      const size = this.want;
      const r = (await this.ctl.request(
        "open_view",
        isCamera(this.name) ? { name: this.name } : { name: this.name, width: size[0], height: size[1] },
      )) as unknown as OpenView;
      this.open = [r.width, r.height];
      this.camera(r.camera);
      const useHttp = r.transport === "mjpeg_http" || r.url.startsWith("http://") || r.url.startsWith("https://");
      if (useHttp) {
        const httpClient = new MjpegClient(r.url);
        client = this.client = httpClient;
        void this.panel.webview.postMessage({
          type: "stream",
          codec: "image",
          width: r.width,
          height: r.height,
          pixelated: isCamera(this.name),
        });
        httpClient.on("frame", (f: ImageFrame) => {
          this.aus++;
          this.bytes += f.data.length;
          void this.panel.webview.postMessage({ type: "frame", mime: f.mime, data: f.data });
        });
        httpClient.on("close", (why?: string) => {
          if (this.client !== httpClient) return;
          this.client = undefined;
          this.open = undefined;
          if (why) {
            this.say(why);
            this.later();
          }
        });
        this.say("connecting…");
        await httpClient.start();
      } else {
        const rtspClient = new RtspClient(r.url);
        client = this.client = rtspClient;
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
        rtspClient.on("close", (why?: string) => {
          if (this.client !== rtspClient) return;
          this.client = undefined;
          this.open = undefined;
          if (why) {
            this.say(why);
            this.later();
          }
        });
        this.say("connecting…");
        await rtspClient.start();
        if (!configured) configure("avc1.4d401e");
      }
      if (this.disposed || !this.panel.visible || !this.ctl.running) {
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
      if (!this.disposed) {
        this.say((e as Error).message);
        this.later();
      }
    } finally {
      this.starting = false;
    }
  }

  /** Closes the stream and the view in the world (it renders it no more). */
  stop(why?: string) {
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

  constructor(
    private readonly ctl: WorldController,
    private readonly log: (s: string) => void,
  ) {
    super();
    ctl.on("change", () => {
      for (const p of this.panels.values()) p.sync();
    });
    ctl.on("viewStats", (stats: Record<string, ViewFrameStats>) => {
      for (const p of this.panels.values()) p.worldStats(stats[p.name]);
    });
    ctl.on("cameras", (cameras: Record<string, ViewCamera>) => {
      for (const p of this.panels.values()) if (p.streaming) p.camera(cameras[p.name]);
    });
    ctl.on("view", (e: { name: string; open: boolean; why?: string }) => {
      if (!e.open && !/^opened again at |^closed$/.test(e.why ?? ""))
        this.panels.get(e.name)?.closedByWorld(e.why ?? "");
    });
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
    for (const p of [...this.panels.values()]) p.panel.dispose();
  }
}
