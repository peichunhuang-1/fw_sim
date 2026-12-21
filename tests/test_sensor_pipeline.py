"""Cameras, depths and lidars of the generic world (MuJoCo / Genesis / Mock): sampled in simulated time at their rate
(the cameras on one shared render grid), published on ROS 2 by CoreRosBridge, and shown by a viewer panel without
rendering again (ViewManager)."""

import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import protocol
from fw_world.backends.mock import MockBackend
from fw_world.common import StepMetrics
from fw_world.core import sensor_math
from fw_world.core.sensor_sampler import SensorSampler
from fw_world.core.view_manager import ViewManager

ROVER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "examples", "rover"))

ROBOT_YAML = """fw_robot: 1
name: eyes
model: urdf/rover.urdf
sensors:
  left:  { kind: camera, frame: cam_link,   rate: 20, width: 64, height: 48 }
  right: { kind: camera, frame: cam_link,   rate: 20, width: 64, height: 48 }
  range: { kind: depth,  frame: cam_link,   rate: 10, width: 32, height: 24, fov: 60 }
  scan:  { kind: lidar,  frame: lidar_link, rate: 10, scan: true, samples: 90 }
  cloud: { kind: lidar,  frame: lidar_link, rate: 5,  channels: 4, samples: 36 }
  imu:   { kind: imu,    frame: base_link,  rate: 100 }
actuators:
  base: { kind: base_twist }
truth: []
"""

DT = 0.002  # 500 Hz physics


def make_robot_dir() -> str:
    d = tempfile.mkdtemp(prefix="fw_eyes_")
    os.symlink(os.path.join(ROVER_DIR, "urdf"), os.path.join(d, "urdf"))
    with open(os.path.join(d, "robot.yaml"), "w") as f:
        f.write(ROBOT_YAML)
    return os.path.join(d, "robot.yaml")


def world_ir(robot_yaml: str) -> dict:
    return protocol.world_spec(
        {
            "fw_world": 1,
            "name": "eyes",
            "physics_dt": DT,
            "robots": {"r1": {"robot_yaml": robot_yaml, "position": [0.0, 0.0, 0.0], "yaw": 0.0}},
            "views": {"overview": {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5]}},
        }
    )


class Pub:
    def __init__(self, topic):
        self.topic, self.msgs = topic, []

    def publish(self, m):
        self.msgs.append(m)


class Node:
    def __init__(self):
        self.pubs = {}

    def create_publisher(self, _cls, topic, _qos):
        self.pubs[topic] = Pub(topic)
        return self.pubs[topic]

    def destroy_publisher(self, pub):
        self.pubs.pop(pub.topic, None)

    def create_subscription(self, *_a):
        self.subscribed = getattr(self, "subscribed", 0) + 1
        return object()

    def destroy_subscription(self, _s):
        pass


try:
    import sensor_msgs.msg  # noqa: F401  # pyright: ignore[reportMissingImports]

    HAS_ROS = True
except ImportError:
    HAS_ROS = False


class Helpers(unittest.TestCase):
    def test_intrinsics_and_fov(self):
        k = sensor_math.camera_intrinsics(640, 480, 90.0)
        self.assertAlmostEqual(k[0], 320.0)
        self.assertEqual((k[2], k[5]), (320.0, 240.0))
        self.assertAlmostEqual(sensor_math.vertical_fov(90.0, 640, 480), 73.7398, places=3)
        self.assertAlmostEqual(sensor_math.vertical_fov(60.0, 100, 100), 60.0)

    def test_rotate_many(self):
        q = [0.0, 0.0, np.sin(np.pi / 4), np.cos(np.pi / 4)]  # yaw +90
        out = sensor_math.rotate_many(q, np.array([[1.0, 0.0, 0.0], [0.0, 0.0, 1.0]]))
        np.testing.assert_allclose(out, [[0.0, 1.0, 0.0], [0.0, 0.0, 1.0]], atol=1e-12)

    def test_depth_colorizer(self):
        c = sensor_math.DepthColorizer()
        d = np.full((4, 8), 2.0, np.float32)
        d[0, 0] = np.inf
        rgb = c(d)
        self.assertEqual(rgb.shape, (4, 8, 3))
        self.assertEqual(rgb[0, 0].tolist(), [0, 0, 0])  # nothing seen: black


