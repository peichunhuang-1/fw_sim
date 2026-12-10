// Unit tests for the views' client (src/rtsp.ts): H.264 out of RTP, the SDP's parts, and a whole RTSP session
// against a server of the test's own on loopback (the world's is tests/check_views.sh and npm run e2e).
//   npm test

import assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import { test } from "node:test";
import { extractSpsFromAnnexB, H264HttpClient } from "../src/h264_http";
import { AccessUnit, codecOf, controlOf, H264Depacketizer, RtspClient, spsOf } from "../src/rtsp";
import { isCamera, sizeFor } from "../src/view_size";

let seq = 100;
function rtp(payload: Buffer, marker: boolean, ts = 9000): Buffer {
  const h = Buffer.alloc(12);
  h[0] = 0x80;
  h[1] = (marker ? 0x80 : 0) | 96;
  h.writeUInt16BE(seq++ & 0xffff, 2);
  h.writeUInt32BE(ts, 4);
  h.writeUInt32BE(0x1234, 8);
  return Buffer.concat([h, payload]);
}
const nal = (type: number, n: number, ref = 3) =>
  Buffer.concat([Buffer.from([(ref << 5) | type]), Buffer.alloc(n, type)]);
const annexB = (...nals: Buffer[]) => Buffer.concat(nals.flatMap((x) => [Buffer.from([0, 0, 0, 1]), x]));
const SPS = Buffer.from([0x67, 0x4d, 0x40, 0x1e, 0x95, 0x90]);

/** Packets of one access unit: SPS and PPS in a STAP-A, the IDR slice in FU-A fragments of `mtu`. */
function keyFrame(idr: Buffer, mtu = 1000, ts = 9000): Buffer[] {
  const pps = nal(8, 3);
  const stap = Buffer.concat([Buffer.from([24]), Buffer.from([0, SPS.length]), SPS, Buffer.from([0, pps.length]), pps]);
  const out = [rtp(stap, false, ts)];
  const body = idr.subarray(1);
  for (let i = 0; i < body.length; i += mtu) {
    const start = i === 0,
      end = i + mtu >= body.length;
    const fu = Buffer.from([(idr[0] & 0xe0) | 28, (start ? 0x80 : 0) | (end ? 0x40 : 0) | (idr[0] & 0x1f)]);
    out.push(rtp(Buffer.concat([fu, body.subarray(i, i + mtu)]), end, ts));
  }
  return out;
}

test("depacketizer: a key frame in a STAP-A and FU-A fragments, then a single-NAL frame", () => {
  const d = new H264Depacketizer();
  const idr = nal(5, 2500);
  const pkts = keyFrame(idr);
  const got = pkts.map((p) => d.push(p));
  assert.deepEqual(got.slice(0, -1), new Array(pkts.length - 1).fill(undefined), "nothing before the marker");
  const au = got[got.length - 1] as AccessUnit;
  assert.ok(au.key);
  assert.deepEqual(Buffer.from(au.data), annexB(SPS, nal(8, 3), idr));
  const p = nal(1, 300);
  const next = d.push(rtp(p, true, 12000)) as AccessUnit;
  assert.deepEqual([next.key, next.ts, Buffer.from(next.data)], [false, 12000, annexB(p)]);
});

test("depacketizer: an access unit with a packet lost is dropped, the next one is whole", () => {
  const d = new H264Depacketizer();
  const pkts = keyFrame(nal(5, 2500));
  pkts.splice(2, 1); // a middle fragment lost
  assert.ok(pkts.map((p) => d.push(p)).every((x) => x === undefined));
  const p = nal(1, 10);
  assert.deepEqual(Buffer.from((d.push(rtp(p, true)) as AccessUnit).data), annexB(p));
});

test("the SDP: the SPS, the codec string, the control URL", () => {
  const sdp =
    "v=0\r\nm=video 0 RTP/AVP 96\r\na=control:*\r\na=rtpmap:96 H264/90000\r\n" +
    "a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z01AHpWQCgL/lwFuAhoAgAAB9AAAdTBC,aOuPIA==\r\na=control:stream=0\r\n";
  const sps = spsOf(sdp)!;
  assert.equal(codecOf(sps), "avc1.4d401e");
  assert.equal(controlOf(sdp, "rtsp://127.0.0.1:47820/fw_sim/"), "rtsp://127.0.0.1:47820/fw_sim/stream=0");
  assert.equal(controlOf("a=control:rtsp://h:1/x/stream=0\n", "rtsp://h:1/x"), "rtsp://h:1/x/stream=0");
  assert.equal(spsOf("v=0\r\n"), undefined);
});

