"""One view's pictures over HTTP, for the backends that render on their own (MuJoCo, Genesis, Mock).

Two transports, each one long answer to GET /stream:
- `h264_http`: H.264 access units, each behind a 13-byte big-endian header (flags u8: 1 = keyframe, timestamp_us u64,
  length u32), which the viewer panel feeds to its WebCodecs decoder.
- `mjpeg_http`: multipart/x-mixed-replace of JPEG or PNG pictures.

`push_rgb` only hands the picture over: a thread of the stream's own encodes the latest one, so the world never waits for
an encoder or a socket.
"""

from __future__ import annotations

import collections
import contextlib
import http.server
import select
import socket
import socketserver
import struct
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import numpy as np

from ..common import reachable
from .encoders import GOP, H264Encoder, checked, encode_jpeg, encode_png, h264_available, jpeg_available

H264_MIME = "application/x-fw-h264"
H264_HDR = struct.Struct("!BQI")  # flags, timestamp_us, length
H264_FLAG_KEY = 1
FIRST_FRAME_S = 5.0  # how long a client waits for the stream's first picture


@dataclass(frozen=True)
class Packet:
    seq: int  # 1, 2, ...
    data: bytes
    is_key: bool  # it can be shown without the ones before it: every picture of an mjpeg stream
    ts_us: int


class _HTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    stream: FrameStreamServer


class _Handler(http.server.BaseHTTPRequestHandler):
    server: _HTTPServer

    def do_GET(self) -> None:
        if self.path not in ("/stream", "/"):
            self.send_error(404)
            return
        stream = self.server.stream
        with (
            contextlib.suppress(OSError),
            stream.client(self.connection),
        ):  # OSError: the client left while it was written to
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.connection.settimeout(5.0)
            if not stream.wait_first(FIRST_FRAME_S):
                self.send_error(503, "stream has no frame yet")
                return
            self.send_response(200)
            self.send_header("Cache-Control", "no-cache, private")
            self.send_header("Pragma", "no-cache")
            for name, value in stream.headers().items():
                self.send_header(name, value)
            self.end_headers()
            packet = stream.next_packet(None, self._left)
            while packet is not None:
                self.wfile.write(stream.framed(packet))
                stream.count_sent()
                packet = stream.next_packet(packet.seq, self._left)

    def _left(self) -> bool:
        """Whether the client closed its end. Writing tells too, but a view of a world that stands still writes nothing."""
        readable, _, _ = select.select([self.connection], [], [], 0)
        return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)

    def log_message(self, format: str, *args: Any) -> None:
        return


