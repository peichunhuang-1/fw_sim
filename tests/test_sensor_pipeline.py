"""Cameras, depths and lidars of a world that runs a `SimBackend` (core/sensor_sampler.py, core/backend_server.py):
sampled in simulated time at their rate, the cameras on one shared render grid, and published on ROS 2."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world import omniperception_store as store
from fw_world import protocol
from fw_world.core import ros_msgs, sensor_math
from fw_world.ros_io import NullRosIO

EYES = """\
  left:  { kind: camera, frame: cam_link,   rate: 20, width: 64, height: 48 }
  right: { kind: camera, frame: cam_link,   rate: 20, width: 64, height: 48 }
  range: { kind: depth,  frame: cam_link,   rate: 10, width: 32, height: 24, fov: 60 }
  scan:  { kind: lidar,  frame: lidar_link, rate: 10, scan: true, samples: 90 }
  cloud: { kind: lidar,  frame: lidar_link, rate: 5,  channels: 4, samples: 36 }
  imu:   { kind: imu,    frame: base_link,  rate: 100 }"""
DT = 0.002  # 500 Hz physics


class SensorMath(unittest.TestCase):
    def test_intrinsics_and_fov(self):
        k = sensor_math.camera_k({"kind": "camera", "width": 640, "height": 480, "fov": 90})
        np.testing.assert_allclose(k, [320, 0, 320, 0, 320, 240, 0, 0, 1])
        self.assertAlmostEqual(sensor_math.vertical_fov(90.0, 640, 480), 73.7398, places=3)
        self.assertAlmostEqual(sensor_math.vertical_fov(60.0, 100, 100), 60.0)

    def test_rotate_many(self):
        q = [0.0, 0.0, np.sin(np.pi / 4), np.cos(np.pi / 4)]  # yaw +90
        v = np.array([[1.0, 0.0, 0.0], [0.0, 0.0, 1.0]])
        out = sensor_math.rotate_many(q, v)
        np.testing.assert_allclose(out, [[0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], atol=1e-12)
        np.testing.assert_allclose(sensor_math.inverse_rotate_many(q, out), v, atol=1e-12)

    def test_depth_in_false_colour(self):
        depth = np.full((8, 8), 2.0, np.float32)
        depth[0, 0], depth[0, 1], depth[7, 7] = np.inf, np.nan, 0.2
        rgb = sensor_math.DepthColorizer()(depth)
        self.assertEqual((rgb.shape, rgb.dtype), ((8, 8, 3), np.uint8))
        self.assertEqual(rgb[0, :2].tolist(), [[0, 0, 0]] * 2, "nothing seen is black")
        self.assertGreater(int(rgb[7, 7, 2]), int(rgb[7, 7, 0]), "near is blue")
        self.assertGreater(int(rgb[4, 4, 0]), int(rgb[4, 4, 2]), "far is red")


class Pipeline(unittest.TestCase):
    sensors = EYES
    backend = harness.MockBackend

    def setUp(self):
        self.start()

    def start(self, ros=None):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        robots = {"r1": {"robot_yaml": harness.robot(folder.name, self.sensors)}}
        self.srv, self.ros = harness.start(harness.world(physics_dt=DT, robots=robots), ros, self.backend())
        self.addCleanup(self.srv.close)
        self.sampler = self.srv.sampler

    def msgs(self, name):
        return self.ros.msgs(protocol.sensor_topic("r1", name))

    def run_for(self, seconds):
        for _ in range(round(seconds / DT)):
            self.srv.step()
        self.srv.settle()


class Eyes(Pipeline):
    def test_finds_the_robots_eyes(self):
        self.assertEqual(set(self.sampler.sensors), {("r1", n) for n in ("left", "right", "range", "scan", "cloud")})
        self.assertEqual(self.srv.render_grid, 20.0)  # the fastest camera

    def test_rates_in_simulated_time(self):
        self.run_for(1.0)
        counts = {n: len(self.msgs(n)) for n in ("left", "right", "range", "scan", "cloud", "imu")}
        self.assertEqual(counts, {"left": 20, "right": 20, "range": 10, "scan": 10, "cloud": 5, "imu": 100})
        stamps = {n: [m.header.stamp.nanosec for m in self.msgs(n)] for n in ("left", "right", "range")}
        self.assertEqual(stamps["left"], stamps["right"], "on one render grid")
        self.assertTrue(set(stamps["range"]) <= set(stamps["left"]), "depth on every other one of its renders")
        self.assertEqual(self.srv.cost.renders, 50)
        self.assertEqual(self.srv.sent()["/r1/left/camera_info"], 20)

    def test_the_messages(self):
        self.run_for(0.2)
        img, depth = self.msgs("left")[0], self.msgs("range")[0]
        self.assertEqual((img.encoding, img.width, img.height, img.step), ("rgb8", 64, 48, 64 * 3))
        self.assertEqual((img.header.frame_id, img.header.stamp.nanosec), ("cam_link", 50_000_000))
        self.assertEqual(len(img.data), 64 * 48 * 3)
        self.assertEqual((depth.encoding, depth.step, len(depth.data)), ("32FC1", 32 * 4, 32 * 24 * 4))
        np.testing.assert_allclose(np.frombuffer(depth.data, dtype=np.float32), 5.0)
        info = self.ros.msgs("/r1/range/camera_info")[0]
        self.assertAlmostEqual(info.k[0], 16 / np.tan(np.radians(30)), places=4)
        scan, cloud = self.msgs("scan")[0], self.msgs("cloud")[0]
        self.assertEqual((len(scan.ranges), scan.header.frame_id), (90, "lidar_link"))
        self.assertTrue(np.isinf(scan.ranges).all(), "the mock's lidar sees nothing")
        self.assertEqual((cloud.width, cloud.height, cloud.point_step, len(cloud.data)), (0, 1, 12, 0))

    def test_a_reset_keeps_the_topics(self):
        """New publishers are matched again by DDS, and what is sent meanwhile is lost."""
        pubs, subs = dict(self.ros.publishers), dict(self.ros.subscriptions)
        self.srv.begin_reset()
        self.srv.start_epoch()
        self.srv.switch_mode("lockstep", "a test")
        self.assertEqual((self.ros.publishers, self.ros.subscriptions), (pubs, subs))
        self.srv.close()
        self.assertEqual((self.ros.publishers, self.ros.subscriptions), ({}, {}))

    @mock.patch.object(ros_msgs, "_ros_time_cls", side_effect=ImportError("no ROS 2 here"))
    def test_without_ros_only_what_a_view_shows_is_sampled(self, _time):
        self.start(NullRosIO())
        self.run_for(0.5)
        self.assertEqual(self.srv.cost.renders, 0)
        self.srv.views.open_view("r1/left")
        renders = self.srv.cost.renders
        self.run_for(1.0)
        self.assertEqual(self.srv.cost.renders - renders, 20)


class Livox(Pipeline):
    sensors = (
        "  mid: { kind: lidar, frame: lidar_link, rate: 10, pattern: mid360, samples: 20, downsample: 2, "
        "noise: { range: 0.02, angle: 0.5, dropout: 0.05 } }"
    )

    def setUp(self):
        cache = tempfile.TemporaryDirectory()
        self.addCleanup(cache.cleanup)
        table = Path(cache.name) / "scan_mode" / "mid360.npy"
        table.parent.mkdir()
        theta, phi = np.linspace(-np.pi, np.pi, 60, endpoint=False), np.linspace(-0.1, 0.5, 60)
        np.save(table, np.stack([theta, phi], axis=1).astype(np.float32))
        old = os.environ.get(store.CACHE_ENV)
        os.environ[store.CACHE_ENV] = cache.name
        self.addCleanup(
            lambda: os.environ.pop(store.CACHE_ENV) if old is None else os.environ.update({store.CACHE_ENV: old})
        )
        super().setUp()

    def test_the_pattern_moves_on_and_starts_over_with_the_epoch(self):
        lidar = self.sampler.sensors[("r1", "mid")].lidar
        self.assertEqual(lidar.n, 10)

        def scans():
            out = []
            for _ in range(3):
                self.run_for(0.1)
                out.append(lidar._dirs.copy())
            return out

        first = scans()
        self.assertFalse(np.allclose(first[0], first[1]))
        self.srv.start_epoch()
        np.testing.assert_array_equal(scans(), first)


class Depths(Pipeline):
    sensors = (
        "  d455: { kind: depth, frame: cam_link, rate: 10, preset: d455, "
        "noise: { range: 0.05, range_scale: 0.01, dropout: 0.1 } }\n"
        "  short: { kind: depth, frame: cam_link, rate: 10, preset: oak_d, range_max: 4.0 }"
    )

    def depth(self, name, i=0):
        m = self.msgs(name)[i]
        return np.frombuffer(m.data, dtype=np.float32).reshape(m.height, m.width)

    def test_presets_range_and_noise(self):
        self.run_for(0.1)
        d455, short = self.depth("d455"), self.depth("short")
        self.assertEqual((d455.shape, short.shape), ((270, 480), (270, 480)))
        self.assertTrue(np.isinf(short).all(), "the mock's wall is 5 m away, beyond range_max")
        seen = d455[np.isfinite(d455)]  # sigma = 0.05 + 0.01 * 5 m
        self.assertAlmostEqual(1.0 - len(seen) / d455.size, 0.1, delta=0.01)
        self.assertAlmostEqual(float(seen.mean()), 5.0, delta=0.01)
        self.assertAlmostEqual(float(seen.std()), 0.10, delta=0.01)

    def test_the_noise_is_the_same_in_every_epoch(self):
        self.run_for(0.2)
        self.srv.start_epoch()
        self.run_for(0.2)
        self.assertEqual(len(self.msgs("d455")), 4)
        self.assertFalse(np.array_equal(self.depth("d455", 0), self.depth("d455", 1)))
        np.testing.assert_array_equal(self.depth("d455", 2), self.depth("d455", 0))
        np.testing.assert_array_equal(self.depth("d455", 3), self.depth("d455", 1))

    def test_a_viewer_does_not_change_what_is_published(self):
        """A panel opened on the camera takes a picture of its own at once: the published noise goes on as without it."""
        self.run_for(0.2)
        self.srv.start_epoch()
        self.run_for(0.05)
        self.srv.views.open_view("r1/d455")
        self.run_for(0.15)
        np.testing.assert_array_equal(self.depth("d455", 2), self.depth("d455", 0))
        np.testing.assert_array_equal(self.depth("d455", 3), self.depth("d455", 1))


class EyesBeside(Eyes):
    backend = harness.Beside


class LivoxBeside(Livox):
    backend = harness.Beside


class DepthsBeside(Depths):
    backend = harness.Beside


class Optics(unittest.TestCase):
    def test_cameras_that_see_the_same_share_a_render(self):
        from fw_world.core.sensor_math import camera_optics

        rgb = {"kind": "camera", "frame": "cam_link", "preset": "d455"}
        self.assertEqual(
            camera_optics(rgb),
            camera_optics({"kind": "depth", "frame": "cam_link", "preset": "d455", "range_max": 8.0}),
        )
        for other in (
            {"width": 640, "height": 480},
            {"dlss": "auto"},
            {"fov": 60},
            {"distortion": {"d": [0.1, 0, 0, 0]}},
        ):
            self.assertNotEqual(camera_optics(rgb), camera_optics({**rgb, **other}), other)


if __name__ == "__main__":
    unittest.main()
