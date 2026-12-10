"""Unit tests for fw_world.core (interfaces, sensor_math, frame_streamer) and MockBackend."""

import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import protocol
from fw_world.backends.isaac import ISAAC_CAPABILITIES
from fw_world.backends.mock import MockBackend
from fw_world.core import frame_streamer, sensor_math

ROVER_YAML = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "examples", "rover", "robot.yaml"))


class CoreHelpersTest(unittest.TestCase):
    def test_capabilities_serialization(self):
        isaac_caps = ISAAC_CAPABILITIES.to_dict()
        self.assertEqual(isaac_caps["hot_edit_topology"], "in_place")
        self.assertIn("rtsp_h264", isaac_caps["views_stream"])
        mock_caps = MockBackend().capabilities().to_dict()
        self.assertIn("mjpeg_http", mock_caps["views_stream"])

    def test_sensor_math_gps_and_depth(self):
        lat, lon, alt = sensor_math.gps_sample([0.0, 0.0, 2.0], [47.0, 8.0, 500.0])
        self.assertAlmostEqual(lat, 47.0, places=6)
        self.assertAlmostEqual(lon, 8.0, places=6)
        self.assertAlmostEqual(alt, 502.0, places=6)

        rng = np.random.default_rng(42)
        lat2, lon2, alt2 = sensor_math.gps_sample(
            [0.0, 0.0, 0.0], [47.0, 8.0, 500.0], sigma_h=1.0, sigma_v=2.0, rng=rng
        )
        self.assertNotEqual((lat2, lon2, alt2), (47.0, 8.0, 500.0))

        depth = np.array([[0.2, 5.0], [10.0, float("nan")]], dtype=np.float32)
        rgb = sensor_math.colorize_depth(depth, near_m=0.2, far_m=10.0)
        self.assertEqual(rgb.shape, (2, 2, 3))
        self.assertEqual(rgb.dtype, np.uint8)
        self.assertTrue(np.all(rgb[1, 1] == 0))  # invalid depth renders black

    def test_encode_png_valid_header(self):
        img = np.zeros((16, 24, 3), dtype=np.uint8)
        img[2:6, 4:10] = (10, 120, 230)
        png = frame_streamer.encode_png(img)
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertIn(b"IHDR", png)
        self.assertIn(b"IDAT", png)
        self.assertTrue(png.endswith(b"IEND\xaeB`\x82"))

    def test_parse_sps_codec_handles_3_and_4_byte_start_codes(self):
        sps = bytes([0x67, 0x4D, 0x40, 0x1F, 0x95, 0x90])
        pps = bytes([0x68, 0xEB, 0xE3, 0xCB])
        stream4 = b"\x00\x00\x00\x01" + sps + b"\x00\x00\x00\x01" + pps
        stream3 = b"\x00\x00\x01" + sps + b"\x00\x00\x01" + pps
        self.assertEqual(frame_streamer.parse_sps_codec(stream4), "avc1.4d401f")
        self.assertEqual(frame_streamer.parse_sps_codec(stream3), "avc1.4d401f")
        self.assertIsNone(frame_streamer.parse_sps_codec(b"\x00\x00\x00\x01\x65\x88\x84"))

    @unittest.skipUnless(frame_streamer.h264_available(), "PyAV libx264 not installed")
    def test_h264_http_stream_emits_keyframe_for_late_client(self):
        import urllib.request

        srv = frame_streamer.FrameStreamServer("127.0.0.1", 0, transport="h264_http")
        try:
            self.assertEqual(srv.transport, "h264_http")
            # Push 3 frames (odd size padded to even) so latest packet is a P-frame before client connects
            img = np.zeros((65, 97, 3), dtype=np.uint8)
            for i in range(3):
                img[10:30, 10 + i * 5 : 30 + i * 5] = (200, 100, 40)
                nbytes = srv.push_rgb(img, sync=True)
                self.assertGreater(nbytes, 0)
            self.assertEqual((srv.width, srv.height), (98, 66))
            self.assertIsNotNone(srv.codec)
            self.assertTrue((srv.codec or "").startswith("avc1."))

            with urllib.request.urlopen(srv.url, timeout=3.0) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("Content-Type"), frame_streamer.H264_MIME)
                self.assertEqual(resp.headers.get("X-Video-Codec"), srv.codec)
                hdr = resp.read(frame_streamer.H264_HDR.size)
                flags, ts_us, length = frame_streamer.H264_HDR.unpack(hdr)
                payload = resp.read(length)
                self.assertEqual(flags & frame_streamer.H264_FLAG_KEY, frame_streamer.H264_FLAG_KEY)
                self.assertGreater(ts_us, 0)
                self.assertEqual(frame_streamer.parse_sps_codec(payload), srv.codec)
        finally:
            srv.close()

    def test_view_manager_pacer_and_skip_export_state(self):
        from fw_world.core.server import GenericWorldServer

        class _NoExportBackend(MockBackend):
            needs_render_state = False

            def __init__(self) -> None:
                super().__init__()
                self.export_calls = 0

            def export_state(self, t_ns: int):
                self.export_calls += 1
                return super().export_state(t_ns)

        b = _NoExportBackend()
        ir = protocol.world_spec(
            {
                "fw_world": 1,
                "name": "pace_test",
                "physics_dt": 0.01,
                "objects": {},
                "robots": {},
                "views": {"overview": {"position": [-4, -4, 3], "look_at": [0, 0, 0.5]}},
            }
        )
        srv = GenericWorldServer(b, ir, port=0, view_port=0, use_ros=False, paused=False)
        try:
            srv._open_view("overview", 64, 48)
            self.assertEqual(b.export_calls, 0, "backends with needs_render_state=False must skip export_state")
            fps0 = srv.views.pacer.fps
            for _ in range(10):
                srv.views.pace(1.0, 1.0)
            self.assertGreater(srv.views.pacer.fps, fps0)
            self.assertAlmostEqual(srv.views.pacer.fps, 30.0)
            srv.views.pace(0.5, 1.0)
            self.assertLess(srv.views.pacer.fps, 30.0)
        finally:
            srv.close()