class Sampler(unittest.TestCase):
    def setUp(self):
        self.b = MockBackend()
        self.b.startup(world_ir(make_robot_dir()))
        self.s = SensorSampler(self.b)
        self.s.rebuild()

    def test_finds_perception_sensors(self):
        self.assertEqual(set(self.s.sensors), {("r1", n) for n in ("left", "right", "range", "scan", "cloud")})
        self.assertEqual(self.s.grid(DT), 20.0)  # the fastest camera
        self.assertIsNotNone(self.s.camera("r1", "range"))
        self.assertIsNone(self.s.camera("r1", "scan"))

    def test_rates_in_simulated_time(self):
        counts: dict = {}
        stamps: dict = {}
        for k in range(1, 501):  # one simulated second
            t_ns = round(k * DT * 1e9)
            for smp in self.s.step(k, DT, t_ns, lambda t=t_ns: self.b.export_state(t)):
                n = smp.sensor.name
                counts[n] = counts.get(n, 0) + 1
                stamps.setdefault(n, []).append(smp.t_ns)
        self.assertEqual(counts, {"left": 20, "right": 20, "range": 10, "scan": 10, "cloud": 5})
        # both 20 Hz cameras on the same grid steps; depth on every other one of them
        self.assertEqual(stamps["left"], stamps["right"])
        self.assertTrue(set(stamps["range"]) <= set(stamps["left"]))
        self.assertEqual(self.s.last[("r1", "left")].data.shape, (48, 64, 3))
        self.assertEqual(self.s.last[("r1", "range")].data.dtype, np.float32)

    def test_wanted_limits_sampling(self):
        n = sum(len(self.s.step(k, DT, k, lambda: self.b.export_state(0), wanted=[("r1", "left")])) for k in range(500))
        self.assertEqual(n, 20)

    def test_rolling_livox_advances_and_resets_deterministically(self):
        from pathlib import Path

        from fw_world import omniperception_store as store

        with tempfile.TemporaryDirectory() as cache_dir, tempfile.TemporaryDirectory() as rdir:
            npy = Path(cache_dir) / "scan_mode" / "mid360.npy"
            npy.parent.mkdir(parents=True, exist_ok=True)
            theta = np.linspace(-np.pi, np.pi, 60, endpoint=False, dtype=np.float32)
            phi = np.linspace(-0.1, 0.5, 60, dtype=np.float32)
            np.save(npy, np.stack([theta, phi], axis=1))
            os.symlink(os.path.join(ROVER_DIR, "urdf"), os.path.join(rdir, "urdf"))
            with open(os.path.join(rdir, "robot.yaml"), "w") as f:
                f.write(
                    "fw_robot: 1\nname: eyes\nmodel: urdf/rover.urdf\n"
                    "sensors:\n"
                    "  mid: { kind: lidar, frame: lidar_link, rate: 10, pattern: mid360, samples: 20, downsample: 2, "
                    "noise: { range: 0.02, dropout: 0.05 } }\n"
                    "actuators: { base: { kind: base_twist } }\ntruth: []\n"
                )
            old_env = os.environ.get(store.CACHE_ENV)
            os.environ[store.CACHE_ENV] = cache_dir
            try:
                b = MockBackend()
                b.startup(world_ir(os.path.join(rdir, "robot.yaml")))
                s = SensorSampler(b)
                s.rebuild()
                lidar = s.sensors[("r1", "mid")].lidar
                self.assertTrue(lidar.is_rolling)
                self.assertEqual(lidar.n, 10)
                s.step(50, DT, 100_000_000, lambda: b.export_state(100_000_000))
                d1 = lidar.last_dirs.copy()
                s.step(100, DT, 200_000_000, lambda: b.export_state(200_000_000))
                d2 = lidar.last_dirs.copy()
                self.assertFalse(np.allclose(d1, d2))
                s.reset(epoch=0)
                s.step(50, DT, 100_000_000, lambda: b.export_state(100_000_000))
                np.testing.assert_allclose(lidar.last_dirs, d1)
            finally:
                if old_env is None:
                    os.environ.pop(store.CACHE_ENV, None)
                else:
                    os.environ[store.CACHE_ENV] = old_env

    def test_depth_preset_clamping_and_deterministic_noise(self):
        with tempfile.TemporaryDirectory() as rdir:
            os.symlink(os.path.join(ROVER_DIR, "urdf"), os.path.join(rdir, "urdf"))
            with open(os.path.join(rdir, "robot.yaml"), "w") as f:
                f.write(
                    "fw_robot: 1\nname: eyes\nmodel: urdf/rover.urdf\n"
                    "sensors:\n"
                    "  d455: { kind: depth, frame: cam_link, rate: 10, preset: d455, "
                    "noise: { range: 0.05, range_scale: 0.01, dropout: 0.1 } }\n"
                    "  short: { kind: depth, frame: cam_link, rate: 10, preset: oak_d, range_max: 4.0 }\n"
                    "actuators: { base: { kind: base_twist } }\ntruth: []\n"
                )
            b = MockBackend()
            b.startup(world_ir(os.path.join(rdir, "robot.yaml")))
            s = SensorSampler(b)
            s.rebuild()
            # Preset sizes resolved via camera_model (480x270, 87 deg / 72 deg)
            samples = s.step(50, DT, 100_000_000, lambda: b.export_state(100_000_000))
            by_name = {smp.sensor.name: smp.frame.data for smp in samples if smp.frame is not None}
            d455 = by_name["d455"]
            short = by_name["short"]
            self.assertEqual(d455.shape, (270, 480))
            self.assertEqual(short.shape, (270, 480))
            # Mock renders depth = 5.0 m everywhere; `short` has range_max=4.0 -> all inf
            self.assertTrue(np.isinf(short).all())
            # `d455` has range_min=0.2, range_max=15.0, sigma = 0.05 + 0.01*5 = 0.10, dropout = 0.1
            valid = d455[np.isfinite(d455)]
            self.assertAlmostEqual(1.0 - len(valid) / d455.size, 0.1, delta=0.01)
            self.assertAlmostEqual(float(valid.mean()), 5.0, delta=0.01)
            self.assertAlmostEqual(float(valid.std()), 0.10, delta=0.01)
            # Resetting to epoch 0 reproduces the exact same depth frame bit-for-bit
            s.reset(epoch=0)
            again = s.step(50, DT, 100_000_000, lambda: b.export_state(100_000_000))
            d455_again = next(smp.frame.data for smp in again if smp.sensor.name == "d455" and smp.frame is not None)
            np.testing.assert_array_equal(d455, d455_again)


