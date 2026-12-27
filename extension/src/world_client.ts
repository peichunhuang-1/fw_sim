// The extension's end of the control channel (world/fw_world/control.py): JSON lines over TCP.
// Requests carry an id and get one reply; the world also pushes events (log, world, tick).

import { EventEmitter } from "node:events";
import type * as net from "node:net";
import { errorMessage } from "./shared/format";
import { connectTcp } from "./shared/net";
import {
  type BackendCapabilities,
  type GeoOrigin,
  type StreamTransportKind,
  type Vec3,
  type WorldObject,
} from "./shared/types";

export interface InstanceSummary {
  ns: string;
  robot: string;
  path: string; // robot.yaml inside the container
  prim: string;
  position?: Vec3; // where it was placed (world.yaml)
  yaw?: number; // degrees
  built: { sensors: string[]; actuators: string[]; truth: string[] };
  // the built cameras and depths: what a view can show ("<ns>/<name>")
  cameras?: Record<string, { kind: "camera" | "depth"; width: number; height: number; rate?: number }>;
  declared: { sensors: string[]; actuators: string[]; truth: string[] };
  // the topic of every declared resource, as the world names it (protocol.instance_topics)
  topics: { sensors: Record<string, string>; actuators: Record<string, string>; truth: Record<string, string> };
}

export interface LaunchInfo {
  launch: string;
  ns: string;
  boxes: string[];
  joined: string[];
  missing: string[];
  left?: string[]; // of the missing: said hello, then ended
}

export interface RefusedHello {
  launch: string;
  box: string;
  node: string | null;
  ns: string | null;
  problems: string[];
}

export interface Participants {
  launches: LaunchInfo[];
  refused: RefusedHello[];
}

export interface WorldStatus extends Participants {
  mode: string;
  name: string;
  backend?: string;
  physics_backend?: string;
  render_backend?: string;
  protocol_version?: number;
  capabilities?: BackendCapabilities;
  objects?: Record<string, WorldObject>; // world.yaml's objects as the world has them
  paused: boolean;
  waiting?: string[]; // what lockstep stands still for
  k: number;
  t_ns: number;
  epoch: number;
  resetting?: boolean;
  physics_dt: number;
  geo_origin?: GeoOrigin; // this and the next two: world.yaml's, as the world was built with them
  ground?: boolean;
  light?: number;
  render_dt: number;
  rtf_target: number;
  rtf: number;
  late_ms?: number; // realtime: how long after its time the latest step of the last second began
  unrated?: string[]; // lockstep: the sensors without a rate (r1/encoders) that alone made it wait for fw at many steps
  step_ms?: number;
  render_ms?: number;
  renders_per_s?: number;
  instances: InstanceSummary[];
  views?: Record<string, unknown>; // world.yaml's views as the world has them
  open_views?: Record<
    string,
    {
      url: string;
      transport?: StreamTransportKind;
      kind: string;
      width: number;
      height: number;
      sent: number;
      dropped: number;
    }
  >;
  view_fps?: number; // the rate the views render at in realtime (they give way to the simulation)
}

/** Where an open view's frames go in the world over the last second: frames made per second, the ms rendering one,
 *  and, for a view over HTTP, encoding it and its size; a view over RTSP is encoded on the GPU (NVENC: null), and it says
 *  how many frames its encoder dropped. */
export interface ViewFrameStats {
  fps: number;
  /** Its frames per simulated second, measured from their stamps (null: too few to tell, e.g. paused). */
  sim_hz?: number | null;
  render_ms: number;
  /** "cpu": render_ms is the render call's time on the CPU only; the GPU renders behind it (Isaac's RTX). */
  render_scope?: "cpu";
  encode_ms: number | null;
  kib: number | null;
  dropped?: number;
}

