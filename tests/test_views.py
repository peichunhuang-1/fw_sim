"""Unit tests for the views' math and rules (world/fw_world/views.py) and world.yaml's views (protocol.view_spec),
numpy only:
    python3 -m unittest tests/test_views.py
"""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import protocol  # noqa: E402
from fw_world import views as v  # noqa: E402


def quat_z(deg):
    return v.yaw_quat(math.radians(deg))


def quat_axis(axis, deg):
    a = np.asarray(axis, float) / np.linalg.norm(axis)
    h = math.radians(deg) / 2
    return np.array([*(a * math.sin(h)), math.cos(h)])


class ViewSpec(unittest.TestCase):
    def test_defaults(self):
        f = protocol.view_spec("top", {"position": [0, 0, 10]})
        self.assertEqual(
            (f["position"], f["look_at"], f["follow"], f["fov"]), ([0.0, 0.0, 10.0], [0.0, 0.0, 0.0], None, 70.0)
        )
        c = protocol.view_spec("chase", {"follow": "r1"})
        self.assertEqual(
            (c["follow"], c["link"], c["mode"], c["offset"], c["smooth"]), ("r1", None, "yaw", [-3.0, 0.0, 1.5], 0.0)
        )

    def test_refused(self):
        bad = [
            ({}, "either position"),
            ({"position": [0, 0, 1], "follow": "r1"}, "either position"),
            ({"position": [0, 0]}, r"position must be \[x, y, z\]"),
            ({"position": [0, 0, 1], "mode": "full"}, "mode is for a view that follows"),
            ({"follow": "R1"}, "an instance's name"),
            ({"follow": "r1", "mode": "orbit"}, "mode must be one of full, yaw, world"),
            ({"follow": "r1", "smooth": -1}, "smooth must be"),
            ({"follow": "r1", "fov": 0}, r"fov must be degrees in \[1, 170\]"),
            ({"follow": "r1", "zoom": 2}, "unknown key zoom"),
        ]
        for d, says in bad:
            with self.assertRaisesRegex(ValueError, says, msg=d):
                protocol.view_spec("x", d)

    def test_free(self):
        f = protocol.view_spec("orbit", {"position": [0, 0, 10], "free": True})
        self.assertTrue(f["free"])
        self.assertFalse(protocol.view_spec("top", {"position": [0, 0, 10]})["free"])
        with self.assertRaisesRegex(ValueError, "free is for a fixed view"):
            protocol.view_spec("x", {"follow": "r1", "free": True})
        with self.assertRaisesRegex(ValueError, "free must be true or false"):
            protocol.view_spec("x", {"position": [0, 0, 1], "free": "yes"})
        move = protocol.view_move(f, "orbit", {"position": [1, 2, 3], "look_at": [0, 0, 0]})
        self.assertEqual(move, {"position": [1.0, 2.0, 3.0], "look_at": [0.0, 0.0, 0.0]})
        self.assertIsNone(protocol.view_move(f, "orbit", {"reset": True}))
        with self.assertRaisesRegex(ValueError, "not free"):
            protocol.view_move(protocol.view_spec("top", {"position": [0, 0, 10]}), "top", {"reset": True})
        with self.assertRaisesRegex(ValueError, "no view"):
            protocol.view_move(None, "gone", {"reset": True})

    def test_in_the_world(self):
        w = protocol.world_spec({"fw_world": 1, "views": {"top": {"position": [0, 0, 9]}}})
        self.assertEqual(w["views"]["top"]["position"], [0.0, 0.0, 9.0])
        self.assertEqual(protocol.world_spec({"fw_world": 1})["views"], {})
        with self.assertRaisesRegex(ValueError, "views: a map of names"):
            protocol.world_spec({"fw_world": 1, "views": {"Top": {"position": [0, 0, 9]}}})


