// HTTP multipart frame stream client (multipart/x-mixed-replace: image/png or image/jpeg).
// Used by simulator-agnostic backends (Mock, Genesis, MuJoCo) via world/fw_world/core/frame_streamer.py.

import { EventEmitter } from "node:events";
import * as http from "node:http";

export interface ImageFrame {
  mime: string;
  data: Uint8Array;
}

/** Streams multipart/x-mixed-replace image frames over HTTP. Events: "frame" (ImageFrame), "close" (why?). */
export class MjpegClient extends EventEmitter {
  private req: http.ClientRequest | undefined;
  private res: http.IncomingMessage | undefined;
  private closed = false;

  constructor(readonly url: string) {
    super();
  }

  start(timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new Error(`${this.url}: no response within ${timeoutMs / 1000} s`));
        }
      }, timeoutMs);

      const req = http.get(this.url, (res) => {
        this.res = res;
        if (res.statusCode !== 200) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(new Error(`${this.url}: HTTP ${res.statusCode}`));
          }
          res.resume();
          return;
        }
        const ct = String(res.headers["content-type"] ?? "");
        const m = /boundary=([^\s;]+)/i.exec(ct);
        const boundary = Buffer.from(`--${(m?.[1] ?? "frame").replace(/^"|"$/g, "")}`);
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve();
        }
        let buf: Buffer = Buffer.alloc(0);
        res.on("data", (chunk: Buffer) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          buf = this.parseFrames(buf, boundary);
        });
        res.on("end", () => this.finish(this.closed ? undefined : "the world's stream ended"));
        res.on("error", (e) => this.finish(this.closed ? undefined : e.message));
      });
      this.req = req;
      req.on("error", (e) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(e);
        } else {
          this.finish(this.closed ? undefined : e.message);
        }
      });
    });
  }

  private parseFrames(buf: Buffer, boundary: Buffer): Buffer {
    for (;;) {
      const start = buf.indexOf(boundary);
      if (start < 0) return buf.length > boundary.length ? buf.subarray(buf.length - boundary.length) : buf;
      const afterBoundary = start + boundary.length;
      const headerEnd = buf.indexOf("\r\n\r\n", afterBoundary);
      if (headerEnd < 0) return buf.subarray(start);
      const headerText = buf.subarray(afterBoundary, headerEnd).toString("latin1");
      const headers: Record<string, string> = {};
      for (const line of headerText.split("\r\n")) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const len = Number(headers["content-length"] ?? 0);
      const bodyStart = headerEnd + 4;
      if (len > 0) {
        if (buf.length < bodyStart + len) return buf.subarray(start);
        const payload = buf.subarray(bodyStart, bodyStart + len);
        const mime = headers["content-type"] ?? "image/png";
        this.emit("frame", { mime, data: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength) });
        buf = buf.subarray(bodyStart + len);
      } else {
        const next = buf.indexOf(boundary, bodyStart);
        if (next < 0) return buf.subarray(start);
        const payload = buf.subarray(
          bodyStart,
          next >= 2 && buf[next - 2] === 13 && buf[next - 1] === 10 ? next - 2 : next,
        );
        const mime = headers["content-type"] ?? "image/png";
        this.emit("frame", { mime, data: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength) });
        buf = buf.subarray(next);
      }
    }
  }

  private finish(why: string | undefined): void {
    const had = !!this.req || !!this.res;
    this.req = undefined;
    this.res = undefined;
    if (had) this.emit("close", why);
  }

  close(): void {
    this.closed = true;
    this.res?.destroy();
    this.req?.destroy();
    this.finish(undefined);
  }
}
