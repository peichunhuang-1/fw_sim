"""Simulator-agnostic HTTP video/image streamer for GenericWorldServer (MuJoCo, Genesis, Mock).

Supports two HTTP transports over a single loopback connection:
- `h264_http`: low-latency Annex B H.264 encoded on a background thread via PyAV (`libx264`,
  `preset=veryfast`, `tune=zerolatency`, zero B-frames, repeated SPS/PPS on every IDR keyframe).
  Framed with a 13-byte big-endian header (`!BQI`: flags, timestamp_us, length) so the VS Code
  Viewer webview decodes it directly with its hardware-accelerated WebCodecs `VideoDecoder`.
- `mjpeg_http`: `multipart/x-mixed-replace; boundary=frame` serving JPEG (when Pillow is available
  and `image_format="auto"`) or zero-dependency stdlib PNG (`zlib` + `struct`) as fallback.

Encoding runs on a dedicated worker thread with latest-frame handoff so physics stepping never
blocks on compression or socket I/O.
"""

from __future__ import annotations

import collections
import contextlib
import fractions
import http.server
import io
import os
import select
import socket
import socketserver
import struct
import threading
import time
import zlib
from dataclasses import dataclass
from typing import Any

import numpy as np

BOUNDARY = b"frame"
H264_MIME = "application/x-fw-h264"
H264_HDR = struct.Struct("!BQI")  # flags (u8), timestamp_us (u64), payload_length (u32)
H264_FLAG_KEY = 1
H264_HISTORY = 120  # keep ~2s of encoded AUs at 60 fps so loopback clients never miss a P-frame

_H264_OK: bool | None = None
_JPEG_OK: bool | None = None


def h264_available() -> bool:
    """Return True if PyAV with the `libx264` software encoder is importable in this Python environment."""
    global _H264_OK
    if _H264_OK is None:
        try:
            import av  # pyright: ignore[reportMissingImports]

            av.Codec("libx264", "w")
            _H264_OK = True
        except Exception:
            _H264_OK = False
    return _H264_OK


def jpeg_available() -> bool:
    """Return True if Pillow (`PIL.Image`) is available for JPEG encoding."""
    global _JPEG_OK
    if _JPEG_OK is None:
        try:
            from PIL import Image  # noqa: F401  # pyright: ignore[reportMissingImports]

            _JPEG_OK = True
        except Exception:
            _JPEG_OK = False
    return _JPEG_OK


def encode_png(rgb: np.ndarray) -> bytes:
    """Encode an HxWx3 uint8 RGB numpy array into a valid PNG byte string (stdlib only)."""
    arr = np.ascontiguousarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"expected HxWx3 uint8 RGB array, got shape {arr.shape}")
    height, width, _ = arr.shape
    raw = b"".join(b"\x00" + arr[y].tobytes() for y in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit truecolor RGB
    compressed = zlib.compress(raw, level=1)  # level=1 favors low latency for live streaming
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + chunk(b"IEND", b"")


def encode_jpeg(rgb: np.ndarray, quality: int = 80) -> bytes:
    """Encode an HxWx3 uint8 RGB numpy array into JPEG bytes via Pillow."""
    from PIL import Image  # pyright: ignore[reportMissingImports]

    arr = np.ascontiguousarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"expected HxWx3 uint8 RGB array, got shape {arr.shape}")
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def parse_sps_codec(annex_b: bytes) -> str | None:
    """Extract the WebCodecs H.264 codec string (`avc1.XXYYZZ`) from an Annex B byte stream's SPS NALU."""
    n = len(annex_b)
    i = 0
    while i < n - 4:
        if annex_b[i] == 0 and annex_b[i + 1] == 0:
            if annex_b[i + 2] == 1:
                start = i + 3
            elif annex_b[i + 2] == 0 and annex_b[i + 3] == 1:
                start = i + 4
            else:
                i += 1
                continue
            if start + 3 < n and (annex_b[start] & 0x1F) == 7:
                return f"avc1.{annex_b[start + 1]:02x}{annex_b[start + 2]:02x}{annex_b[start + 3]:02x}"
            i = start
        else:
            i += 1
    return None


def _to_even_rgb(rgb: np.ndarray) -> np.ndarray:
    """Ensure contiguous HxWx3 uint8 with even width & height (required by YUV420P H.264)."""
    arr = np.ascontiguousarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"expected HxWx3 uint8 RGB array, got shape {arr.shape}")
    h, w, _ = arr.shape
    pad_h = h & 1
    pad_w = w & 1
    if pad_h or pad_w:
        arr = np.ascontiguousarray(np.pad(arr, ((0, pad_h), (0, pad_w), (0, 0)), mode="edge"))
    return arr