class MockBackendTest(unittest.TestCase):
    def _world_ir(self):
        return protocol.world_spec(
            {
                "fw_world": 1,
                "name": "mock_yard",
                "physics_dt": 0.01,
                "objects": {"wall": {"box": [0.2, 2.0, 1.0], "position": [2.0, 0.0, 0.5]}},
                "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0.0, 0.0, 0.0], "yaw": 0.0}},
                "views": {"overview": {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5]}},
            }
        )

    def test_lifecycle_kinematics_objects_and_render(self):
        b = MockBackend()
        ir = self._world_ir()
        b.startup(ir)

        self.assertEqual(b.namespaces(), {"r1"})
        self.assertIn("wall", b.objects_spec())
        summaries = b.instances_summary()
        self.assertEqual(len(summaries), 1)
        self.assertEqual(summaries[0]["ns"], "r1")
        self.assertEqual(summaries[0]["robot"], "rover")

        # Drive robot forward at 1 m/s for 50 steps of 0.01 s -> +0.5 m on x
        b.set_command("r1", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        for _ in range(50):
            b.step(0.01)
        state = b.export_state(500_000_000)
        self.assertAlmostEqual(state.robots["r1"].root_pose.position[0], 0.5, places=5)

        # Render via SceneState -> RenderEngine boundary
        b.apply_state(state)
        frame = b.render_view(ir["views"]["overview"], 160, 120, 500_000_000)
        self.assertEqual(frame.rgb.shape, (120, 160, 3))
        self.assertEqual(frame.t_ns, 500_000_000)

        # Object upsert, pose update, and removal
        b.upsert_object("crate", {"box": [0.5, 0.5, 0.5], "position": [1.0, 1.0, 0.25]})
        self.assertIn("crate", b.objects_spec())
        b.update_object_pose("crate", [1.5, -0.5, 0.25], yaw=45.0)
        self.assertEqual(b.objects_spec()["crate"]["position"], [1.5, -0.5, 0.25])
        b.remove_object("crate")
        self.assertNotIn("crate", b.objects_spec())

        # Reset returns robot to origin
        b.reset()
        p, _ = b.link_pose("r1")
        self.assertAlmostEqual(float(p[0]), 0.0, places=6)

        # Reload world replaces scene cleanly
        ir2 = protocol.world_spec({"fw_world": 1, "name": "empty", "objects": {}, "robots": {}, "views": {}})
        b.reload_world(ir2)
        self.assertEqual(b.namespaces(), set())
        self.assertEqual(b.objects_spec(), {})
        b.shutdown()

    def test_generic_server_resolves_robot_camera_views(self):
        from fw_world.core.server import GenericWorldServer

        b = MockBackend()
        ir = self._world_ir()
        recorded: list[tuple[dict, int, int]] = []
        orig_render = b.render_view

        def spy_render(spec, width, height, t_ns):
            recorded.append((dict(spec), width, height))
            return orig_render(spec, width, height, t_ns)

        b.render_view = spy_render  # type: ignore[method-assign]
        srv = GenericWorldServer(b, ir, port=0, view_port=0, use_ros=False)
        try:
            reply = srv._open_view("r1/front", None, None)
            self.assertEqual(reply["kind"], "camera")
            self.assertEqual(reply["width"], 64)
            self.assertEqual(reply["height"], 48)
            self.assertEqual(len(recorded), 1)
            spec, w, h = recorded[0]
            self.assertEqual((w, h), (64, 48))
            self.assertEqual(spec["follow"], "r1")
            self.assertEqual(spec["link"], "cam_link")
            self.assertEqual(spec["mode"], "full")
            with self.assertRaises(ValueError):
                srv._open_view("r1/nonexistent", None, None)
        finally:
            srv.close()

    def test_generic_server_free_view_moves_and_paused_renders(self):
        """A free view moves with move_view (not written to the spec); paused, views render only when something
        changed, and every DRAG_EVERY_S while the mouse moves one."""
        from fw_world.core import server as core

        b = MockBackend()
        d = self._world_ir()
        d["views"]["orbit"] = protocol.view_spec("orbit", {"position": [5, 0, 2], "free": True})
        rendered: list[dict] = []
        orig_render = b.render_view

        def spy_render(spec, width, height, t_ns):
            rendered.append(dict(spec))
            return orig_render(spec, width, height, t_ns)

        b.render_view = spy_render  # type: ignore[method-assign]
        srv = core.GenericWorldServer(b, d, port=0, view_port=0, use_ros=False, paused=True)
        try:
            reply = srv._open_view("orbit", 64, 48)
            self.assertEqual(reply["camera"]["free"], True)
            self.assertEqual(reply["camera"]["position"], [5.0, 0.0, 2.0])
            ov = srv.open_views["orbit"]
            n = len(rendered)

            # paused and nothing changed: no renders at all
            for _ in range(5):
                srv._tick_views(ov.last_push + 10.0)
            self.assertEqual(len(rendered), n)

            # moved: renders at the drag period, where the mouse put it; the spec stays world.yaml's
            moved = srv.handle({"cmd": "move_view", "name": "orbit", "position": [0, 5, 2], "look_at": [0, 0, 1]})
            self.assertEqual(moved["position"], [0.0, 5.0, 2.0])
            self.assertEqual(srv.views_spec["orbit"]["position"], [5.0, 0.0, 2.0])
            now = ov.moved
            srv._tick_views(now + core.DRAG_EVERY_S)
            self.assertEqual(len(rendered), n + 1)
            self.assertEqual(rendered[-1]["position"], [0.0, 5.0, 2.0])
            self.assertEqual(rendered[-1]["look_at"], [0.0, 0.0, 1.0])
            srv._tick_views(now + core.DRAG_EVERY_S + 1.0)
            self.assertEqual(len(rendered), n + 1)  # clean again

            # a scene change marks it dirty; a status request does not
            srv.handle({"cmd": "status"})
            self.assertFalse(ov.dirty)
            srv.handle({"cmd": "update_object_pose", "name": "wall", "position": [3, 0, 0.5]})
            self.assertTrue(ov.dirty)

            # kept across a reopen, dropped when world.yaml changes the view, and a fixed view refuses moves
            self.assertEqual(srv._open_view("orbit", 64, 48)["camera"]["position"], [0.0, 5.0, 2.0])
            r = srv.handle({"cmd": "set_views", "views": {"orbit": {"position": [5, 0, 3], "free": True}}})
            self.assertEqual(r["cameras"]["orbit"]["position"], [5.0, 0.0, 3.0])
            srv.handle({"cmd": "move_view", "name": "orbit", "position": [1, 1, 1], "look_at": [0, 0, 0]})
            srv.handle({"cmd": "move_view", "name": "orbit", "reset": True})
            self.assertEqual(srv._view_spec("orbit")["position"], [5.0, 0.0, 3.0])
            srv.handle({"cmd": "set_views", "views": {"overview": {"position": [-4, -4, 3]}}})
            with self.assertRaisesRegex(ValueError, "not free"):
                srv.handle({"cmd": "move_view", "name": "overview", "position": [0, 0, 1], "look_at": [0, 0, 0]})
        finally:
            srv.close()


if __name__ == "__main__":
    unittest.main()
