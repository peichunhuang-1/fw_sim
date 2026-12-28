"""The views: world.yaml's (world_schema.view_spec), where they look from and how often they render (core/view_math.py), and
opening, moving and closing them in a world (core/views.py, core/http_views.py) on the mock backend."""

import math
import os
import socket
import sys
import time
import unittest
import urllib.request
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world import kinematics as km
from fw_world import protocol, world_schema
from fw_world.core import view_math as v
from fw_world.core import views


def quat_z(deg):
    return km.yaw_quat(math.radians(deg))


def quat_axis(axis, deg):
    a = np.asarray(axis, float) / np.linalg.norm(axis)
    h = math.radians(deg) / 2
    return np.array([*(a * math.sin(h)), math.cos(h)])


class ViewSpec(unittest.TestCase):
    def test_defaults(self):
        f = world_schema.view_spec("top", {"position": [0, 0, 10]})
        self.assertEqual(
            (f["position"], f["look_at"], f["follow"], f["fov"]), ([0.0, 0.0, 10.0], [0.0, 0.0, 0.0], None, 70.0)
        )
        self.assertIsNone(f["parent"])
        frame = {"position": [1, 0, 0], "yaw": 90}
        on = world_schema.view_spec("peep", {"position": [0, 0, 1], "parent": "door/leaf", "frame": frame})
        self.assertEqual((on["parent"], on["frame"]), ("door/leaf", {"position": [1.0, 0.0, 0.0], "yaw": 90.0}))
        c = world_schema.view_spec("chase", {"follow": "r1"})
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
            ({"follow": "r1", "parent": "door"}, "parent is for a fixed view"),
            ({"position": [0, 0, 1], "parent": ""}, "views.x.parent must be an object"),
            ({"position": [0, 0, 1], "frame": [0, 0, 1]}, "views.x.frame must be a map"),
            ({"position": [0, 0, 1], "frame": {"position": [0, 1]}}, r"views\.x\.frame\.position must be \[x, y, z\]"),
            ({"position": [0, 0, 1], "frame": {"yaw": "left"}}, r"views\.x\.frame\.yaw must be a number"),
            ({"follow": "r1", "frame": {"yaw": 90}}, "frame is for a fixed view"),
        ]
        for d, says in bad:
            with self.assertRaisesRegex(ValueError, says, msg=d):
                world_schema.view_spec("x", d)

    def test_free(self):
        f = world_schema.view_spec("orbit", {"position": [0, 0, 10], "free": True})
        self.assertTrue(f["free"])
        self.assertFalse(world_schema.view_spec("top", {"position": [0, 0, 10]})["free"])
        with self.assertRaisesRegex(ValueError, "free is for a fixed view"):
            world_schema.view_spec("x", {"follow": "r1", "free": True})
        with self.assertRaisesRegex(ValueError, "free must be true or false"):
            world_schema.view_spec("x", {"position": [0, 0, 1], "free": "yes"})
        move = world_schema.view_move(f, "orbit", {"position": [1, 2, 3], "look_at": [0, 0, 0]})
        self.assertEqual(move, {"position": [1.0, 2.0, 3.0], "look_at": [0.0, 0.0, 0.0]})
        self.assertIsNone(world_schema.view_move(f, "orbit", {"reset": True}))
        with self.assertRaisesRegex(ValueError, "not free"):
            world_schema.view_move(world_schema.view_spec("top", {"position": [0, 0, 10]}), "top", {"reset": True})
        with self.assertRaisesRegex(ValueError, "no view"):
            world_schema.view_move(None, "gone", {"reset": True})

    def test_in_the_world(self):
        w = world_schema.world_spec({"fw_world": 1, "views": {"top": {"position": [0, 0, 9]}}})
        self.assertEqual(w["views"]["top"]["position"], [0.0, 0.0, 9.0])
        self.assertEqual(world_schema.world_spec({"fw_world": 1})["views"], {})
        with self.assertRaisesRegex(ValueError, "views: a map of names"):
            world_schema.world_spec({"fw_world": 1, "views": {"Top": {"position": [0, 0, 9]}}})


