"""A view's stream over HTTP (core/frame_streamer.py): what a client gets, on a real connection."""

import os
import sys
import time
import unittest
import urllib.request

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world.core import frame_streamer as fs


def picture(w: int = 24, h: int = 16, x: int = 4) -> np.ndarray:
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[2 : h // 2, x : x + 6] = (10, 120, 230)
    return img


class Encoding(unittest.TestCase):
    def test_png(self):
        png = fs.encode_png(picture())
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(png[12:16], b"IHDR")
        self.assertEqual((int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")), (24, 16))
        self.assertTrue(png.endswith(b"IEND\xaeB`\x82"))

    def test_the_codec_is_read_from_the_stream(self):
        sps = bytes([0x67, 0x4D, 0x40, 0x1F, 0x95, 0x90])
        pps = bytes([0x68, 0xEB, 0xE3, 0xCB])
        for start in (b"\x00\x00\x00\x01", b"\x00\x00\x01"):
            self.assertEqual(fs.parse_sps_codec(start + sps + start + pps), "avc1.4d401f")
        self.assertIsNone(fs.parse_sps_codec(b"\x00\x00\x00\x01\x65\x88\x84"))


class Stream(unittest.TestCase):
    def server(self, **kwargs) -> fs.FrameStreamServer:
        srv = fs.FrameStreamServer("127.0.0.1", 0, **kwargs)
        self.addCleanup(srv.close)
        return srv

    def wait(self, true, what: str) -> None:
        end = time.monotonic() + 5
        while not true():
            self.assertLess(time.monotonic(), end, what)
            time.sleep(0.005)

    def part(self, resp) -> bytes:
        """The next image of a multipart stream."""
        size = 0
        while (line := resp.readline().strip()) or not size:
            if line.lower().startswith(b"content-length:"):
                size = int(line.split(b":")[1])
        return resp.read(size)

    def test_a_client_gets_the_latest_picture_then_each_new_one(self):
        srv = self.server(transport="mjpeg_http")
        first, second = picture(x=2), picture(x=12)
        srv.push_rgb(first, sync=True)
        with urllib.request.urlopen(srv.url, timeout=5) as resp:
            self.assertIn("multipart/x-mixed-replace", resp.headers["Content-Type"])
            self.assertEqual(self.part(resp), fs.encode_png(first))
            self.assertEqual(srv.clients, 1)
            srv.push_rgb(second, sync=True)
            self.assertEqual(self.part(resp), fs.encode_png(second))
        # with no new picture to write to it, either
        self.wait(lambda: srv.clients == 0, "the client that left is still counted")

    def test_closing_ends_the_clients_stream(self):
        srv = self.server(transport="mjpeg_http")
        srv.push_rgb(picture(), sync=True)
        with urllib.request.urlopen(srv.url, timeout=5) as resp:
            self.part(resp)
            t0 = time.monotonic()
            srv.close()
            self.assertLess(time.monotonic() - t0, 0.25, "the world stands still meanwhile")
            self.assertEqual(resp.read().strip(b"\r\n-"), b"")

    def test_a_picture_nobody_encoded_in_time_is_dropped_for_the_newer_one(self):
        srv = self.server(transport="mjpeg_http")
        big = np.random.default_rng(0).integers(0, 255, (1080, 1920, 3), dtype=np.uint8)
        t0 = time.monotonic()
        for _ in range(5):
            srv.push_rgb(big)
        pushed_s = time.monotonic() - t0
        srv.push_rgb(picture(), sync=True)
        frames, encode_s, _, dropped = srv.take_encode_stats()
        self.assertEqual(frames + dropped, 6)
        self.assertGreater(dropped, 0)
        self.assertLess(pushed_s, encode_s, "the world does not wait for the encoder")
        self.assertEqual((srv.width, srv.height), (24, 16))

    @unittest.skipUnless(fs.h264_available(), "PyAV with libx264 is not installed")
    def test_h264_starts_with_a_keyframe_for_a_client_that_comes_late(self):
        srv = self.server(transport="h264_http")
        self.assertEqual(srv.transport, "h264_http")
        for i in range(3):  # an odd size, padded to an even one; the last packet is no keyframe
            self.assertGreater(srv.push_rgb(picture(97, 65, x=10 + 5 * i), sync=True), 0)
        self.assertEqual((srv.width, srv.height), (98, 66))
        self.assertTrue((srv.codec or "").startswith("avc1."))
        with urllib.request.urlopen(srv.url, timeout=5) as resp:
            self.assertEqual(resp.headers["Content-Type"], fs.H264_MIME)
            self.assertEqual(resp.headers["X-Video-Codec"], srv.codec)
            flags, ts_us, length = fs.H264_HDR.unpack(resp.read(fs.H264_HDR.size))
            self.assertEqual(flags & fs.H264_FLAG_KEY, fs.H264_FLAG_KEY)
            self.assertGreater(ts_us, 0)
            self.assertEqual(fs.parse_sps_codec(resp.read(length)), srv.codec)


if __name__ == "__main__":
    unittest.main()