@unittest.skipUnless(HAS_ROS, "ROS 2 messages not available")
class RosBridge(unittest.TestCase):
    def test_publishes_images_info_and_scans(self):
        from fw_world.core.ros_bridge import CoreRosBridge

        b = MockBackend()
        b.startup(world_ir(make_robot_dir()))
        node = Node()
        bridge = CoreRosBridge(b, node, None, (0.0, 0.0, 0.0))
        bridge.rebuild()
        for k in range(1, 501):
            b.step(DT)
            bridge.publish_step(b.export_state(round(k * DT * 1e9)), k, DT)
        topic = lambda n: protocol.sensor_topic("r1", n)  # noqa: E731
        self.assertEqual(len(node.pubs[topic("left")].msgs), 20)
        self.assertEqual(len(node.pubs[topic("left") + "/camera_info"].msgs), 20)
        self.assertEqual(len(node.pubs[topic("range")].msgs), 10)
        self.assertEqual(len(node.pubs[topic("scan")].msgs), 10)
        self.assertEqual(len(node.pubs[topic("cloud")].msgs), 5)
        self.assertEqual(len(node.pubs[topic("imu")].msgs), 100)
        img = node.pubs[topic("left")].msgs[0]
        self.assertEqual((img.encoding, img.width, img.height, img.step), ("rgb8", 64, 48, 64 * 3))
        self.assertEqual(img.header.frame_id, "cam_link")
        self.assertEqual(img.header.stamp.nanosec, 50_000_000)  # the first 20 Hz grid step: t = 0.05 s
        depth = node.pubs[topic("range")].msgs[0]
        self.assertEqual((depth.encoding, depth.step), ("32FC1", 32 * 4))
        info = node.pubs[topic("range") + "/camera_info"].msgs[0]
        self.assertAlmostEqual(info.k[0], 16 / np.tan(np.radians(30)), places=4)
        scan = node.pubs[topic("scan")].msgs[0]
        self.assertEqual(len(scan.ranges), 90)
        self.assertEqual(bridge.sent[topic("left")], 20)
        bridge.close()
        self.assertEqual(node.pubs, {})

    def test_keeps_its_subscriptions_while_the_robots_stay(self):
        """A reset or a mode switch rebuilds the bridge: the same robots keep their publishers and subscriptions
        (new ones are matched by DDS again, and the commands sent meanwhile would be lost)."""
        from fw_world.core.ros_bridge import CoreRosBridge

        b = MockBackend()
        b.startup(world_ir(make_robot_dir()))
        node = Node()
        bridge = CoreRosBridge(b, node, None, (0.0, 0.0, 0.0))
        bridge.rebuild()
        subs, pubs = node.subscribed, dict(node.pubs)
        self.assertGreater(subs, 0)
        bridge.rebuild()
        self.assertEqual((node.subscribed, node.pubs), (subs, pubs))
        bridge.close()
        bridge.rebuild()  # closed: built again
        self.assertEqual(node.subscribed, 2 * subs)
        bridge.close()


