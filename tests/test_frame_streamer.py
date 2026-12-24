"""A view's stream over HTTP (core/frame_streamer.py): what a client gets, on a real connection."""

import contextlib
import io
import os
import sys
import threading
import time
import unittest
import unittest.mock
import urllib.error
import urllib.request

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world.core import encoders
from fw_world.core import frame_streamer as fs


def picture(w: int = 24, h: int = 16, x: int = 4) -> np.ndarray:
    img = np.zeros((h, w, 3), dtype=np.uint8)
    img[2 : h // 2, x : x + 6] = (10, 120, 230)
    return img


class Encoding(unittest.TestCase):
    def test_png(self):
        png = encoders.encode_png(picture())
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertEqual(png[12:16], b"IHDR")
        self.assertEqual((int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")), (24, 16))
        self.assertTrue(png.endswith(b"IEND\xaeB`\x82"))

    def test_the_codec_is_read_from_the_stream(self):
        sps = bytes([0x67, 0x4D, 0x40, 0x1F, 0x95, 0x90])
        pps = bytes([0x68, 0xEB, 0xE3, 0xCB])
        for start in (b"\x00\x00\x00\x01", b"\x00\x00\x01"):
            self.assertEqual(encoders.parse_sps_codec(start + sps + start + pps), "avc1.4d401f")
        self.assertIsNone(encoders.parse_sps_codec(b"\x00\x00\x00\x01\x65\x88\x84"))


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
            self.assertEqual(self.part(resp), encoders.encode_png(first))
            self.assertEqual(srv.clients, 1)
            srv.push_rgb(second, sync=True)
            self.assertEqual(self.part(resp), encoders.encode_png(second))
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
        encoding, go_on = threading.Event(), threading.Event()

        def held_up(rgb: np.ndarray) -> bytes:
            encoding.set()
            go_on.wait(5)
            return encoders.encode_png(rgb)

        with unittest.mock.patch.object(fs, "encode_png", side_effect=held_up):
            srv.push_rgb(picture())
            self.assertTrue(encoding.wait(5))
            for x in range(5):  # the world does not wait for the encoder
                srv.push_rgb(picture(x=x))
            go_on.set()
            srv.push_rgb(picture(32, 8), sync=True)
        frames, _, _, dropped = srv.take_encode_stats()
        self.assertEqual(frames + dropped, 7)
        self.assertGreaterEqual(dropped, 4)
        self.assertEqual((srv.width, srv.height), (32, 8))

    @unittest.skipUnless(encoders.h264_available(), "PyAV with libx264 is not installed")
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
            self.assertEqual(encoders.parse_sps_codec(resp.read(length)), srv.codec)

    @unittest.skipUnless(encoders.h264_available(), "PyAV with libx264 is not installed")
    def test_a_client_too_slow_goes_on_from_a_keyframe_of_the_newest_picture(self):
        srv = self.server(transport="h264_http")
        here = lambda: False  # noqa: E731
        srv.push_rgb(picture(), sync=True)
        first = srv.next_packet(None, here)
        assert first is not None
        self.assertTrue(first.is_key)
        for i in range(encoders.GOP + 5):
            srv.push_rgb(picture(x=i % 12), sync=True)
        after = srv.next_packet(first.seq, here)
        assert after is not None
        self.assertTrue(after.is_key)
        self.assertEqual(after.seq, first.seq + encoders.GOP + 6, "one made for it, not an old one of the history")
        srv.push_rgb(picture(), sync=True)
        following = srv.next_packet(after.seq, here)
        assert following is not None
        self.assertEqual((following.seq, following.is_key), (after.seq + 1, False), "then one after the other")

    @unittest.skipUnless(encoders.h264_available(), "PyAV with libx264 is not installed")
    def test_clients_that_come_together_get_one_keyframe(self):
        srv = self.server(transport="h264_http")
        for _ in range(3):
            srv.push_rgb(picture(), sync=True)
        got: list = []
        clients = [threading.Thread(target=lambda: got.append(srv.next_packet(None, lambda: False))) for _ in range(4)]
        for c in clients:
            c.start()
        for c in clients:
            c.join(5)
        self.assertEqual({(p.seq, p.is_key) for p in got}, {(4, True)})

    def test_a_picture_that_cannot_be_encoded_holds_nothing_up(self):
        srv = self.server(transport="mjpeg_http")
        broken = unittest.mock.patch.object(fs, "encode_png", side_effect=RuntimeError("no memory"))
        with contextlib.redirect_stdout(io.StringIO()) as out, broken:
            self.assertEqual(srv.push_rgb(picture(), sync=True), 0)
        self.assertIn("no memory", out.getvalue())
        self.assertGreater(srv.push_rgb(picture(), sync=True), 0)

    def test_a_client_of_a_stream_without_a_picture_is_told_so(self):
        srv = self.server(transport="mjpeg_http")
        with unittest.mock.patch.object(fs, "FIRST_FRAME_S", 0.05), self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(srv.url, timeout=5)
        self.assertEqual(e.exception.code, 503)
        e.exception.close()


if __name__ == "__main__":
    unittest.main()
