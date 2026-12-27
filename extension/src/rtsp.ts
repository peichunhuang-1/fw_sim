// An RTSP client for Isaac Sim's views (world/fw_world/backends/isaac/views.py): RTP over the RTSP TCP connection (interleaved,
// so nothing but this one loopback connection), H.264 put back together into access units in Annex B (start codes),
// which the viewer's webview decodes with WebCodecs. The world's server (omni.kit.livestream.rtsp) answers DESCRIBE
// once it has a frame, sends SPS and PPS with every key frame, and has no B-frames. Nothing here imports vscode
// (test/unit.test.ts runs the depacketizer and the SDP parts).

import { EventEmitter } from "node:events";
import type * as net from "node:net";
import { connectTcp } from "./shared/net";

export interface AccessUnit {
  data: Uint8Array; // Annex B: each NAL unit after 00 00 00 01
  key: boolean; // an IDR picture is in it
  ts: number; // when the world made it: µs of a clock of its own
}

const START = Buffer.from([0, 0, 0, 1]);
const MAX_RTSP_BUF = 16 << 20;

/** µs of the world's clock to a tick of RTP's 90 kHz: its stamps run at half speed (STAMP_RATE, isaac/views.py). */
const US_PER_TICK = (2 * 1e6) / 90_000;

/** RTP packets of one H.264 stream (RFC 6184: single NAL units, STAP-A, FU-A) to access units, on the marker bit.
 *  An access unit with a packet missing is dropped (the decoder then waits for the next key frame). */
export class H264Depacketizer {
  private nals: Buffer[] = [];
  private fu: Buffer[] | undefined;
  private lastSeq: number | undefined;
  private broken = false;

  /** One RTP packet; an access unit, its `ts` RTP's, when it is the last of one. */
  push(pkt: Buffer): AccessUnit | undefined {
    if (pkt.length < 12 || pkt[0] >> 6 !== 2) return undefined;
    const cc = pkt[0] & 0x0f,
      ext = (pkt[0] & 0x10) !== 0,
      marker = (pkt[1] & 0x80) !== 0;
    const seq = pkt.readUInt16BE(2),
      ts = pkt.readUInt32BE(4);
    let off = 12 + 4 * cc;
    if (ext && pkt.length >= off + 4) off += 4 + 4 * pkt.readUInt16BE(off + 2);
    let end = pkt.length;
    if (pkt[0] & 0x20) end -= pkt[end - 1]; // padding
    if (this.lastSeq !== undefined && seq !== ((this.lastSeq + 1) & 0xffff)) this.broken = true;
    this.lastSeq = seq;
    const pay = pkt.subarray(off, end);
    if (pay.length) {
      const type = pay[0] & 0x1f;
      if (type === 28 && pay.length > 2) {
        // FU-A
        const fuHeader = pay[1];
        if (fuHeader & 0x80) this.fu = [Buffer.from([(pay[0] & 0xe0) | (fuHeader & 0x1f)])];
        if (this.fu) {
          this.fu.push(pay.subarray(2));
          if (fuHeader & 0x40) {
            this.nals.push(Buffer.concat(this.fu));
            this.fu = undefined;
          }
        } else {
          this.broken = true; // a fragment without its start
        }
      } else if (type === 24) {
        // STAP-A
        for (let i = 1; i + 2 <= pay.length;) {
          const n = pay.readUInt16BE(i);
          if (i + 2 + n > pay.length) {
            this.broken = true;
            break;
          }
          this.nals.push(pay.subarray(i + 2, i + 2 + n));
          i += 2 + n;
        }
      } else if (type >= 1 && type <= 23) {
        this.nals.push(pay);
      }
    }
    if (!marker) return undefined;
    const nals = this.nals,
      broken = this.broken || this.fu !== undefined;
    this.nals = [];
    this.fu = undefined;
    this.broken = false;
    if (broken || !nals.length) return undefined;
    const data = Buffer.concat(nals.flatMap((n) => [START, n]));
    return {
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      key: nals.some((n) => (n[0] & 0x1f) === 5),
      ts,
    };
  }
}