class H264Encoder:
    """Zero-latency `libx264` Annex B encoder via PyAV (`yuv420p`, Main profile, no B-frames)."""

    def __init__(self, *, crf: int = 25, gop: int = 120, preset: str = "veryfast") -> None:
        self._crf = crf
        self._gop = gop
        self._preset = preset
        self._ctx: Any = None
        self.width = 0
        self.height = 0
        self.codec: str | None = None

    def _open(self, width: int, height: int) -> Any:
        import av  # pyright: ignore[reportMissingImports]

        self.close()
        ctx = av.CodecContext.create("libx264", "w")
        ctx.width = width
        ctx.height = height
        ctx.pix_fmt = "yuv420p"
        ctx.time_base = fractions.Fraction(1, 1_000_000)
        ctx.framerate = fractions.Fraction(60, 1)
        ctx.max_b_frames = 0
        ctx.gop_size = self._gop
        ctx.thread_count = min(4, max(1, os.cpu_count() or 2))
        ctx.thread_type = "SLICE"
        ctx.options = {
            "preset": self._preset,
            "tune": "zerolatency",
            "crf": str(self._crf),
            "profile": "main",
            "x264-params": f"repeat-headers=1:keyint={self._gop}:min-keyint=1:scenecut=0",
        }
        ctx.open()
        self._ctx = ctx
        self.width = width
        self.height = height
        return ctx

    def encode(
        self,
        rgb: np.ndarray,
        *,
        ts_us: int,
        force_keyframe: bool = False,
    ) -> tuple[bytes, bool, str | None, int, int]:
        import av  # pyright: ignore[reportMissingImports]
        from av.video.frame import PictureType  # pyright: ignore[reportMissingImports]

        arr = _to_even_rgb(rgb)
        h, w, _ = arr.shape
        ctx = self._ctx
        if ctx is None or w != self.width or h != self.height:
            ctx = self._open(w, h)
            force_keyframe = True
        vf = av.VideoFrame.from_ndarray(arr, format="rgb24")
        vf.pts = ts_us
        if force_keyframe:
            vf.pict_type = PictureType.I
        pkts = ctx.encode(vf)
        raw = b"".join(bytes(p) for p in pkts)
        is_key = any(p.is_keyframe for p in pkts)
        if is_key and raw:
            parsed = parse_sps_codec(raw)
            if parsed:
                self.codec = parsed
        return raw, is_key, self.codec, w, h

    def close(self) -> None:
        if self._ctx is not None:
            with contextlib.suppress(Exception):
                self._ctx.close()
            self._ctx = None


@dataclass(frozen=True)
class _EncodedPacket:
    seq: int
    data: bytes
    is_key: bool
    ts_us: int
    mime: str
    width: int
    height: int


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    stream: FrameStreamServer


