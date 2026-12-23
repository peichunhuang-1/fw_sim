// The views' streams, whatever frames come and wherever the network cuts them (fast-check draws both): every frame that
// arrives whole is played as it was sent, in its order, and one with a part missing is not played at all.

import assert from "node:assert/strict";
import * as http from "node:http";
import type * as net from "node:net";
import { test } from "node:test";
import * as fc from "fast-check";
import { H264HttpClient, type ImageFrame, MjpegClient } from "../src/http_stream";
import { type AccessUnit, H264Depacketizer } from "../src/rtsp";

const bytes = (maxLength: number) => fc.uint8Array({ minLength: 1, maxLength }).map((b) => Buffer.from(b));
const record = <T>(model: { [K in keyof T]: fc.Arbitrary<T[K]> }) => fc.record(model, { noNullPrototype: true });
const cuts = fc.array(fc.integer({ min: 1, max: 700 }), { minLength: 1, maxLength: 20 });

/** `stream` in pieces as long as `lengths` says, over and over. */
function* pieces(stream: Buffer, lengths: number[]): Generator<Buffer> {
  for (let at = 0, i = 0; at < stream.length; i++) {
    const n = lengths[i % lengths.length];
    yield stream.subarray(at, at + n);
    at += n;
  }
}

/** What a client makes of the pieces, as its socket would give them to it. */
function played<T>(client: H264HttpClient | MjpegClient, event: string, stream: Buffer, lengths: number[]): T[] {
  const got: T[] = [];
  client.on(event, (frame: T) => got.push(frame));
  const data = (client as unknown as { data(d: Buffer): void }).data.bind(client);
  for (const piece of pieces(stream, lengths)) data(piece);
  return got;
}

test("H.264 over HTTP: the access units that were sent, wherever the stream is cut", async () => {
  const unit = record({ key: fc.boolean(), ts: fc.integer({ min: 0, max: 2 ** 50 }), data: bytes(1500) });
  await fc.assert(
    fc.property(fc.array(unit, { maxLength: 8 }), cuts, (units, lengths) => {
      const stream = Buffer.concat(
        units.map(({ key, ts, data }) => {
          const header = Buffer.alloc(13);
          header.writeUInt8(key ? 1 : 0, 0);
          header.writeBigUInt64BE(BigInt(ts), 1);
          header.writeUInt32BE(data.length, 9);
          return Buffer.concat([header, data]);
        }),
      );
      const got = played<AccessUnit>(new H264HttpClient("http://x"), "au", stream, lengths);
      assert.deepEqual(
        got.map((au) => ({ ...au, data: Buffer.from(au.data) })),
        units,
      );
    }),
  );
});

test("pictures over HTTP: the ones that were sent, also when a picture has the parts' separator in it", async () => {
  const separator = fc
    .constantFrom("\r\n\r\n", "--fwframe\r\n", "Content-Length: 5\r\n\r\n")
    .map((s) => Buffer.from(s));
  const picture = fc
    .array(fc.oneof(bytes(600), separator), { minLength: 1, maxLength: 4 })
    .map((p) => Buffer.concat(p));
  const mime = fc.constantFrom("image/png", "image/jpeg");
  await fc.assert(
    fc.property(fc.array(record({ mime, data: picture }), { maxLength: 6 }), cuts, (pictures, lengths) => {
      const stream = Buffer.concat(
        pictures.flatMap((p) => [
          Buffer.from(`--fwframe\r\nContent-Type: ${p.mime}\r\nContent-Length: ${p.data.length}\r\n\r\n`),
          p.data,
          Buffer.from("\r\n"),
        ]),
      );
      const got = played<ImageFrame>(new MjpegClient("http://x"), "frame", stream, lengths);
      assert.deepEqual(
        got.map((f) => ({ ...f, data: Buffer.from(f.data) })),
        pictures,
      );
    }),
  );
});

test("H.264 over RTP: every access unit is whole or not played, whatever packets are lost", async () => {
  const nal = fc
    .tuple(fc.constantFrom(1, 5, 7, 8), bytes(3000))
    .map(([t, b]) => Buffer.concat([Buffer.of(0x60 | t), b]));
  const unit = fc.array(nal, { minLength: 1, maxLength: 4 });
  const start = Buffer.from([0, 0, 0, 1]);
  await fc.assert(
    fc.property(
      fc.array(unit, { minLength: 1, maxLength: 6 }),
      fc.integer({ min: 3, max: 1400 }), // the most a fragment holds
      fc.integer({ min: 0, max: 0xffff }), // the first packet's number: they go round at 65536
      fc.array(fc.integer({ min: 0, max: 19 }), { minLength: 40, maxLength: 40 }), // 0: this packet is lost; over and over
      (units, mtu, first, luck) => {
        const depacketizer = new H264Depacketizer();
        const got: { key: boolean; ts: number; data: Buffer }[] = [];
        const whole: typeof got = [];
        let seq = first;
        let lost = false; // since the last access unit's end that came
        units.forEach((nals, u) => {
          const payloads = nals.flatMap((n) => {
            if (n.length <= mtu) return [n];
            const parts = [...pieces(n.subarray(1), [mtu])];
            return parts.map((part, i) => {
              const ends = (i === 0 ? 0x80 : 0) | (i === parts.length - 1 ? 0x40 : 0);
              return Buffer.concat([Buffer.of((n[0] & 0xe0) | 28, ends | (n[0] & 0x1f)), part]);
            });
          });
          payloads.forEach((payload, i) => {
            const last = i === payloads.length - 1;
            const header = Buffer.alloc(12);
            header.writeUInt8(0x80, 0);
            header.writeUInt8((last ? 0x80 : 0) | 96, 1);
            header.writeUInt16BE(seq++ & 0xffff, 2);
            header.writeUInt32BE(u, 4);
            // the very first packet comes: nothing tells a stream that starts there from one that lost it
            if (luck[(seq - first) % luck.length] === 0 && !(u === 0 && i === 0)) {
              lost = true;
              return;
            }
            const au = depacketizer.push(Buffer.concat([header, payload]));
            if (au) got.push({ ...au, data: Buffer.from(au.data) });
            if (!last) return;
            const key = nals.some((n) => (n[0] & 0x1f) === 5);
            if (!lost) whole.push({ key, ts: u, data: Buffer.concat(nals.flatMap((n) => [start, n])) });
            lost = false;
          });
        });
        assert.deepEqual(got, whole);
      },
    ),
  );
});

test("an answer that is no stream is an error with its status, and an end says so", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === "/gone" ? 404 : 200, { "X-Video-Codec": "avc1.4d401e" });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    await assert.rejects(new H264HttpClient(`${url}/gone`).start(), /HTTP 404/);
    const ended = new H264HttpClient(`${url}/stream`);
    const why = new Promise((r) => ended.once("close", r));
    await ended.start();
    assert.equal(await why, "the world's stream ended");
  } finally {
    server.close();
  }
  await assert.rejects(new MjpegClient(url).start(), /ECONNREFUSED/);
});

test("a world that takes the connection and says nothing is given up on", async () => {
  const server = http.createServer(() => {});
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    await assert.rejects(new MjpegClient(url).start(100), /no response within 0.1 s/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