class Pose(unittest.TestCase):
    def follow(self, mode, **kw):
        return world_schema.view_spec("x", {"follow": "r1", "mode": mode, **kw})

    def test_fixed(self):
        eye, target, up, _ = v.view_pose(world_schema.view_spec("x", {"position": [1, 2, 3], "look_at": [4, 5, 6]}))
        np.testing.assert_allclose([eye, target, up], [[1, 2, 3], [4, 5, 6], [0, 0, 1]])

    def test_a_fixed_one_is_fixed_in_its_frame(self):
        q = quat_axis([1, 0, 0], 90)  # on its side: its z is the world's -y
        spec = world_schema.view_spec("x", {"position": [1, 0, 2], "look_at": [0, 3, 0], "parent": "tray"})
        eye, target, up, fwd = v.view_pose(spec, ([5, 0, 0], q))
        np.testing.assert_allclose([eye, target, up, fwd], [[6, -2, 0], [5, 0, 3], [0, -1, 0], [1, 0, 0]], atol=1e-9)

    def test_up_is_in_its_frame(self):
        spec = world_schema.view_spec("x", {"position": [0, 0, 9], "up": [0, 1, 0]})  # a map: straight down, y up
        np.testing.assert_allclose(v.safe_look(*v.view_pose(spec))[2], [0, 1, 0])
        _, _, up, _ = v.view_pose(spec, ([5, 0, 0], quat_z(90)))
        np.testing.assert_allclose(up, [-1, 0, 0], atol=1e-9)
        with self.assertRaisesRegex(ValueError, r"views\.x\.up must not be \[0, 0, 0\]"):
            world_schema.view_spec("x", {"position": [0, 0, 9], "up": [0, 0, 0]})

    def test_yaw_follows_the_heading_and_stays_level(self):
        # a robot at (10, 0, 0) heading +y (90 deg), pitched 30 deg nose down
        q = km.quat_mul(quat_z(90), quat_axis([0, 1, 0], 30))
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
        self.assertGreater(np.linalg.norm(km.cross(target - eye, up)), 0.5)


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

    def test_smooth_views_in_lockstep_settle_on_a_rate(self):
        """Whatever the speed without them, though each render makes the world slower."""
        for speed in [0.05 * i for i in range(8, 60)]:
            rate, rtf, seen = v.SmoothRate(), speed, []
            for _ in range(20):
                multiple = rate(20.0, rtf) / 20.0
                rtf = speed / (1 + 0.0043 * 20.0 * speed * (multiple - 1))
                seen.append(multiple)
            self.assertEqual(len(set(seen[3:])), 1, f"{speed}: {seen}")
            fps = seen[-1] * 20.0 * rtf
            self.assertTrue(24 <= fps <= 46 or seen[-1] == 1, f"{speed}: {fps}")
        self.assertEqual(rate(20.0, 0.001), 80.0)  # it waited for fw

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


class Opened(unittest.TestCase):
    """The views of a world: every render a view asks the backend for is in `renders`, every frame shown in `shown`."""

    VIEWS = {
        "overview": {"position": [-4, -4, 3], "look_at": [0, 0, 0.5]},
        "orbit": {"position": [5, 0, 2], "free": True},
        "chase": {"follow": "r1", "mode": "yaw", "offset": [-2, 0, 1], "look_at": [0, 0, 0]},
    }
    paused = True

    def setUp(self):
        objects = {"wall": {"box": [0.2, 2.0, 1.0], "position": [2.0, 0.0, 0.5]}}
        ir = harness.world(views=self.VIEWS, objects=objects)
        self.srv, self.ros = harness.start(ir, paused=self.paused)
        self.addCleanup(self.srv.close)
        self.views = self.srv.views
        self.renders, self.shown = [], []
        render = self.srv.backend.render_view

        def recorded(spec, width, height, t_ns):
            self.renders.append((spec, width, height))
            return render(spec, width, height, t_ns)

        self.srv.backend.render_view = recorded  # type: ignore[method-assign]

    def open(self, name, *size):
        """Open it, its frames kept instead of encoded from then on; (the reply, the view)."""
        reply, view = self.views.open_view(name, *size), self.views.open[name]
        view.server.push_rgb = lambda rgb, sync=False, at=None: self.shown.append(rgb)
        self.renders.clear()
        return reply, view


