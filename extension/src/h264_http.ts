// Low-latency HTTP Annex B H.264 stream client for GenericWorldServer (MuJoCo, Genesis).
// Speaks the binary length-prefixed framing emitted by world/fw_world/core/frame_streamer.py:
//   13-byte big-endian header: [flags: u8 (bit 0 = keyframe), ts_us: u64, length: u32] + Annex B bytes.
// Emits the same "codec", "au" (AccessUnit), and "close" events as RtspClient so ViewerPanel feeds
// both transports into the webview's WebCodecs VideoDecoder without any RTSP/RTP overhead.

import { EventEmitter } from "node:events";
import * as http from "node:http";
import { AccessUnit, codecOf } from "./rtsp";

const HDR_LEN = 13;
const FLAG_KEY = 1;

/** Extracts the first SPS NAL unit (type 7) from an Annex B byte stream, if present. */
export function extractSpsFromAnnexB(data: Uint8Array): Uint8Array | undefined {
  const n = data.length;
  for (let i = 0; i < n - 4; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let start = -1;
    if (data[i + 2] === 1) start = i + 3;
    else if (data[i + 2] === 0 && data[i + 3] === 1) start = i + 4;
    if (start < 0) continue;
    if (start + 3 < n && (data[start] & 0x1f) === 7) {
      let end = n;
      for (let j = start + 1; j < n - 2; j++) {
        if (
          data[j] === 0 &&
          data[j + 1] === 0 &&
          (data[j + 2] === 1 || (j < n - 3 && data[j + 2] === 0 && data[j + 3] === 1))
        ) {
          end = j;
          break;
        }
      }
      return data.subarray(start, end);
    }
    i = start - 1;
  }
  return undefined;
}

/** Streams Annex B H.264 access units over HTTP. Events: "codec" (string), "au" (AccessUnit), "close" (why?). */
export class H264HttpClient extends EventEmitter {
  private req: http.ClientRequest | undefined;
  private res: http.IncomingMessage | undefined;
  private closed = false;
  private codecEmitted = false;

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
        res.socket?.setNoDelay(true);
        if (res.statusCode !== 200) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(new Error(`${this.url}: HTTP ${res.statusCode}`));
          }
          res.resume();
          return;
        }
        const headerCodec = String(res.headers["x-video-codec"] ?? "").trim();
        if (headerCodec) {
          this.codecEmitted = true;
          this.emit("codec", headerCodec);
        }
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve();
        }
        let buf: Buffer = Buffer.alloc(0);
        res.on("data", (chunk: Buffer) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          buf = this.parsePackets(buf);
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

  private parsePackets(buf: Buffer): Buffer {
    while (buf.length >= HDR_LEN) {
      const flags = buf.readUInt8(0);
      const tsUs = Number(buf.readBigUInt64BE(1));
      const len = buf.readUInt32BE(9);
      if (buf.length < HDR_LEN + len) return buf;
      const payload = buf.subarray(HDR_LEN, HDR_LEN + len);
      buf = buf.subarray(HDR_LEN + len);
      if (!len) continue;
      const data = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
      const key = (flags & FLAG_KEY) !== 0;
      if (!this.codecEmitted && key) {
        const sps = extractSpsFromAnnexB(data);
        if (sps && sps.length >= 4) {
          this.codecEmitted = true;
          this.emit("codec", codecOf(sps));
        }
      }
      const au: AccessUnit = { data, key, ts: tsUs };
      this.emit("au", au);
    }
    return buf;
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
