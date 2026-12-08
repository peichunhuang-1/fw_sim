// The extension's end of the control channel (world/fw_world/control.py): JSON lines over TCP.
// Requests carry an id and get one reply; the world also pushes events (log, world, tick).

import { EventEmitter } from "node:events";
import * as net from "node:net";
import { BackendCapabilities, StreamTransportKind, Vec3, WorldObject } from "./shared/types";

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
  objects?: Record<string, WorldObject>; // world.yaml's boxes
  paused: boolean;
  k: number;
  t_ns: number;
  epoch: number;
  resetting?: boolean;
  physics_dt: number;
  render_dt: number;
  rtf_target: number;
  rtf: number;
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
 *  and (the generic server: Genesis, MuJoCo, mock) encoding it as PNG and its size; Isaac encodes on the GPU (NVENC,
 *  null) and says how many frames its encoder dropped. */
export interface ViewFrameStats {
  fps: number;
  render_ms: number;
  encode_ms: number | null;
  kib: number | null;
  dropped?: number;
}

export type WorldEvent =
  | { event: "log"; level: string; text: string }
  | { event: "world"; world: Record<string, unknown>; instances: InstanceSummary[] }
  | ({ event: "participants" } & Participants)
  | { event: "tick"; k: number; t_ns: number; rtf: number; paused: boolean; views?: Record<string, ViewFrameStats> }
  | { event: "reset" | "start"; epoch: number }
  | { event: "view"; name: string; open: boolean; why?: string };

export class WorldClient extends EventEmitter {
  private sock: net.Socket | undefined;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {
    super();
  }

  get connected(): boolean {
    return !!this.sock && !this.sock.destroyed && !this.sock.connecting;
  }

  connect(timeoutMs = 2000): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error("timed out"));
      }, timeoutMs);
      s.setEncoding("utf8");
      s.once("connect", () => {
        clearTimeout(timer);
        if (s.localPort === s.remotePort && s.localAddress === s.remoteAddress) {
          // a TCP self-connect: nothing listens yet and the kernel gave this socket the world's port as its source
          // (47811 is in the ephemeral range). Held open, it would keep the booting world from binding that port.
          s.destroy();
          reject(new Error(`nothing listens on ${this.port} (the connection reached itself)`));
          return;
        }
        this.sock = s;
        resolve();
      });
      s.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      s.on("data", (d: string) => this.data(d));
      s.on("close", () => {
        if (this.sock === s) {
          this.sock = undefined;
          for (const p of this.pending.values()) p.reject(new Error("the world closed the connection"));
          this.pending.clear();
          this.emit("close");
        }
      });
    });
  }

  /** Tries to connect until `deadlineMs` passes (the world takes a while to boot). */
  async connectWithin(deadlineMs: number, cancelled: () => boolean = () => false): Promise<void> {
    const end = Date.now() + deadlineMs;
    let last: Error = new Error("no attempt");
    while (Date.now() < end && !cancelled()) {
      try {
        await this.connect();
        return;
      } catch (e) {
        last = e as Error;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw new Error(`the world server did not answer on ${this.host}:${this.port}: ${last.message}`);
  }

  private data(d: string) {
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
      if (m.event) {
        this.emit("event", m as unknown as WorldEvent);
      } else if (typeof m.id === "number" && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!;
        this.pending.delete(m.id);
        if (m.ok) p.resolve(m);
        else p.reject(new Error(typeof m.error === "string" ? m.error : "the world refused the request"));
      }
    }
  }

  request<T = Record<string, unknown>>(
    cmd: string,
    fields: Record<string, unknown> = {},
    timeoutMs = 10000,
  ): Promise<T> {
    if (!this.sock) return Promise.reject(new Error("not connected to the world"));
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
      this.sock!.write(JSON.stringify({ id, cmd, ...fields }) + "\n");
    });
  }

  status(): Promise<WorldStatus> {
    return this.request<WorldStatus>("status");
  }

  close() {
    this.sock?.destroy();
    this.sock = undefined;
  }
}
