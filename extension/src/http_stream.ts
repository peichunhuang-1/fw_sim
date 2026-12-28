// A view's frames over HTTP, from the worlds that stream through world/fw_world/core/frame_streamer.py (MuJoCo,
// Genesis, mock): H.264 access units, or pictures (PNG, JPEG). Nothing here imports vscode.

import { EventEmitter } from "node:events";
import * as http from "node:http";
import { type AccessUnit } from "./rtsp";

/** Plays one http:// URL. Events: the frames (the subclass's), and "close" (why: undefined when close() was called). */
abstract class HttpStreamClient extends EventEmitter {
  private req: http.ClientRequest | undefined;
  private closed = false;
  private chunks: Buffer[] = [];
  private size = 0;
  /** No frame is whole before this many bytes are there: what came in is put together once per frame, not per chunk. */
  protected need = 0;

  constructor(readonly url: string) {
    super();
  }

  /** The answer's headers, before the first byte of its body. */
  protected head(_headers: http.IncomingHttpHeaders): void {}

  /** Emits every whole frame at the start of `buf` and returns the rest. */
  protected abstract parse(buf: Buffer): Buffer;

  /** Connects; rejects when the world does not answer with a stream. */
  start(timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      let playing = false;
      const fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
        this.close();
      };
      const timer = setTimeout(
        () => fail(new Error(`${this.url}: no response within ${timeoutMs / 1000} s`)),
        timeoutMs,
      );
      this.req = http.get(this.url, (res) => {
        if (res.statusCode !== 200) {
          fail(new Error(`${this.url}: HTTP ${res.statusCode}`));
          return;
        }
        clearTimeout(timer);
        playing = true;
        res.socket.setNoDelay(true);
        this.head(res.headers);
        res.on("data", (d: Buffer) => this.data(d));
        res.on("end", () => this.finish("the world's stream ended"));
        res.on("error", (e) => this.finish(e.message));
        resolve();
      });
      this.req.on("error", (e) => (playing ? this.finish(e.message) : fail(e)));
    });
  }

  private data(d: Buffer): void {
    this.chunks.push(d);
    this.size += d.length;
    if (this.size < this.need) return;
    this.need = 0;
    const rest = this.parse(this.chunks.length > 1 ? Buffer.concat(this.chunks, this.size) : d);
    this.chunks = [rest];
    this.size = rest.length;
  }

  private finish(why: string | undefined): void {
    if (!this.req) return;
    this.req = undefined;
    this.emit("close", this.closed ? undefined : why);
  }

  close(): void {
    this.closed = true;
    this.req?.destroy();
    this.finish(undefined);
  }
}

/** The bytes as a message to a webview takes them. */
export const bytes = (b: Buffer): Uint8Array => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

/** H.264 in Annex B, each access unit after a big-endian header: flags u8 (1: a key frame), ts u64 (µs), length u32.
 *  Events: "codec" (string) and "au" (AccessUnit), as RtspClient's. */
export class H264HttpClient extends HttpStreamClient {
  protected override head(headers: http.IncomingHttpHeaders): void {
    this.emit("codec", String(headers["x-video-codec"]));
  }

  protected parse(buf: Buffer): Buffer {
    const HEADER = 13;
    while (buf.length >= HEADER) {
      const end = HEADER + buf.readUInt32BE(9);
      if (buf.length < end) {
        this.need = end;
        break;
      }
      const au: AccessUnit = {
        data: bytes(buf.subarray(HEADER, end)),
        key: (buf.readUInt8(0) & 1) !== 0,
        ts: Number(buf.readBigUInt64BE(1)),
      };
      this.emit("au", au);
      buf = buf.subarray(end);
    }
    return buf;
  }
}

export interface ImageFrame {
  mime: string;
  data: Uint8Array;
}

/** Whole pictures, multipart/x-mixed-replace, each part with its Content-Length. Event: "frame" (ImageFrame). */
export class MjpegClient extends HttpStreamClient {
  protected parse(buf: Buffer): Buffer {
    for (;;) {
      const blank = buf.indexOf("\r\n\r\n");
      if (blank < 0) return buf;
      const headers = buf.toString("latin1", 0, blank);
      const start = blank + 4;
      const end = start + Number(/^content-length: *(\d+)/im.exec(headers)?.[1] ?? 0);
      if (buf.length < end) {
        this.need = end;
        return buf;
      }
      const mime = /^content-type: *(\S+)/im.exec(headers)?.[1] ?? "image/png";
      const frame: ImageFrame = { mime, data: bytes(buf.subarray(start, end)) };
      this.emit("frame", frame);
      buf = buf.subarray(end);
    }
  }
}