class Opening(Opened):
    def test_a_view_of_world_yaml(self):
        reply = self.srv.handle({"cmd": "open_view", "name": "overview", "width": 640, "height": 360})
        self.assertEqual((reply["kind"], reply["transport"]), ("view", "mjpeg_http"))
        self.assertEqual((reply["width"], reply["height"]), (640, 360))
        here = {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5], "up": [0.0, 0.0, 1.0], "fov": 70.0}
        self.assertEqual(reply["camera"], {"free": False, **here, "moved": False})
        self.assertEqual(self.views.open_view("overview", 640, 360)["port"], reply["port"], "the same one")
        larger = self.views.open_view("overview", 1280, 720)
        self.assertEqual((larger["width"], larger["height"], len(self.views.open)), (1280, 720, 1))
        self.srv.handle({"cmd": "close_view", "name": "overview"})
        self.assertEqual(self.views.open, {})
        self.assertEqual(self.srv.events[-1], {"event": "view", "name": "overview", "open": False, "why": "closed"})

    def test_a_robots_camera(self):
        reply = self.views.open_view("r1/front")
        self.assertEqual((reply["kind"], reply["width"], reply["height"]), ("camera", 64, 48))
        spec, w, h = self.renders[-1]
        self.assertEqual((w, h, spec["follow"], spec["link"], spec["mode"]), (64, 48, "r1", "cam_link", "full"))

    def test_what_is_not_there_is_refused(self):
        for name, says in (("nowhere", "no view"), ("r1/lidar", "no camera"), ("r9/front", "r9")):
            with self.assertRaisesRegex(ValueError, says):
                self.views.open_view(name)

    def test_a_view_that_follows_a_link_the_robot_has_not_says_so_once(self):
        s = self.srv
        s.backend.link_pose = lambda ns, link=None: None if link == "mast" else (np.zeros(3), quat_z(0))
        s.handle({"cmd": "set_views", "views": {"up": {"follow": "r1", "link": "mast"}, "chase": {"follow": "r1"}}})
        for name in ("up", "chase"):
            s.handle({"cmd": "open_view", "name": name})
        for _ in range(20):
            s.step()
        said = [text for text in s.logs(level="warn") if "mast" in text]
        self.assertEqual(len(said), 1, said)
        self.assertIn("r1", said[0])

    def test_one_whose_parent_is_not_there_yet_says_so_once(self):
        """The views of world.yaml change at once, its objects at the next pause."""
        s = self.srv
        s.handle({"cmd": "set_views", "views": {"peep": {"position": [0, 0, 1], "parent": "cart"}}})
        s.handle({"cmd": "open_view", "name": "peep"})
        for _ in range(20):
            s.step()
        self.assertEqual(sum("there is no cart" in text for text in s.logs(level="warn")), 1)
        self.assertFalse([spec for spec, *_ in self.renders if "follow" not in spec], "only the robot's camera drew")
        s.handle({"cmd": "upsert_object", "name": "cart", "spec": {"box": [1, 1, 1], "static": False}})
        s.views.tick(time.monotonic())
        self.assertEqual(self.renders[-1][0]["position"], [0.0, 0.0, 1.0])

    def test_only_so_many_at_once(self):
        self.views.set_specs({f"v{i}": world_schema.view_spec("v", {"position": [0, i, 1]}) for i in range(9)})
        for i in range(v.VIEW_PORTS):
            self.views.open_view(f"v{i}", 32, 32)
        with self.assertRaisesRegex(ValueError, "8 views are open already"):
            self.views.open_view("v8", 32, 32)

    def test_one_whose_port_a_program_holds_opens_at_another(self):
        with socket.create_server(("0.0.0.0", 0)) as program, mock.patch.object(views, "VIEW_PORTS", 1):
            self.views.base_port = program.getsockname()[1]
            reply = self.views.open_view("overview", 32, 32)
            self.assertNotEqual(reply["port"], self.views.base_port)
            with urllib.request.urlopen(reply["url"], timeout=5) as resp:
                self.assertEqual(resp.status, 200)

    def test_one_nobody_watches_is_closed(self):
        watched, left = self.views.open_view("overview", 32, 32), self.views.open_view("orbit", 32, 32)
        with urllib.request.urlopen(watched["url"], timeout=5) as resp:
            resp.readline()
            urllib.request.urlopen(left["url"], timeout=5).close()
            end = time.monotonic() + 5
            while self.views.open["orbit"].watched() and time.monotonic() < end:
                time.sleep(0.01)
            now = time.monotonic()
            self.views.drop_unwatched(now + v.ORPHAN_S / 2)
            self.assertEqual(set(self.views.open), {"overview", "orbit"})
            self.views.drop_unwatched(now + v.ORPHAN_S + 1)
            self.assertEqual(set(self.views.open), {"overview"})

    def test_a_camera_whose_robot_is_removed_closes_and_a_view_that_follows_it_stays(self):
        self.open("r1/front")
        self.open("chase", 64, 48)
        self.views.tick(time.monotonic())
        self.srv.handle({"cmd": "remove_instance", "ns": "r1"})
        self.views.tick(time.monotonic())
        self.assertEqual(set(self.views.open), {"chase"})
        self.assertEqual(self.shown, [], "nothing to follow, nothing to show")


