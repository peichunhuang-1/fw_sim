"""Pictures and scans made beside the physics (core/renderer.py): what they show, when they go out, and what waits for
them."""

import os
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world.core.interfaces import CannotDraw
from fw_world.core.renderer import MOST

DT = 0.01
CAMERA = "  front: { kind: camera, frame: cam_link, rate: 50, width: 16, height: 12 }"
TOPIC = "/r1/front"


def no_gl(*_):
    raise CannotDraw("there is no OpenGL")


class Slow(harness.Beside):
    """Each picture takes as long as `gate` is closed."""

    def __init__(self):
        super().__init__()
        self.gate = threading.Event()
        self.gate.set()
        self.drawn = []  # (thread, the time asked for, that of the scene drawn, where r1 stood in it)

    def render_sensor(self, ns, name, entry, t_ns):
        assert self.gate.wait(10.0)
        state = self._render_state
        self.drawn.append((threading.get_ident(), t_ns, state.t_ns, state.robots["r1"].root_pose.position[0]))
        return super().render_sensor(ns, name, entry, t_ns)


class Beside(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        robots = {"r1": {"robot_yaml": harness.robot(folder.name, CAMERA)}}
        self.b = Slow()
        views = {"top": {"position": [0, 0, 9]}, "lost": {"follow": "r9"}}
        self.w, self.ros = harness.start(harness.world(physics_dt=DT, robots=robots, views=views), backend=self.b)
        self.addCleanup(self.w.close)
        self.addCleanup(self.b.gate.set)

    def steps(self, n):
        for _ in range(n):
            self.w.step()

    def order(self, *topics):
        return [t for t, _ in self.ros.log if t in topics]

    def in_a_thread(self, call):
        t = threading.Thread(target=call, daemon=True)
        t.start()
        return t

    def test_the_steps_go_on_while_a_picture_is_made_which_shows_what_was_there_then(self):
        self.b.set_command("r1", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.b.gate.clear()
        self.steps(8)  # a picture is due at every other one
        self.assertEqual((self.w.k, self.ros.msgs("/clock")[-1], self.ros.msgs(TOPIC)), (8, 80_000_000, []))
        self.b.gate.set()
        self.w.settle()
        stamps = [m.header.stamp.nanosec for m in self.ros.msgs(TOPIC)]
        self.assertEqual(stamps, [20_000_000, 40_000_000, 60_000_000, 80_000_000])
        for thread, asked, state, x in self.b.drawn:
            self.assertNotEqual(thread, threading.get_ident())
            self.assertEqual(state, asked)
            self.assertAlmostEqual(x, asked / 1e9)

    def test_only_so_many_wait_and_none_is_left_out(self):
        self.b.gate.clear()
        t = self.in_a_thread(lambda: self.steps(2 * (MOST + 4)))
        t.join(0.3)
        self.assertTrue(t.is_alive(), "it waits")
        self.assertEqual(self.w.k, 2 * (MOST + 2), "the one in the making, those that wait, and the one too many")
        self.b.gate.set()
        t.join(10.0)
        self.w.settle()
        self.assertEqual(len(self.ros.msgs(TOPIC)), MOST + 4)

    def test_in_lockstep_a_steps_pictures_are_out_before_its_clock(self):
        self.w.switch_mode("lockstep", "a test")
        self.steps(1)
        self.ros.log.clear()
        self.b.gate.clear()
        t = self.in_a_thread(lambda: self.steps(1))
        t.join(0.2)
        self.assertEqual(self.order(TOPIC, "/clock", "/fw_sim/step"), [], "the second step waits")
        self.b.gate.set()
        t.join(10.0)
        self.assertEqual(self.order(TOPIC, "/clock", "/fw_sim/step"), [TOPIC, "/clock", "/fw_sim/step"])
        self.assertEqual(self.ros.msgs("/fw_sim/step")[-1]["sent"][TOPIC], 1)

    def test_an_epochs_pictures_are_out_before_anybody_hears_of_its_end(self):
        self.b.gate.clear()
        self.steps(2)
        threading.Timer(0.1, self.b.gate.set).start()
        self.w.begin_reset()
        self.assertEqual(self.order(TOPIC, "/fw_sim/control"), [TOPIC, "/fw_sim/control"])
        self.w.start_epoch()
        self.assertEqual(self.w.sent(), {})

    def test_an_edit_waits_for_what_is_being_drawn(self):
        upsert, drawn = self.b.upsert_object, []
        self.b.upsert_object = lambda *args: (drawn.append(len(self.b.drawn)), upsert(*args))[1]
        self.b.gate.clear()
        self.steps(2)
        self.w.paused = True
        threading.Timer(0.1, self.b.gate.set).start()
        self.w.handle({"cmd": "upsert_object", "name": "box", "spec": {"box": [1, 1, 1], "position": [2, 0, 0.5]}})
        self.assertEqual((drawn, "box" in self.b.objects), ([1], True))

    def test_an_open_view_has_one_picture_in_the_making_and_holds_nobody_up(self):
        self.w.views.open_view(TOPIC[1:])
        self.w.paused = True
        self.b.gate.clear()
        drawn = len(self.b.drawn)
        t0 = time.monotonic()
        for i in range(5):
            self.w.views.mark_dirty()
            self.w.views.tick(t0 + i)
        self.assertLess(time.monotonic() - t0, 0.5)
        self.b.gate.set()
        self.w.settle()
        self.assertEqual(len(self.b.drawn) - drawn, 1)
        self.w.views.tick(t0 + 10)
        self.w.settle()
        self.assertEqual(len(self.b.drawn) - drawn, 2, "what changed meanwhile is shown next")

    def test_a_view_may_open_while_a_camera_shows_its_picture(self):
        views, showing, go = self.w.views, threading.Event(), threading.Event()
        views.open_view(TOPIC[1:])
        show = views._show_sensor
        views._show_sensor = lambda *args: (showing.set(), go.wait(10.0), show(*args))
        self.steps(2)
        self.assertTrue(showing.wait(10.0))
        views.open_view("lost")  # there is no r9 to look at, so it has no first picture to wait for
        go.set()
        self.w.settle()
        self.assertEqual(sorted(views.open), ["lost", TOPIC[1:]])

    def test_a_view_that_cannot_be_drawn_is_refused_and_the_world_goes_on(self):
        with mock.patch.object(self.b, "render_view", side_effect=OSError("no GL")), self.assertRaises(OSError):
            self.w.views.open_view("top")
        self.steps(4)
        self.w.settle()
        self.assertEqual((self.w.views.open, len(self.ros.msgs(TOPIC))), ({}, 2))

    def test_where_the_machine_cannot_draw_all_but_the_pictures_goes_on(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        eyes = f"{CAMERA}\n  scan: {{ kind: lidar, frame: cam_link, rate: 50, horizontal: {{ fov: 90, samples: 9 }} }}"
        robots = {"r1": {"robot_yaml": harness.robot(folder.name, eyes)}}
        b = Slow()
        w, ros = harness.start(
            harness.world(physics_dt=DT, robots=robots, views={"top": {"position": [0, 0, 9]}}), backend=b
        )
        self.addCleanup(w.close)
        w.switch_mode("lockstep", "a test")
        with mock.patch.multiple(b, render_view=no_gl, render_sensor=no_gl):
            for _ in range(4):
                w.step()
            self.assertEqual((w.k, len(ros.msgs(TOPIC)), len(ros.msgs("/r1/scan"))), (4, 0, 2))
            self.assertNotIn(TOPIC, w.sent(), "fw does not wait for a picture that never comes")
            with self.assertRaisesRegex(ValueError, "no OpenGL"):
                w.views.open_view("top")
            self.assertEqual((w.views.open, len(w.logs(level="warn"))), ({}, 1), w.logs(level="warn"))
        w.views.open_view("top")
        self.assertEqual(list(w.views.open), ["top"], "a view too large for the machine leaves the next its chance")

    def test_what_a_picture_dies_of_ends_the_world_too(self):
        self.b.render_sensor = lambda *_: 1 / 0
        self.steps(2)
        with self.assertRaises(ZeroDivisionError):
            self.w.settle()

    def test_the_loop_says_what_is_logged_beside_it(self):
        log = super(harness.Recorded, self.w).log
        self.w.scene.log = log
        self.in_a_thread(lambda: log("from beside", "warn")).join()
        self.assertEqual(self.w.events, [])
        self.w.log = log
        self.w.turn()
        self.assertIn("from beside", self.w.logs(level="warn")[0])


if __name__ == "__main__":
    unittest.main()