/** Which boxes of a launch are not there: those that ended, and those that never said hello. "" when all are. */
export function missingText(l: LaunchInfo): string {
  const left = l.left ?? [];
  const none = l.missing.filter((b) => !left.includes(b));
  return [
    left.length ? `${left.join(", ")} said hello and has ended: fw's output says why.` : "",
    none.length ? `No hello yet from ${none.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** "waiting for drive (it has ended)": what lockstep stands still for. "" while it runs. */
/** A view's URL at `host`, where the world was reached: it serves its views itself, and the address it names may be one
 * only it can use (127.0.0.1, when the extension runs on another machine). */
export function viewAt(url: string, host: string | undefined): string {
  if (!host) return url;
  const u = new URL(url);
  u.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return u.toString();
}

export function waitingText(status: Pick<WorldStatus, "waiting" | "paused"> | undefined): string {
  return status && !status.paused && status.waiting?.length ? `waiting for ${status.waiting.join(", ")}` : "";
}

/** "the latest step of the last second began 0.4 ms late": what a controller hears as jitter. "" where no step has its
 *  time (lockstep, as fast as it goes) or none is taken. */
export function lateText(status: WorldStatus | undefined): string {
  if (!status || status.paused || status.mode !== "realtime" || !status.rtf_target || !status.late_ms) return "";
  return `the latest step of the last second began ${status.late_ms.toFixed(1)} ms late`;
}

/** What keeps lockstep from taking the steps on its own at which fw has nothing to do. "" when nothing does. */
export function unratedText(status: WorldStatus | undefined): string {
  if (!status?.unrated?.length) return "";
  return `lockstep waits for fw at every step for ${status.unrated.join(", ")}: no rate in robot.yaml`;
}

export type WorldEvent =
  | { event: "log"; level: string; text: string }
  | { event: "world"; world: Record<string, unknown>; instances: InstanceSummary[] }
  | ({ event: "participants" } & Participants)
  | {
      event: "tick";
      k: number;
      t_ns: number;
      rtf: number;
      paused: boolean;
      waiting?: string[];
      late_ms?: number;
      unrated?: string[];
      views?: Record<string, ViewFrameStats>;
    }
  | { event: "mode"; mode: string }
  | { event: "reset" | "start"; epoch: number }
  | { event: "view"; name: string; open: boolean; why?: string };

const WORLD_EVENT_KINDS = new Set(["log", "world", "participants", "tick", "reset", "start", "view", "mode"]);
const MAX_INBOUND_CHARS = 16 << 20;

function isWorldEvent(m: unknown): m is WorldEvent {
  return (
    typeof m === "object" &&
    m !== null &&
    "event" in m &&
    typeof (m as { event?: unknown }).event === "string" &&
    WORLD_EVENT_KINDS.has((m as { event: string }).event)
  );
}

export class WorldClient extends EventEmitter {
  private sock: net.Socket | undefined;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(
    readonly host: string,
    private readonly port: number,
  ) {
    super();
  }

  get connected(): boolean {
    return !!this.sock && !this.sock.destroyed && !this.sock.connecting;
  }

  async connect(timeoutMs = 2000): Promise<void> {
    if (this.connected) return;
    const s = await connectTcp({
      host: this.host,
      port: this.port,
      timeoutMs,
      encoding: "utf8",
      selfConnectMessage: `nothing listens on ${this.port} (the connection reached itself)`,
    });
    this.sock = s;
    s.on("data", (d: string) => this.data(d));
    s.on("close", () => {
      if (this.sock === s) {
        this.sock = undefined;
        for (const p of this.pending.values()) p.reject(new Error("the world closed the connection"));
        this.pending.clear();
        this.emit("close");
      }
    });
  }

  /** Tries to connect until `deadlineMs` passes (the world takes a while to boot). */
  async connectWithin(deadlineMs: number, cancelled: () => boolean = () => false): Promise<void> {
    const end = Date.now() + deadlineMs;
    let lastMsg = "no attempt";
    while (Date.now() < end && !cancelled()) {
      try {
        await this.connect();
        return;
      } catch (e) {
        lastMsg = errorMessage(e);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw new Error(`the world server did not answer on ${this.host}:${this.port}: ${lastMsg}`);
  }

  private data(d: string) {
    if (this.buf.length + d.length > MAX_INBOUND_CHARS) {
      this.close();
      return;
    }
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (isWorldEvent(m)) {
        this.emit("event", m);
      } else if (typeof m.id === "number") {
        const p = this.pending.get(m.id);
        if (p) {
          this.pending.delete(m.id);
          if (m.ok) p.resolve(m);
          else p.reject(new Error(typeof m.error === "string" ? m.error : "the world refused the request"));
        }
      }
    }
  }

  request<T = Record<string, unknown>>(
    cmd: string,
    fields: Record<string, unknown> = {},
    timeoutMs = 10000,
  ): Promise<T> {
    const sock = this.sock;
    if (!sock) return Promise.reject(new Error("not connected to the world"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${cmd}: no answer from the world within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      sock.write(JSON.stringify({ id, cmd, ...fields }) + "\n");
    });
  }

  status(timeoutMs?: number): Promise<WorldStatus> {
    return this.request<WorldStatus>("status", {}, timeoutMs);
  }

  close() {
    const sock = this.sock;
    this.sock = undefined;
    this.buf = "";
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(new Error("connection closed"));
    sock?.destroy();
  }
}