class _StreamHandler(http.server.BaseHTTPRequestHandler):
    server: _ThreadingHTTPServer

    def do_GET(self) -> None:
        if self.path not in ("/stream", "/"):
            self.send_error(404)
            return
        with contextlib.suppress(OSError):
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        parent = self.server.stream
        with parent._cond:
            parent.clients += 1
        try:
            if parent.transport == "h264_http":
                self._serve_h264(parent)
            else:
                self._serve_mjpeg(parent)
        finally:
            with parent._cond:
                parent.clients -= 1

    def _left(self) -> bool:
        """Whether the client closed its end. Writing tells too, but a view of a world that stands still writes nothing."""
        readable, _, _ = select.select([self.connection], [], [], 0)
        return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)

    def _serve_h264(self, parent: FrameStreamServer) -> None:
        deadline = time.monotonic() + 5.0
        with parent._cond:
            while not parent._closed and parent._latest is None and time.monotonic() < deadline:
                parent._cond.wait(timeout=0.2)
            if parent._closed or parent._latest is None:
                self.send_error(503, "stream has no frame yet")
                return
            codec = parent._codec or "avc1.4d401f"
            width = parent._width
            height = parent._height
        self.send_response(200)
        self.send_header("Cache-Control", "no-cache, private")
        self.send_header("Pragma", "no-cache")
        self.send_header("Content-Type", H264_MIME)
        self.send_header("X-Video-Codec", codec)
        if width > 0 and height > 0:
            self.send_header("X-Video-Width", str(width))
            self.send_header("X-Video-Height", str(height))
        self.end_headers()

        next_seq = -1
        need_key_after = -1
        try:
            while True:
                pkt: _EncodedPacket | None = None
                with parent._cond:
                    while not parent._closed:
                        hist = parent._history
                        if next_seq < 0:
                            latest = parent._latest
                            if need_key_after < 0 and latest is not None:
                                need_key_after = latest.seq - 1 if latest.is_key else latest.seq
                            kf = next((p for p in reversed(hist) if p.is_key and p.seq > need_key_after), None)
                            if kf is not None:
                                pkt = kf
                                next_seq = kf.seq + 1
                                break
                            # Ask encoder worker to emit an immediate IDR keyframe for this client
                            if not parent._force_keyframe:
                                parent._force_keyframe = True
                                parent._cond.notify_all()
                            parent._cond.wait(timeout=0.25)
                            continue

                        if hist and hist[0].seq <= next_seq <= hist[-1].seq:
                            pkt = hist[next_seq - hist[0].seq]
                            next_seq += 1
                            break
                        if parent._seq < next_seq:
                            if not parent._cond.wait(timeout=0.5) and self._left():
                                return
                            continue
                        # Slow client fell behind the ring buffer: snap to the newest keyframe or request one
                        kf = next((p for p in reversed(hist) if p.is_key), None)
                        if kf is not None:
                            pkt = kf
                            next_seq = kf.seq + 1
                            break
                        need_key_after = parent._seq
                        next_seq = -1
                        parent._force_keyframe = True
                        parent._cond.notify_all()
                    if parent._closed:
                        return
                if pkt is None:
                    continue
                flags = H264_FLAG_KEY if pkt.is_key else 0
                self.wfile.write(H264_HDR.pack(flags, pkt.ts_us, len(pkt.data)) + pkt.data)
                self.wfile.flush()
                with parent._cond:
                    parent.sent += 1
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def _serve_mjpeg(self, parent: FrameStreamServer) -> None:
        self.send_response(200)
        self.send_header("Cache-Control", "no-cache, private")
        self.send_header("Pragma", "no-cache")
        self.send_header("Content-Type", f"multipart/x-mixed-replace; boundary={BOUNDARY.decode()}")
        self.end_headers()
        last_seq = -1
        try:
            while True:
                with parent._cond:
                    while not parent._closed and (parent._latest is None or parent._seq == last_seq):
                        if not parent._cond.wait(timeout=0.5) and self._left():
                            return
                    if parent._closed:
                        return
                    pkt = parent._latest
                    last_seq = parent._seq
                if pkt is None:
                    continue
                part = (
                    b"--"
                    + BOUNDARY
                    + b"\r\nContent-Type: "
                    + pkt.mime.encode("ascii")
                    + b"\r\nContent-Length: "
                    + str(len(pkt.data)).encode()
                    + b"\r\n\r\n"
                    + pkt.data
                    + b"\r\n"
                )
                self.wfile.write(part)
                self.wfile.flush()
                with parent._cond:
                    parent.sent += 1
        except (BrokenPipeError, ConnectionResetError, OSError):
            return

    def log_message(self, format: str, *args: Any) -> None:
        return