class Pose(unittest.TestCase):
    def follow(self, mode, **kw):
        return protocol.view_spec("x", {"follow": "r1", "mode": mode, **kw})

    def test_fixed(self):
        eye, target, up, _ = v.view_pose(protocol.view_spec("x", {"position": [1, 2, 3], "look_at": [4, 5, 6]}))
        np.testing.assert_allclose([eye, target, up], [[1, 2, 3], [4, 5, 6], [0, 0, 1]])

    def test_yaw_follows_the_heading_and_stays_level(self):
        # a robot at (10, 0, 0) heading +y (90 deg), pitched 30 deg nose down
        q = v.km.quat_mul(quat_z(90), quat_axis([0, 1, 0], 30))
        eye, target, up, fwd = v.view_pose(self.follow("yaw", offset=[-3, 0, 1.5]), ([10, 0, 0], q))
        np.testing.assert_allclose(eye, [10, -3, 1.5], atol=1e-9)  # behind it (-y), level
        np.testing.assert_allclose(target, [10, 0, 0], atol=1e-9)
        np.testing.assert_allclose(up, [0, 0, 1])
        np.testing.assert_allclose(fwd, [0, 1, 0], atol=1e-9)

    def test_full_rides_the_frame(self):
        q = quat_axis([1, 0, 0], 90)  # rolled onto its left side: its z is the world's -y
        eye, _, up, _ = v.view_pose(self.follow("full", offset=[0, 0, 2]), ([0, 0, 0], q))
        np.testing.assert_allclose(eye, [0, -2, 0], atol=1e-9)
        np.testing.assert_allclose(up, [0, -1, 0], atol=1e-9)

    def test_world_ignores_the_rotation(self):
        eye, target, _, _ = v.view_pose(
            self.follow("world", offset=[-3, 0, 1.5], look_at=[1, 0, 0]), ([5, 5, 0], quat_z(137))
        )
        np.testing.assert_allclose([eye, target], [[2, 5, 1.5], [6, 5, 0]])

    def test_safe_look(self):
        # straight down: the up becomes the frame's forward
        eye, target, up = v.safe_look([0, 0, 10], [0, 0, 0], [0, 0, 1], [0, 1, 0])
        np.testing.assert_allclose(up, [0, 1, 0])
        # the target at the eye: it moves ahead
        eye, target, up = v.safe_look([1, 1, 1], [1, 1, 1], [0, 0, 1], [1, 0, 0])
        np.testing.assert_allclose(target, [2, 1, 1])
        # looking straight down along a forward that is the line of sight too
        eye, target, up = v.safe_look([0, 0, 10], [0, 0, 0], [0, 0, 1], [0, 0, -1])
        self.assertGreater(np.linalg.norm(v.km.cross(target - eye, up)), 0.5)


class Smoothing(unittest.TestCase):
    def test_time_constant_in_simulated_time(self):
        s = v.Smoother(1.0)
        np.testing.assert_allclose(s(0.0, [0, 0, 0])[0], [0, 0, 0])
        got = s(1.0, [10, 0, 0])[0]  # one time constant later: 1 - 1/e of the way
        np.testing.assert_allclose(got, [10 * (1 - math.exp(-1)), 0, 0])
        np.testing.assert_allclose(s(1.0, [99, 0, 0])[0], got)  # no time passed (paused): it does not move
        two = v.Smoother(1.0)  # two half steps are one step
        two(0.0, [0, 0, 0])
        two(0.5, [10, 0, 0])
        np.testing.assert_allclose(two(1.0, [10, 0, 0])[0], got)

    def test_none_and_reset(self):
        s = v.Smoother(0.0)
        s(0.0, [0, 0, 0])
        np.testing.assert_allclose(s(0.1, [5, 5, 5])[0], [5, 5, 5])
        s = v.Smoother(1.0)
        s(5.0, [0, 0, 0])
        np.testing.assert_allclose(s(0.0, [7, 0, 0])[0], [7, 0, 0])  # time went back (a reset): taken as is
        s.reset()
        np.testing.assert_allclose(s(0.5, [1, 2, 3])[0], [1, 2, 3])