class FrameStreamServer:
    """`transport` "h264_http" falls back to "mjpeg_http" without PyAV, `image_format` "auto" to PNG without Pillow."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 0,
        *,
        transport: str = "mjpeg_http",
        image_format: str = "png",
    ) -> None:
        self._h264 = H264Encoder() if transport == "h264_http" and h264_available() else None
        self.transport = "h264_http" if self._h264 else "mjpeg_http"
        self._jpeg = image_format in ("auto", "jpeg") and jpeg_available()
        self._width = self._height = 0  # of the encoded pictures
        self._codec: str | None = None
        self._clients = 0  # connected now
        self._client_socks: set[socket.socket] = set()
        self._sent = 0
        self._dropped = 0  # pictures a newer one replaced before they were encoded
        self._cond = threading.Condition()  # guards what follows, and tells of a change to it
        self._waiting: tuple[np.ndarray, int, int] | None = None  # the picture to encode, its timestamp, its number
        self._pushed = self._encoded = 0  # numbers of the last picture pushed, and of the last one done with
        self._picture: np.ndarray | None = None  # the last one encoded
        self._want_key = False
        # what a client may still need: from an H.264 stream a run of packets, else only the newest picture
        self._packets: collections.deque[Packet] = collections.deque(maxlen=GOP if self._h264 else 1)
        self._seq = 0
        self._closed = False
        self._stats = [0, 0.0, 0]  # pictures, seconds, bytes since the last take_encode_stats
        self._stats_dropped = 0

        self._srv = _HTTPServer((host, port), _Handler)
        self._srv.stream = self
        self.port = int(self._srv.server_address[1])
        self.url = f"http://{reachable(host)}:{self.port}/stream"
        self._encoder = threading.Thread(target=self._encode_loop, name=f"fw_sim enc :{self.port}", daemon=True)
        self._encoder.start()
        threading.Thread(target=self._srv.serve_forever, name=f"fw_sim http :{self.port}", daemon=True).start()

    @property
    def width(self) -> int:
        with self._cond:
            return self._width

    @property
    def height(self) -> int:
        with self._cond:
            return self._height

    @property
    def clients(self) -> int:
        with self._cond:
            return self._clients

    @property
    def sent(self) -> int:
        with self._cond:
            return self._sent

    @property
    def dropped(self) -> int:
        with self._cond:
            return self._dropped

    @property
    def codec(self) -> str | None:
        with self._cond:
            return self._codec

    # -- the world's side --------------------------------------------------------------------------
    def push_rgb(self, rgb: np.ndarray, *, sync: bool = False, at: float | None = None) -> int:
        """Show `rgb` (copied), the scene at time `at` (monotonic; None: now). `sync`: come back once it is encoded, with
        its size in bytes."""
        picture = checked(np.array(rgb, copy=True))
        ts_us = time.monotonic_ns() // 1000 if at is None else int(at * 1e6)
        with self._cond:
            if self._waiting is not None:
                self._dropped += 1
            self._pushed += 1
            number = self._pushed
            self._waiting = (picture, ts_us, number)
            self._cond.notify_all()
            if not sync:
                return 0
            self._cond.wait_for(lambda: self._closed or self._encoded >= number)
            return len(self._packets[-1].data) if self._packets else 0

    def take_encode_stats(self) -> tuple[int, float, int, int]:
        """Since the last call: pictures encoded, the seconds and the bytes they took, pictures dropped."""
        with self._cond:
            (pictures, seconds, size), dropped = self._stats, self._dropped - self._stats_dropped
            self._stats, self._stats_dropped = [0, 0.0, 0], self._dropped
            return pictures, seconds, size, dropped

    def close(self) -> None:
        with self._cond:
            self._closed = True
            socks = list(self._client_socks)
            self._cond.notify_all()
        for sock in socks:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
        with contextlib.suppress(OSError):  # wakes serve_forever, which else looks every 0.5 s whether it is to stop
            self._srv.socket.shutdown(socket.SHUT_RDWR)
        self._srv.shutdown()
        self._srv.server_close()
        self._encoder.join(timeout=2.0)

    # -- a client's side ---------------------------------------------------------------------------
    @contextlib.contextmanager
    def client(self, sock: socket.socket | None = None) -> Any:
        with self._cond:
            self._clients += 1
            if sock is not None:
                self._client_socks.add(sock)
        try:
            yield
        finally:
            with self._cond:
                self._clients -= 1
                if sock is not None:
                    self._client_socks.discard(sock)

    def count_sent(self) -> None:
        with self._cond:
            self._sent += 1

    def wait_first(self, timeout: float) -> bool:
        with self._cond:
            self._cond.wait_for(lambda: self._closed or self._packets, timeout)
            return bool(self._packets) and not self._closed

    def headers(self) -> dict[str, str]:
        if self._h264 is None:
            return {"Content-Type": "multipart/x-mixed-replace; boundary=frame"}
        with self._cond:
            codec, width, height = self._codec or "avc1.4d401f", self._width, self._height
        return {
            "Content-Type": H264_MIME,
            "X-Video-Codec": codec,
            "X-Video-Width": str(width),
            "X-Video-Height": str(height),
        }

    def framed(self, p: Packet) -> bytes:
        if self._h264:
            return H264_HDR.pack(H264_FLAG_KEY if p.is_key else 0, p.ts_us, len(p.data)) + p.data
        mime = b"image/jpeg" if self._jpeg else b"image/png"
        return b"--frame\r\nContent-Type: %s\r\nContent-Length: %d\r\n\r\n%s\r\n" % (mime, len(p.data), p.data)

    def next_packet(self, after: int | None, left: Callable[[], bool]) -> Packet | None:
        """What a client that has packet `after` is sent next, once there is one; None: it left, or the stream closed.

        A client that has just come (None), or that was too slow and whose next packet is gone, starts from the newest
        packet when that is a keyframe, else from a new keyframe of the same picture.
        """
        with self._cond:
            newest, asked = self._seq, False
            while not self._closed:
                if after is not None and self._packets and after + 1 < self._packets[0].seq:
                    after, newest = None, self._seq
                if after is None:
                    for p in reversed(self._packets):
                        if p.is_key and p.seq >= newest:
                            return p
                    if not asked:
                        self._want_key = asked = True
                        self._cond.notify_all()
                elif after < self._seq:
                    return self._packets[after + 1 - self._packets[0].seq]
                if not self._cond.wait(timeout=0.5):
                    if left():
                        return None
                    asked = False
            return None

    # -- the encoder's thread ----------------------------------------------------------------------
    def _encode_loop(self) -> None:
        def due() -> bool:
            return self._closed or self._waiting is not None or (self._want_key and self._picture is not None)

        while True:
            with self._cond:
                self._cond.wait_for(due)
                if self._closed:
                    break
                if self._waiting is not None:
                    self._picture, ts_us, number = self._waiting
                    self._waiting = None
                else:  # a client needs a keyframe, and there is no new picture
                    ts_us, number = time.monotonic_ns() // 1000, self._encoded
                picture, want_key = self._picture, self._want_key
            t0 = time.perf_counter()
            width, height, codec = 0, 0, None
            try:
                data, is_key, width, height, codec = self._encode(picture, ts_us, want_key)
            except Exception as e:
                print(f"[fw_sim] encoding a view's picture failed: {type(e).__name__}: {e}", flush=True)
                data, is_key = b"", False
            took = time.perf_counter() - t0
            with self._cond:
                if width and height:
                    self._width, self._height = width, height
                if codec is not None:
                    self._codec = codec
                if data:
                    self._seq += 1
                    self._packets.append(Packet(self._seq, data, is_key, ts_us))
                    self._stats = [self._stats[0] + 1, self._stats[1] + took, self._stats[2] + len(data)]
                if is_key or not data:  # only now: a client that came meanwhile has its keyframe too
                    self._want_key = False
                self._encoded = number
                self._cond.notify_all()
        if self._h264 is not None:
            self._h264.close()

    def _encode(self, picture: Any, ts_us: int, want_key: bool) -> tuple[bytes, bool, int, int, str | None]:
        if self._h264 is not None:
            data, is_key = self._h264.encode(picture, ts_us, want_key)
            w, h = self._h264.size
            return data, is_key, w, h, self._h264.codec
        h, w = picture.shape[:2]
        return (encode_jpeg if self._jpeg else encode_png)(picture), True, w, h, None