test("a whole session: OPTIONS, DESCRIBE, SETUP, PLAY, then access units over the connection; close sends TEARDOWN", async () => {
  const sdp =
    "v=0\r\nm=video 0 RTP/AVP 96\r\na=fmtp:96 packetization-mode=1;sprop-parameter-sets=" +
    `${SPS.toString("base64")},aOuPIA==\r\na=control:stream=0\r\n`;
  const methods: string[] = [];
  let torn = false;
  const server = net.createServer((s) => {
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      for (let i; (i = buf.indexOf("\r\n\r\n")) >= 0;) {
        const req = buf.slice(0, i);
        buf = buf.slice(i + 4);
        const [method] = req.split(" ");
        methods.push(method);
        const cseq = /CSeq: (\d+)/.exec(req)![1];
        if (method === "TEARDOWN") {
          torn = true;
          continue;
        }
        const extra =
          method === "DESCRIBE"
            ? `Content-Base: rtsp://127.0.0.1/fw_sim/\r\nContent-Type: application/sdp\r\nContent-Length: ${Buffer.byteLength(sdp)}\r\n\r\n${sdp}`
            : method === "SETUP"
              ? "Session: abc;timeout=60\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n"
              : "\r\n";
        s.write(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\n${extra}`);
        if (method === "PLAY") {
          const frames = [...keyFrame(nal(5, 3000), 1400, 3000), rtp(nal(1, 50), true, 6000)];
          for (const f of frames) {
            // interleaved, split at odd places
            const framed = Buffer.concat([Buffer.from([0x24, 0, f.length >> 8, f.length & 0xff]), f]);
            s.write(framed.subarray(0, 3));
            s.write(framed.subarray(3));
          }
          s.write(Buffer.from([0x24, 1, 0, 2, 0x80, 0xc9])); // an RTCP packet on channel 1: ignored
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const c = new RtspClient(`rtsp://127.0.0.1:${port}/fw_sim`);
  try {
    const aus: AccessUnit[] = [];
    let codec = "";
    c.on("codec", (x: string) => {
      codec = x;
    });
    c.on("au", (a: AccessUnit) => aus.push(a));
    await c.start(3000);
    for (let i = 0; i < 50 && aus.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(codec, "avc1.4d401e");
    assert.deepEqual(
      aus.map((a) => [a.key, a.ts]),
      [
        [true, 3000],
        [false, 6000],
      ],
    );
    assert.deepEqual(methods, ["OPTIONS", "DESCRIBE", "SETUP", "PLAY"]);
    const closed = new Promise((r) => c.once("close", r));
    c.close();
    assert.equal(await closed, undefined, "closed by us: no reason");
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(torn, "TEARDOWN sent");
  } finally {
    c.close();
    server.close();
  }
});

test("a stream the world ends: close says so", async () => {
  const server = net.createServer((s) => s.on("data", () => s.destroy()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const c = new RtspClient(`rtsp://127.0.0.1:${(server.address() as net.AddressInfo).port}/fw_sim`);
  try {
    const why = new Promise((r) => c.once("close", r));
    await assert.rejects(c.start(500));
    assert.match(String(await why), /ended/);
  } finally {
    c.close();
    server.close();
  }
});

test("the spectator size follows the panel; a camera's name has its instance", () => {
  assert.deepEqual(
    [sizeFor(300), sizeFor(640), sizeFor(800), sizeFor(900), sizeFor(1200), sizeFor(4000)],
    [
      [640, 360],
      [640, 360],
      [960, 540],
      [960, 540],
      [1280, 720],
      [1280, 720],
    ],
  );
  assert.ok(isCamera("r1/front") && !isCamera("overview"));
});

test("H264HttpClient parses header codec and length-prefixed Annex B access units across split chunks", async () => {
  const framePkt = (key: boolean, tsUs: bigint, payload: Buffer): Buffer => {
    const hdr = Buffer.alloc(13);
    hdr.writeUInt8(key ? 1 : 0, 0);
    hdr.writeBigUInt64BE(tsUs, 1);
    hdr.writeUInt32BE(payload.length, 9);
    return Buffer.concat([hdr, payload]);
  };
  const keyAu = annexB(SPS, nal(8, 3), nal(5, 800));
  const deltaAu = annexB(nal(1, 120));
  assert.deepEqual(Buffer.from(extractSpsFromAnnexB(keyAu)!), SPS);
  assert.equal(codecOf(extractSpsFromAnnexB(keyAu)!), "avc1.4d401e");

  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/x-fw-h264",
      "X-Video-Codec": "avc1.4d401e",
    });
    const body = Buffer.concat([framePkt(true, 1000n, keyAu), framePkt(false, 34333n, deltaAu)]);
    // Split at awkward byte boundaries to verify buffering
    res.write(body.subarray(0, 5));
    res.write(body.subarray(5, 25));
    res.write(body.subarray(25));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  const client = new H264HttpClient(`http://127.0.0.1:${port}/stream`);
  try {
    const codecs: string[] = [];
    const aus: AccessUnit[] = [];
    client.on("codec", (c: string) => codecs.push(c));
    client.on("au", (a: AccessUnit) => aus.push(a));
    await client.start(3000);
    for (let i = 0; i < 50 && aus.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(codecs, ["avc1.4d401e"]);
    assert.equal(aus.length, 2);
    assert.equal(aus[0].key, true);
    assert.equal(aus[0].ts, 1000);
    assert.deepEqual(Buffer.from(aus[0].data), keyAu);
    assert.equal(aus[1].key, false);
    assert.equal(aus[1].ts, 34333);
    assert.deepEqual(Buffer.from(aus[1].data), deltaAu);
  } finally {
    client.close();
    server.close();
  }
});
