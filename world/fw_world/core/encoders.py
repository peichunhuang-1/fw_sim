"""Pictures to bytes, on the CPU: PNG (always there), JPEG (Pillow) and H.264 (PyAV with libx264)."""

from __future__ import annotations

import contextlib
import fractions
import functools
import io
import os
import struct
import zlib
from typing import Any

import numpy as np

GOP = 120  # frames from one keyframe to the next that nobody asked for


@functools.cache
def h264_available() -> bool:
    try:
        import av  # pyright: ignore[reportMissingImports]

        av.Codec("libx264", "w")
        return True
    except Exception:
        return False


@functools.cache
def jpeg_available() -> bool:
    try:
        from PIL import Image  # noqa: F401  # pyright: ignore[reportMissingImports]

        return True
    except Exception:
        return False


def checked(rgb: np.ndarray) -> np.ndarray:
    """`rgb` as contiguous HxWx3 uint8."""
    arr = np.ascontiguousarray(rgb, dtype=np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"expected HxWx3 uint8 RGB array, got shape {arr.shape}")
    return arr


def encode_png(rgb: np.ndarray) -> bytes:
    arr = checked(rgb)
    height, width, _ = arr.shape
    rows = np.zeros((height, 1 + 3 * width), dtype=np.uint8)  # each row begins with its filter: 0, none
    rows[:, 1:] = arr.reshape(height, -1)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data))

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8 bits a channel, RGB
    pixels = zlib.compress(rows, level=1)  # a live picture: soon matters more than small
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", pixels) + chunk(b"IEND", b"")


def encode_jpeg(rgb: np.ndarray, quality: int = 80) -> bytes:
    from PIL import Image  # pyright: ignore[reportMissingImports]

    buf = io.BytesIO()
    Image.fromarray(checked(rgb)).save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def parse_sps_codec(annex_b: bytes) -> str | None:
    """The WebCodecs name of a stream's codec (`avc1.XXYYZZ`: profile, constraints, level), from its SPS."""
    at = annex_b.find(b"\x00\x00\x01")
    while at >= 0:
        nal = annex_b[at + 3 : at + 7]
        if len(nal) == 4 and nal[0] & 0x1F == 7:
            return f"avc1.{nal[1:].hex()}"
        at = annex_b.find(b"\x00\x00\x01", at + 3)
    return None


class H264Encoder:
    """libx264 for live pictures: Annex B, no B-frames, the parameter sets repeated at every keyframe."""

    def __init__(self) -> None:
        self._ctx: Any = None
        self.size = (0, 0)  # (width, height), even
        self.codec: str | None = None

    def _open(self, width: int, height: int) -> Any:
        import av  # pyright: ignore[reportMissingImports]

        self.close()
        ctx = av.CodecContext.create("libx264", "w")
        ctx.width, ctx.height, ctx.pix_fmt = width, height, "yuv420p"
        ctx.time_base = fractions.Fraction(1, 1_000_000)
        ctx.framerate = fractions.Fraction(60, 1)
        ctx.max_b_frames = 0
        ctx.gop_size = GOP
        ctx.thread_count = min(4, os.cpu_count() or 2)
        ctx.thread_type = "SLICE"
        ctx.options = {
            "preset": "veryfast",
            "tune": "zerolatency",
            "crf": "25",
            "profile": "main",
            "x264-params": f"repeat-headers=1:keyint={GOP}:min-keyint=1:scenecut=0",
        }
        ctx.open()
        self._ctx, self.size = ctx, (width, height)
        return ctx

    def encode(self, rgb: np.ndarray, ts_us: int, keyframe: bool = False) -> tuple[bytes, bool]:
        """The access unit of `rgb`, and whether it is a keyframe. An odd size is padded to an even one (yuv420p)."""
        import av  # pyright: ignore[reportMissingImports]
        from av.video.frame import PictureType  # pyright: ignore[reportMissingImports]

        arr = checked(rgb)
        h, w, _ = arr.shape
        if h % 2 or w % 2:
            arr = np.ascontiguousarray(np.pad(arr, ((0, h % 2), (0, w % 2), (0, 0)), mode="edge"))
            h, w, _ = arr.shape
        ctx = self._ctx
        if ctx is None or (w, h) != self.size:
            ctx = self._open(w, h)
        frame = av.VideoFrame.from_ndarray(arr, format="rgb24")
        frame.pts = ts_us
        if keyframe:
            frame.pict_type = PictureType.I
        packets = ctx.encode(frame)
        data, is_key = b"".join(bytes(p) for p in packets), any(p.is_keyframe for p in packets)
        if is_key:
            self.codec = parse_sps_codec(data) or self.codec
        return data, is_key

    def close(self) -> None:
        if self._ctx is not None:
            with contextlib.suppress(Exception):
                self._ctx.close()
            self._ctx = None