class CameraViews(unittest.TestCase):
    def setUp(self):
        self.b = MockBackend()
        self.b.startup(world_ir(make_robot_dir()))
        self.s = SensorSampler(self.b)
        self.s.rebuild()
        self.pushed: list = []
        self.vm = ViewManager(self.b, view_port=0, views_spec={}, broadcast=lambda _e: None, sampler=self.s)

    def tearDown(self):
        self.vm.close_all("test over")

    def _open(self, name):
        ov_reply = self.vm.open(name, None, None, 0)
        ov = self.vm.open_views[name]
        ov.server.push_rgb = lambda rgb, sync=False: self.pushed.append(rgb)  # type: ignore[method-assign]
        return ov_reply, ov

    def test_shows_sensor_images_without_rendering(self):
        reply, ov = self._open("r1/left")
        self.assertEqual(reply["kind"], "camera")
        self.assertEqual((ov.width, ov.height), (64, 48))
        renders = []
        real = self.b.render_sensor
        self.b.render_sensor = lambda *a: renders.append(a) or real(*a)  # type: ignore[method-assign]
        cost = StepMetrics()
        for k in range(1, 501):
            t_ns = round(k * DT * 1e9)
            self.s.step(k, DT, t_ns, lambda t=t_ns: self.b.export_state(t), wanted=self.vm.wanted_cameras())
            self.vm.tick(float(k), paused=False, t_ns=t_ns, cost=cost, k=k, dt=DT, rtf_target=1.0)
        self.assertEqual(len(self.pushed), 20)  # its rate, not the Pacer's
        self.assertEqual(len(renders), 20)  # the sampler's renders only: the view rendered none of its own
        self.assertEqual(cost.renders, 0)

    def test_depth_view_is_false_colour(self):
        _, ov = self._open("r1/range")
        self.assertIsNotNone(ov.colorize)
        self.s.step(50, DT, 100_000_000, lambda: self.b.export_state(100_000_000))
        self.vm.tick(1.0, paused=False, t_ns=100_000_000, cost=StepMetrics(), k=50, dt=DT, rtf_target=1.0)
        self.assertEqual(self.pushed[-1].shape, (24, 32, 3))
        self.assertEqual(self.pushed[-1].dtype, np.uint8)

    def test_unknown_camera(self):
        with self.assertRaises(ValueError):
            self.vm.open("r1/scan", None, None, 0)  # a lidar is no camera

    def test_spectator_rides_on_the_camera_grid(self):
        self.vm.views_spec = {
            "overview": protocol.view_spec("overview", {"position": [-4, -4, 3], "look_at": [0, 0, 0]})
        }
        self.vm.open("overview", 64, 48, 0)
        ov = self.vm.open_views["overview"]
        ov.server.push_rgb = lambda rgb, sync=False: self.pushed.append(rgb)  # type: ignore[method-assign]
        self.vm.pacer.fps = 40.0
        for k in range(1, 501):
            self.vm.tick(float(k), paused=False, t_ns=k, cost=StepMetrics(), k=k, dt=DT, rtf_target=1.0)
        # its first slot at once, then each slot of 2 x the 20 Hz grid: 40 a simulated second
        self.assertEqual(len(self.pushed), 1 + 40)


if __name__ == "__main__":
    unittest.main()