class Paused(Opened):
    def test_only_what_changed_is_rendered(self):
        _, view = self.open("overview", 64, 48)
        for i in range(5):
            self.views.tick(view.asked + 10 + i)
        self.assertEqual(self.renders, [])
        self.srv.handle({"cmd": "status"})
        self.assertFalse(view.dirty)
        self.srv.handle({"cmd": "update_object_pose", "name": "wall", "position": [3, 0, 0.5]})
        for i in range(5):
            self.views.tick(view.asked + 1 + i)
        self.assertEqual(len(self.renders), 1)

    def test_a_free_view_follows_the_mouse(self):
        _, view = self.open("orbit", 64, 48)
        moved = self.srv.handle({"cmd": "move_view", "name": "orbit", "position": [0, 5, 2], "look_at": [0, 0, 1]})
        self.assertEqual(moved["position"], [0.0, 5.0, 2.0])
        self.assertEqual(self.views.specs["orbit"]["position"], [5.0, 0.0, 2.0], "world.yaml's stays")
        self.views.tick(view.moved + v.DRAG_EVERY_S)
        self.assertEqual(len(self.renders), 1)
        spec = self.renders[0][0]
        self.assertEqual((spec["position"], spec["look_at"]), ([0.0, 5.0, 2.0], [0.0, 0.0, 1.0]))
        self.views.tick(view.moved + v.DRAG_EVERY_S + 1.0)
        self.assertEqual(len(self.renders), 1)  # it does not move any more

    def test_a_view_in_the_frame_of_what_moves_goes_along_and_the_mouse_moves_it_there(self):
        hinge = {"type": "hinge", "at": [-0.5, 0, 0]}
        door = {"position": [1, 0, 0], "group": {"leaf": {"box": [1, 0.1, 2], "position": [0.5, 0, 0], "joint": hinge}}}
        self.srv.handle({"cmd": "upsert_object", "name": "door", "spec": door})
        # in a frame on the leaf, as an opening in it is: turned the other way round
        frame = {"position": [0.25, 0, 0.5], "yaw": 180}
        peep = {"position": [0.25, 1, 0], "look_at": [0.25, 0, 0], "parent": "door/leaf", "frame": frame, "free": True}
        self.srv.handle({"cmd": "set_views", "views": {"peep": peep}})
        reply, view = self.open("peep", 64, 48)
        self.assertEqual(reply["camera"]["position"], [0.25, 1.0, 0.0])

        def seen() -> tuple[list[float], list[float]]:
            self.views.tick(view.asked + 1.0)
            spec = self.renders[-1][0]
            return tuple([round(x, 6) + 0.0 for x in spec[k]] for k in ("position", "look_at"))

        self.srv.handle({"cmd": "set_object_joint", "name": "door/leaf", "position": 90})
        self.assertEqual(seen(), ([2.0, 0.5, 0.5], [1.0, 0.5, 0.5]), "it opened with the door")
        there = {"position": [0.25, 2, -0.5], "look_at": [0.25, 0, -0.5]}
        moved = self.srv.handle({"cmd": "move_view", "name": "peep", **there})
        self.assertEqual((moved["position"], moved["moved"]), ([0.25, 2.0, -0.5], True), "in the frame it is in")
        self.assertEqual(seen(), ([3.0, 0.5, 0.0], [1.0, 0.5, 0.0]))

    def test_where_the_mouse_moved_it_is_kept_until_world_yaml_changes_it(self):
        self.open("orbit", 64, 48)
        move = {"cmd": "move_view", "name": "orbit", "position": [0, 5, 2], "look_at": [0, 0, 1]}
        self.srv.handle(move)
        self.srv.handle({"cmd": "close_view", "name": "orbit"})
        again = self.views.open_view("orbit", 64, 48)["camera"]
        self.assertEqual((again["position"], again["moved"]), ([0.0, 5.0, 2.0], True))
        changed = {**self.VIEWS, "orbit": {"position": [5, 0, 3], "free": True}}
        reply = self.srv.handle({"cmd": "set_views", "views": changed})
        now = reply["cameras"]["orbit"]
        self.assertEqual((now["position"], now["moved"]), ([5.0, 0.0, 3.0], False))
        self.srv.handle(move)
        self.assertFalse(self.srv.handle({"cmd": "move_view", "name": "orbit", "reset": True})["moved"])
        self.assertEqual(self.views.spec("orbit")["position"], [5.0, 0.0, 3.0])
        with self.assertRaisesRegex(ValueError, "not free"):
            self.srv.handle({**move, "name": "overview"})
        self.srv.handle({"cmd": "set_views", "views": {}})
        self.assertEqual(self.views.open, {}, "gone from world.yaml: closed")