class Rules(unittest.TestCase):
    def test_stream_scale(self):
        for w, h, s in ((64, 48, 6), (640, 480, 1), (256, 256, 1), (320, 240, 2), (100, 30, 9), (33, 31, 10)):
            self.assertEqual(v.stream_scale(w, h), s, (w, h))
            self.assertTrue(min(w * s, h * s) >= v.MIN_SIDE and (w * s) % 2 == 0 and (h * s) % 2 == 0)

    def test_lockstep_period(self):
        self.assertIsNone(v.lockstep_period(0.002, 10.0))  # the cameras' renders are enough
        self.assertEqual(v.lockstep_period(0.002, None), 33)  # 15 Hz of simulated time
        self.assertEqual(v.lockstep_period(0.002, 2.0), 33)
        self.assertEqual(v.lockstep_period(0.1, None), 1)

    def test_realtime_grid_rate_subdivides_camera_grid_without_beating(self):
        # 20 Hz camera grid -> rides 20 Hz at <=39 fps, 40 Hz at 40..59, 60 Hz at 60
        self.assertIsNone(v.realtime_grid_rate(20.0, 20.0, 1.0))
        self.assertIsNone(v.realtime_grid_rate(20.0, 35.0, 1.0))
        self.assertEqual(v.realtime_grid_rate(20.0, 40.0, 1.0), 40.0)
        self.assertEqual(v.realtime_grid_rate(20.0, 60.0, 1.0), 60.0)
        # 10 Hz / 15 Hz / 25 Hz / 60 Hz grids
        self.assertEqual(v.realtime_grid_rate(10.0, 60.0, 1.0), 60.0)
        self.assertEqual(v.realtime_grid_rate(15.0, 60.0, 1.0), 60.0)
        self.assertEqual(v.realtime_grid_rate(25.0, 60.0, 1.0), 50.0)
        self.assertIsNone(v.realtime_grid_rate(60.0, 60.0, 1.0))
        # No camera grid or unpaced (rtf=0) falls back to wall-clock cadence
        self.assertIsNone(v.realtime_grid_rate(None, 60.0, 1.0))
        self.assertIsNone(v.realtime_grid_rate(20.0, 60.0, 0.0))
        # Every 20 Hz camera render step must also be a 60 Hz subdivided spectator step (zero wasted renders)
        dt = 0.002
        rate = v.realtime_grid_rate(20.0, 60.0, 1.0)
        assert rate is not None
        cam_steps = {k for k in range(1, 501) if protocol.due(20.0, k, dt)}
        view_steps = {k for k in range(1, 501) if protocol.due(rate, k, dt)}
        self.assertEqual(len(cam_steps), 20)
        self.assertEqual(len(view_steps), 60)
        self.assertTrue(cam_steps.issubset(view_steps))

    def test_pacer_gives_way(self):
        p = v.Pacer()
        self.assertEqual(p.fps, v.FPS_START)
        for _ in range(10):
            p.update(0.6, 1.0)  # the world falls behind its target
        self.assertEqual(p.fps, v.FPS_MIN)
        for _ in range(30):
            p.update(1.0, 1.0)
        self.assertEqual(p.fps, v.FPS_MAX)
        p.update(0.96, 1.0)  # in between: as it is
        self.assertEqual(p.fps, v.FPS_MAX)
        self.assertEqual(p.update(3.0, 0.0), v.FPS_UNPACED)  # rtf 0: no target to keep

    def test_pacer_steps_on_the_camera_grid(self):
        p = v.Pacer()
        self.assertEqual(p.update(1.0, 1.0, quantum=20.0), 40.0)  # 30 -> the next whole step of the grid
        self.assertEqual(p.update(1.0, 1.0, quantum=20.0), 60.0)
        self.assertEqual(p.update(0.85, 1.0, quantum=20.0), 40.0)  # one step down, not 60 * 0.7 = 42
        self.assertEqual(p.ceiling, 60.0)

    def test_pacer_does_not_stutter_against_its_ceiling(self):
        """Two RTX cameras at 20 Hz: 40 fps keeps up, 60 does not. It used to try 60 every 4 s (30-40 fps,
        jittering); now it holds 40 and tries 60 again after 10, 20, 40, 80, 120 s."""
        p = v.Pacer()
        rates, probes = [], 0
        for _ in range(300):  # five minutes, an update a second
            rtf = 0.85 if p.fps >= 60.0 else 1.0
            probes += rtf < 1.0
            rates.append(p.update(rtf, 1.0, quantum=20.0))
        self.assertEqual(probes, 6)  # at about 2, 13, 34, 75, 156, 277 s (it used to be every 4 s: ~60)
        self.assertGreater(rates[30:].count(40.0) / len(rates[30:]), 0.95)

    def test_pacer_forgets_a_ceiling_it_holds(self):
        p = v.Pacer()
        p.update(1.0, 1.0, quantum=20.0)
        p.update(1.0, 1.0, quantum=20.0)
        p.update(0.8, 1.0, quantum=20.0)  # 60 failed once (something else was busy)
        for _ in range(v.Pacer.HOLD_START):
            self.assertEqual(p.update(1.0, 1.0, quantum=20.0), 40.0)  # held below it
        self.assertEqual(p.update(1.0, 1.0, quantum=20.0), 60.0)  # tries it again, and holds it
        for _ in range(v.Pacer.STABLE_S):
            p.update(1.0, 1.0, quantum=20.0)
        self.assertIsNone(p.ceiling)
        self.assertEqual(p.backoff, v.Pacer.HOLD_START)

    def test_pacer_climbs_back_after_a_moment_behind(self):
        """A view opened (a stall of a second) at a rate it had kept: no ceiling, back up at once."""
        p = v.Pacer()
        for _ in range(10):
            p.update(1.0, 1.0, quantum=20.0)
        self.assertEqual(p.fps, 60.0)
        p.update(0.8, 1.0, quantum=20.0)
        self.assertEqual((p.fps, p.ceiling), (40.0, None))
        self.assertEqual(p.update(1.0, 1.0, quantum=20.0), 60.0)

    def test_turbo(self):
        t = v.turbo()
        self.assertEqual(t.shape, (256, 3))
        self.assertGreater(t[25, 2], t[25, 0])  # near: blue
        self.assertGreater(t[-25, 0], t[-25, 2])  # far: red


if __name__ == "__main__":
    unittest.main()
