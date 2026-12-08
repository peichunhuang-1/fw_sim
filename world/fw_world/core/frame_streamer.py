"""Simulator-agnostic HTTP multipart image streamer (zero external dependencies).

Encodes HxWx3 uint8 RGB numpy arrays to standard PNG using Python's stdlib (`zlib` + `struct`) and
serves them as `multipart/x-mixed-replace; boundary=frame` over local HTTP. This lets Mock, Genesis,
and MuJoCo stream live views to the VS Code Viewer panel without Omniverse RTSP or external codecs.
"""

from __future__ import annotations

import contextlib
import http.server
import socketserver
import struct
import threading
import zlib
from typing import Any

import numpy as np

BOUNDARY = b"frame"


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


class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class FrameStreamServer:
    """One local HTTP multipart/x-mixed-replace stream serving the latest pushed RGB frame."""

    def __init__(self, host: str = "127.0.0.1", port: int = 0) -> None:
        self._cond = threading.Condition()
        self._latest: bytes | None = None
        self._seq = 0
        self._closed = False
        self.sent = 0
        self.dropped = 0
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path not in ("/stream", "/"):
                    self.send_error(404)
                    return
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
                                parent._cond.wait(timeout=0.5)
                            if parent._closed:
                                return
                            frame = parent._latest
                            last_seq = parent._seq
                        if frame is None:
                            continue
                        part = (
                            b"--"
                            + BOUNDARY
                            + b"\r\nContent-Type: image/png\r\nContent-Length: "
                            + str(len(frame)).encode()
                            + b"\r\n\r\n"
                            + frame
                            + b"\r\n"
                        )
                        self.wfile.write(part)
                        self.wfile.flush()
                        parent.sent += 1
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return

            def log_message(self, format: str, *args: Any) -> None:
                return

        self._srv = _ThreadingHTTPServer((host, port), Handler)
        self.host = host
        self.port = int(self._srv.server_address[1])
        self._thread = threading.Thread(target=self._srv.serve_forever, daemon=True)
        self._thread.start()

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}/stream"

    def push_rgb(self, rgb: np.ndarray) -> int:
        """Encodes and serves `rgb`; returns the PNG's size in bytes."""
        png = encode_png(rgb)
        with self._cond:
            self._latest = png
            self._seq += 1
            self._cond.notify_all()
        return len(png)

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        with contextlib.suppress(OSError):
            self._srv.shutdown()
            self._srv.server_close()