class Running(Opened):
    paused = False

    def step(self, n=1, wall_s=0.0):
        """n steps, the views looked at after each, `wall_s` apart."""
        for _ in range(n):
            self.srv.step()
            self.now = getattr(self, "now", time.monotonic()) + wall_s
            self.views.tick(self.now)

    def test_a_camera_view_shows_the_very_images_its_sensor_takes(self):
        _, view = self.open("r1/front")
        self.step(100)  # one simulated second
        rate = self.srv.scene.instance("r1").sensor("front")["rate"]
        self.assertEqual((len(self.shown), len(self.renders)), (rate, rate))
        self.assertEqual(self.views.take_stats(1.0)["r1/front"]["sim_hz"], rate)
        self.assertEqual(view.shot, self.ros.msgs("/r1/front")[-1].header.stamp.nanosec % 10**9 or 10**9)

    def test_a_spectator_rides_on_the_cameras_grid(self):
        self.open("overview", 64, 48)
        grid = self.srv.render_grid
        self.views.pacer.fps = 2 * grid
        self.step(100)
        self.assertEqual(len(self.shown), 1 + 2 * grid)  # the first at once, then each slot of the grid

    def test_a_smoothed_view_moves_a_part_of_the_way(self):
        self.srv.handle({"cmd": "set_views", "views": {"chase": {**self.VIEWS["chase"], "smooth": 1.0}}})
        self.open("chase", 64, 48)
        self.srv.backend.set_command("r1", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.step(100)
        x = self.renders[-1][0]["position"][0]
        self.assertAlmostEqual(x, -2 + math.exp(-1), delta=0.05)  # behind a robot that has come 1 m

    def test_the_views_give_way_when_the_world_is_slow(self):
        self.views.pace(0.5, 1.0)
        self.assertEqual(self.views.pacer.fps, v.FPS_START, "no spectator is open: nothing to give way")
        self.open("overview", 64, 48)
        self.views._opened -= 10  # not just now
        for _ in range(10):
            self.views.pace(0.5, 1.0)
        self.assertEqual(self.views.pacer.fps, v.FPS_MIN)
        for _ in range(300):
            self.views.pace(1.0, 1.0)
        self.assertEqual(self.views.pacer.fps, v.FPS_MAX)

    def test_the_pacers_rate_is_kept_though_steps_are_coarse(self):
        _, view = self.open("overview", 64, 48)
        self.views.pacer.fps, view.dirty = 60.0, True
        rendered = sum(self.views._due(view, 1000 + i * 0.002, False, None) for i in range(1000))
        self.assertAlmostEqual(rendered, 120, delta=2)

    def test_the_moment_a_view_opens_says_nothing_of_the_rate_it_can_keep(self):
        self.open("overview", 64, 48)
        fps = self.views.pacer.fps
        self.views.pace(0.5, 1.0)
        self.assertEqual((self.views.pacer.fps, self.views.pacer.ceiling), (fps, None))
        self.views._opened -= 10
        self.views.pace(0.5, 1.0)
        self.assertLess(self.views.pacer.fps, fps)


class WaitingInLockstep(Opened):
    paused = False

    def test_a_scene_that_did_not_change_is_not_rendered_again(self):
        self.ros.nodes = {"/fw/ctl"}
        self.ros.hello("lockstep")
        _, view = self.open("overview", 64, 48)
        for i in range(20):
            self.views.tick(view.asked + 1 + i / 10)
        self.assertEqual(self.renders, [])
        self.srv.step()
        self.views.tick(view.asked + 1)
        self.assertEqual(len(self.renders), 1)


if __name__ == "__main__":
    unittest.main()