/** The WebCodecs codec string of an H.264 stream ("avc1.4d401e") from its SPS (NAL header included). */
export function codecOf(sps: Uint8Array): string {
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

/** The SPS in an SDP's sprop-parameter-sets, if any. */
export function spsOf(sdp: string): Uint8Array | undefined {
  const m = /sprop-parameter-sets=([^;,\s]+)/.exec(sdp);
  return m ? new Uint8Array(Buffer.from(m[1], "base64")) : undefined;
}

/** The media's control URL (SETUP's target) from an SDP and the DESCRIBE's base. */
export function controlOf(sdp: string, base: string): string {
  const all = sdp
    .split(/\r?\n/)
    .filter((l) => l.startsWith("a=control:"))
    .map((l) => l.slice(10).trim())
    .filter((c) => c !== "*");
  const track = all[all.length - 1] ?? "";
  if (/^rtsp:\/\//.test(track)) return track;
  return `${base.replace(/\/$/, "")}/${track}`;
}

interface Reply {
  status: number;
  line: string;
  headers: Record<string, string>;
  body: string;
}

/** Plays one rtsp:// URL. Events: "codec" (codec string, before the first "au"), "au" (AccessUnit), "close" (why: undefined
 *  when close() was called). */
export class RtspClient extends EventEmitter {
  private sock: net.Socket | undefined;
  private buf: Buffer = Buffer.alloc(0);
  private cseq = 0;
  private waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | undefined;
  private depay = new H264Depacketizer();
  private ticks: number | undefined; // the last access unit's RTP time, not wrapped
  private playing = false;
  private session = "";
  private keepAlive: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(readonly url: string) {
    super();
  }

  /** Connects and plays; rejects when the server does not answer (the world answers DESCRIBE once it has a frame). */
  async start(timeoutMs = 10_000): Promise<void> {
    const u = new URL(this.url.replace(/^rtsp:/, "http:"));
    const port = Number(u.port || 554);
    const s = await connectTcp({
      host: u.hostname,
      port,
      timeoutMs,
      timeoutMessage: `${this.url}: no connection within ${timeoutMs / 1000} s`,
      selfConnectMessage: `nothing listens on ${port}`,
    });
    if (this.closed) {
      s.destroy();
      throw new Error("RTSP client closed");
    }
    this.sock = s;
    s.on("data", (d: Buffer) => this.data(d));
    s.on("close", () => this.finish(this.closed ? undefined : "the world's stream ended"));
    const timed = async <T>(p: Promise<T>, what: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          p,
          new Promise<T>((_, rej) => {
            timer = setTimeout(
              () => rej(new Error(`${what}: no answer from the world within ${timeoutMs / 1000} s`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const checkOpen = () => {
      if (this.closed) throw new Error("RTSP client closed");
    };
    try {
      await timed(this.request("OPTIONS", this.url), "OPTIONS");
      checkOpen();
      const d = await timed(this.request("DESCRIBE", this.url, { Accept: "application/sdp" }), "DESCRIBE");
      checkOpen();
      const sps = spsOf(d.body);
      this.emit("codec", sps ? codecOf(sps) : "avc1.4d401e");
      const setup = await timed(
        this.request("SETUP", controlOf(d.body, d.headers["content-base"] ?? this.url), {
          Transport: "RTP/AVP/TCP;unicast;interleaved=0-1",
        }),
        "SETUP",
      );
      checkOpen();
      this.session = (setup.headers.session ?? "").split(";")[0];
      await timed(
        this.request("PLAY", this.url, { Session: this.session, Range: "npt=0.000-" }, () => {
          this.playing = true;
        }),
        "PLAY",
      );
      checkOpen();
      // the server's sessions time out without a word from the client (60 s): a word every 20 s
      this.keepAlive = setInterval(() => this.send("OPTIONS", this.url, { Session: this.session }), 20_000);
      this.keepAlive.unref?.();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  private send(method: string, target: string, headers: Record<string, string> = {}) {
    const h = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    this.sock?.write(`${method} ${target} RTSP/1.0\r\nCSeq: ${++this.cseq}\r\nUser-Agent: fw sim\r\n${h}\r\n`);
  }

  private request(
    method: string,
    target: string,
    headers: Record<string, string> = {},
    onOk?: () => void,
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.waiting = {
        resolve: (r) => {
          if (r.status === 200) {
            onOk?.();
            resolve(r);
          } else {
            reject(new Error(`${method} ${target}: ${r.line}`));
          }
        },
        reject,
      };
      this.send(method, target, headers);
    });
  }

  private data(d: Buffer) {
    if (this.buf.length + d.length > MAX_RTSP_BUF) {
      this.sock?.destroy();
      this.finish("RTSP stream buffer overflow");
      return;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (!this.buf.length) return;
      if (this.buf[0] === 0x24) {
        // $: an interleaved RTP or RTCP packet
        if (this.buf.length < 4) return;
        const n = this.buf.readUInt16BE(2);
        if (this.buf.length < 4 + n) return;
        const ch = this.buf[1],
          pkt = this.buf.subarray(4, 4 + n);
        this.buf = this.buf.subarray(4 + n);
        if (ch === 0 && this.playing) {
          const au = this.depay.push(pkt);
          if (au) {
            // 32 bits wrap after a day: the step from the last one, forwards or back
            this.ticks = this.ticks === undefined ? au.ts : this.ticks + ((au.ts - this.ticks) | 0);
            this.emit("au", { ...au, ts: Math.round(this.ticks * US_PER_TICK) } satisfies AccessUnit);
          }
        }
        continue;
      }
      const head = this.buf.indexOf("\r\n\r\n");
      if (head < 0) return;
      const lines = this.buf.subarray(0, head).toString("latin1").split("\r\n");
      const headers: Record<string, string> = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(":");
        if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      const len = Number(headers["content-length"] ?? 0);
      if (this.buf.length < head + 4 + len) return;
      const body = this.buf.subarray(head + 4, head + 4 + len).toString("utf8");
      this.buf = this.buf.subarray(head + 4 + len);
      const status = Number(/^RTSP\/1\.0 (\d+)/.exec(lines[0])?.[1] ?? 0);
      const w = this.waiting;
      this.waiting = undefined;
      w?.resolve({ status, line: lines[0], headers, body });
    }
  }

  private finish(why: string | undefined) {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = undefined;
    const w = this.waiting;
    this.waiting = undefined;
    w?.reject(new Error(why ?? "RTSP connection closed"));
    if (!this.sock) return;
    this.sock = undefined;
    this.playing = false;
    this.emit("close", why);
  }

  close() {
    this.closed = true;
    if (this.sock && this.session) this.send("TEARDOWN", this.url, { Session: this.session });
    this.sock?.destroy();
    this.finish(undefined);
  }
}