class FrameStreamServer:
    """One local HTTP stream serving RGB frames as Annex B H.264 (`h264_http`) or JPEG/PNG (`mjpeg_http`)."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 0,
        *,
        transport: str = "mjpeg_http",
        image_format: str = "png",
    ) -> None:
        self._cond = threading.Condition()
        if transport == "h264_http" and h264_available():
            self.transport = "h264_http"
            self._h264: H264Encoder | None = H264Encoder()
            self._image_mime = H264_MIME
        else:
            self.transport = "mjpeg_http"
            self._h264 = None
            if image_format == "jpeg" or (image_format == "auto" and jpeg_available()):
                self._image_mime = "image/jpeg"
            else:
                self._image_mime = "image/png"

        self._pending_rgb: tuple[np.ndarray, int, int] | None = None
        self._last_rgb: np.ndarray | None = None
        self._push_id = 0
        self._encoded_push_id = 0
        self._force_keyframe = False
        self._history: collections.deque[_EncodedPacket] = collections.deque(maxlen=H264_HISTORY)
        self._latest: _EncodedPacket | None = None
        self._seq = 0
        self._codec: str | None = None
        self._width = 0
        self._height = 0
        self._closed = False
        self.clients = 0  # connected now
        self.sent = 0
        self.dropped = 0
        self._stat_frames = 0
        self._stat_encode_s = 0.0
        self._stat_bytes = 0
        self._stat_dropped0 = 0

        self._srv = _ThreadingHTTPServer((host, port), _StreamHandler)
        self._srv.stream = self
        self.host = host
        self.port = int(self._srv.server_address[1])
        self._enc_thread = threading.Thread(
            target=self._encode_loop,
            name=f"fw_sim enc :{self.port}",
            daemon=True,
        )
        self._enc_thread.start()
        self._thread = threading.Thread(
            target=self._srv.serve_forever,
            name=f"fw_sim http :{self.port}",
            daemon=True,
        )
        self._thread.start()

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}/stream"

    @property
    def codec(self) -> str | None:
        with self._cond:
            return self._codec

    @property
    def width(self) -> int:
        with self._cond:
            return self._width

    @property
    def height(self) -> int:
        with self._cond:
            return self._height

    def push_rgb(self, rgb: np.ndarray, *, sync: bool = False) -> int:
        """Enqueue `rgb` for encoding on the worker thread (replaces any unencoded frame).

        When `sync=True`, blocks until this frame finishes encoding and returns its encoded size in bytes.
        """
        arr = np.array(rgb, dtype=np.uint8, copy=True, order="C")
        if arr.ndim != 3 or arr.shape[2] != 3:
            raise ValueError(f"expected HxWx3 uint8 RGB array, got shape {arr.shape}")
        ts_us = time.monotonic_ns() // 1000
        with self._cond:
            if self._closed:
                return 0
            if self._pending_rgb is not None:
                self.dropped += 1
            self._push_id += 1
            my_id = self._push_id
            self._pending_rgb = (arr, ts_us, my_id)
            self._cond.notify_all()
            if not sync:
                return 0
            while not self._closed and self._encoded_push_id < my_id:
                self._cond.wait(timeout=0.5)
            return len(self._latest.data) if self._latest is not None else 0

    def take_encode_stats(self) -> tuple[int, float, int, int]:
        """Thread-safe snapshot and reset of `(encoded_frames, encode_s, encoded_bytes, dropped_delta)`."""
        with self._cond:
            out = (
                self._stat_frames,
                self._stat_encode_s,
                self._stat_bytes,
                self.dropped - self._stat_dropped0,
            )
            self._stat_frames = 0
            self._stat_encode_s = 0.0
            self._stat_bytes = 0
            self._stat_dropped0 = self.dropped
            return out

    def _encode_loop(self) -> None:
        try:
            while True:
                with self._cond:
                    while (
                        not self._closed
                        and self._pending_rgb is None
                        and not (self._force_keyframe and self._last_rgb is not None)
                    ):
                        self._cond.wait(timeout=0.5)
                    if self._closed:
                        return
                    if self._pending_rgb is not None:
                        arr, ts_us, pid = self._pending_rgb
                        self._pending_rgb = None
                        self._last_rgb = arr
                    else:
                        if self._last_rgb is None:
                            continue
                        arr = self._last_rgb
                        ts_us = time.monotonic_ns() // 1000
                        pid = self._encoded_push_id
                    force_kf = self._force_keyframe
                    self._force_keyframe = False

                t0 = time.perf_counter()
                data = b""
                is_key = True
                codec: str | None = None
                w = h = 0
                mime = self._image_mime
                try:
                    if self._h264 is not None:
                        data, is_key, codec, w, h = self._h264.encode(arr, ts_us=ts_us, force_keyframe=force_kf)
                        mime = H264_MIME
                    else:
                        h, w = arr.shape[:2]
                        data = encode_jpeg(arr) if self._image_mime == "image/jpeg" else encode_png(arr)
                except Exception:
                    with self._cond:
                        self.dropped += 1
                        if pid > self._encoded_push_id:
                            self._encoded_push_id = pid
                        self._cond.notify_all()
                    continue
                dt = time.perf_counter() - t0

                with self._cond:
                    if data:
                        self._seq += 1
                        pkt = _EncodedPacket(self._seq, data, is_key, ts_us, mime, w, h)
                        self._latest = pkt
                        if self.transport == "h264_http":
                            self._history.append(pkt)
                        if codec:
                            self._codec = codec
                        self._width = w
                        self._height = h
                        self._stat_frames += 1
                        self._stat_encode_s += dt
                        self._stat_bytes += len(data)
                    if pid > self._encoded_push_id:
                        self._encoded_push_id = pid
                    self._cond.notify_all()
        finally:
            if self._h264 is not None:
                self._h264.close()

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        with contextlib.suppress(OSError):  # wakes serve_forever, which else looks every 0.5 s whether it is to stop
            self._srv.socket.shutdown(socket.SHUT_RDWR)
        self._srv.shutdown()
        self._srv.server_close()
        self._enc_thread.join(timeout=2.0)
