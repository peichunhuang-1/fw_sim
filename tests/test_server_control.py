"""The world server (core/server.py) without ROS or a simulator: reset as a handshake with the fw boxes, the world taking
the mode of the launch that says hello, what lockstep waits for, what it refuses while running, and the control channel
(control.py) over a real socket."""

from __future__ import annotations

import contextlib
import io
import json
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Callable
from typing import Any
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world import protocol
from fw_world.control import ControlServer
from fw_world.core import server
from ros_stubs import message, serializer

WALL = {"wall": {"box": [0.2, 2, 1], "position": [2, 0, 0.5]}}
WORLD_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "world")


class ServerCase(unittest.TestCase):
    config: dict[str, Any] = {}

    def setUp(self):
        self.srv, self.ros = harness.start(harness.world(objects=WALL), **self.config)
        self.addCleanup(self.srv.close)
        self.ros.nodes = {"/fw/ctl"}
        self.resets = 0
        reset = self.srv.backend.reset

        def counted():
            self.resets += 1
            reset()

        self.srv.backend.reset = counted  # type: ignore[method-assign]

    def last(self, topic: str) -> Any:
        return self.ros.msgs(topic)[-1]

    def tick(self, now: float | None = None) -> None:
        """One look at whether lockstep may step."""
        self.srv._lockstep_tick(time.monotonic() if now is None else now)


class Reset(ServerCase):
    def test_waits_for_ready_then_starts_a_new_epoch_from_zero(self):
        s = self.srv
        self.ros.hello("realtime")
        self.assertEqual(list(s.participants.launches), ["L"])
        for _ in range(5):
            s.step()
        self.assertEqual((s.k, s.t_ns), (5, 50_000_000))

        st = s.handle({"cmd": "reset"})
        self.assertEqual((st["epoch"], st["resetting"]), (1, True))
        self.assertEqual(self.last("/fw_sim/control"), {"proto": protocol.PROTO, "op": "reset", "epoch": 1})
        s.handle({"cmd": "reset"})  # a second reset while one waits: the same epoch
        self.assertEqual(s.epoch, 1)

        s._poll_reset(time.monotonic())
        self.assertTrue(s.reset_wait.pending, "no ready yet")
        self.ros.say("status", "ready", epoch=0)  # of another epoch
        s._poll_reset(time.monotonic())
        self.assertTrue(s.reset_wait.pending)
        self.ros.say("status", "ready", epoch=1)
        s._poll_reset(time.monotonic())
        self.assertFalse(s.cmd_status({})["resetting"])
        self.assertEqual((s.k, s.t_ns, self.resets), (0, 0, 1))
        self.assertEqual(self.last("/fw_sim/control"), {"proto": protocol.PROTO, "op": "start", "epoch": 1})
        self.assertEqual(self.last("/clock"), 0)
        self.assertEqual(s.events[-1], {"event": "start", "epoch": 1})

    def test_starts_anyway_when_a_box_never_answers(self):
        self.ros.hello("realtime")
        self.srv.handle({"cmd": "reset"})
        self.srv._poll_reset(time.monotonic() + 60)
        self.assertFalse(self.srv.reset_wait.pending)
        self.assertIn("no ready from L/ctl", self.srv.logs(level="warn")[0])

    def test_start_is_in_the_log_before_it_is_announced(self):
        """A box acts on op start at once: whoever saw it start again and then reads the log finds the start there."""
        for mode in protocol.MODES:
            self.srv.mode = mode
            seen: list[str] = []
            self.ros.publish_control = lambda m, seen=seen: seen.append(
                m["op"] if self.srv.logs()[-1] == "start" else ""
            )
            self.srv.begin_reset()
            self.srv.start_epoch()
            self.assertEqual(seen[-1], "start", mode)

    def test_in_lockstep_it_says_what_was_sent(self):
        s = self.srv
        s.mode = "lockstep"
        for _ in range(3):
            s.step()
        s.begin_reset()
        said = self.last("/fw_sim/control")
        self.assertEqual((said["op"], said["epoch"]), ("reset", 1))
        self.assertEqual(said["sent"]["/r1/truth/base_link"], 3)
        self.assertEqual(said["sent"], {t: len(self.ros.msgs(t)) for t in said["sent"]})
        s.start_epoch()
        self.assertEqual(s.sent(), {}, "a new epoch counts from 0")


class Modes(ServerCase):
    """The world runs in the mode of the fw launch that connects, and as it was opened when none does."""

    def test_a_lockstep_hello_switches_the_world_and_steps_wait_for_it(self):
        s = self.srv
        self.ros.nodes = set()
        self.ros.hello("lockstep")  # an old hello: its node is gone from the graph
        self.assertEqual(s.mode, "realtime")
        self.ros.nodes = {"/fw/ctl", "/fw/other"}
        self.ros.hello("lockstep")
        self.assertEqual((s.mode, s.epoch), ("lockstep", 1))
        self.assertIn({"event": "mode", "mode": "lockstep"}, s.events)
        # a new epoch from step 0, announced by the first step message (not by "start")
        self.assertEqual(
            self.last("/fw_sim/step"),
            {"proto": protocol.PROTO, "op": "step", "epoch": 1, "k": 0, "t_ns": 0, "sent": {}},
        )
        self.assertEqual(self.ros.msgs("/fw_sim/control"), [])
        # another launch in realtime is refused, and does not switch the world back
        self.ros.hello("realtime", box="other", launch="M")
        self.assertEqual(s.mode, "lockstep")
        self.assertIn(("M", "other"), s.participants.refused)
        # step 1 waits for L's done
        self.tick()
        self.assertEqual(s.k, 0)
        self.ros.done(0, epoch=1)
        self.tick()
        self.assertEqual(s.k, 1)
        self.ros.hello("lockstep", op="bye")
        self.ros.hello("realtime", box="other", launch="M")
        self.assertEqual(s.mode, "realtime")

    def test_a_hello_that_is_refused_whatever_the_mode_changes_nothing(self):
        for opened, other in (protocol.MODES, reversed(protocol.MODES)):
            for wrong in ({"ns": "nobody"}, {"ros_distro": "jazzy"}):
                with self.subTest(opened=opened, **wrong):
                    s, ros = harness.start(harness.world(), mode=opened)
                    self.addCleanup(s.close)
                    ros.nodes = {"/fw/ctl"}
                    if opened == "realtime":  # lockstep stands at step 0 until a launch is there
                        s.step()
                    k = s.k
                    ros.hello(other, **wrong)
                    s.follow_launches()
                    self.assertEqual((s.mode, s.epoch, s.k, s._held), (opened, 0, k, []))
                    self.assertEqual(list(s.participants.refused), [("L", "ctl")])
                    ros.hello(other)
                    self.assertEqual((s.mode, list(s.participants.launches)), (other, ["L"]), "run again, right")

    def test_a_hello_whose_node_comes_into_the_graph_later_still_switches_it(self):
        s = self.srv
        self.ros.nodes = set()
        self.ros.hello("lockstep")
        now = time.monotonic()
        s._retry_held(now + 0.2)
        self.assertEqual(s.mode, "realtime")
        self.ros.nodes = {"/fw/ctl"}
        s._retry_held(now + 0.4)
        self.assertEqual((s.mode, list(s.participants.launches)), ("lockstep", ["L"]))
        s.mode = "realtime"
        self.ros.nodes = set()
        self.ros.hello("lockstep", launch="gone")
        s._retry_held(now + 60)
        self.assertEqual(s._held, [], "one that never comes is forgotten")

    def test_a_hello_during_a_reset_is_followed_after_it(self):
        s = self.srv
        s.handle({"cmd": "reset"})
        self.ros.hello("lockstep")  # before the loop's next turn
        self.assertEqual((s.mode, list(s.participants.refused)), ("realtime", [("L", "ctl")]))
        s._poll_reset(time.monotonic())
        s._retry_held(time.monotonic() + 1)
        self.assertEqual((s.mode, s.k, list(s.participants.launches)), ("lockstep", 0, ["L"]))
        self.assertEqual(s.participants.refused, {})

    def test_a_box_that_comes_during_a_reset_has_not_heard_of_it(self):
        """It is not waited for, and told of another one: lockstep would wait without end for a box that counts from the
        epoch before."""
        for mode in protocol.MODES:
            s = self.srv
            self.ros.hello(mode)
            s.handle({"cmd": "reset"})
            self.ros.hello(mode, launch="M")  # L was killed, and M run at once
            epoch = s.epoch
            s._poll_reset(time.monotonic())
            self.assertEqual((s.reset_wait.pending, s.k), (False, 0), mode)
            s.follow_launches()
            self.assertEqual((s.reset_wait.pending, s.epoch), (True, epoch + 1), mode)
            s._poll_reset(time.monotonic())
            self.assertTrue(s.reset_wait.pending, "it is waited for now")
            self.ros.say("status", "ready", launch="M", epoch=s.epoch)
            s._poll_reset(time.monotonic())
            s.follow_launches()
            self.assertEqual((s.reset_wait.pending, s.mode), (False, mode))
            self.ros.hello(mode, launch="M", op="bye")

    def test_a_box_refused_for_another_launch_is_taken_once_that_is_gone(self):
        """A realtime launch was killed and one in lockstep is run at once: until the new ctl says hello, the old one is
        in the way of the new other."""
        s = self.srv
        self.ros.nodes = {"/fw/ctl", "/fw/other"}
        boxes = {"boxes": ["ctl", "other"]}
        self.ros.hello("realtime", **boxes)
        self.ros.hello("lockstep", box="other", launch="M", **boxes)
        self.assertEqual((s.mode, list(s.participants.refused)), ("realtime", [("M", "other")]))
        s._retry_held(time.monotonic() + 1)
        self.assertEqual(list(s.participants.refused), [("M", "other")], "L is still there")
        self.ros.hello("lockstep", launch="M", **boxes)
        self.assertEqual((s.mode, s.participants.launches["M"].missing), ("lockstep", {"other"}))
        s._retry_held(time.monotonic() + 2)
        self.assertEqual((s.participants.launches["M"].missing, s.participants.refused, s._held), (set(), {}, []))

    def test_what_a_killed_launch_said_does_not_come_back(self):
        s = self.srv
        self.ros.nodes = set()
        self.ros.hello("lockstep", launch="old")  # killed before its node was in the graph
        self.ros.nodes = {"/fw/ctl"}
        self.ros.hello("lockstep")  # run again: a node of the same name
        s._retry_held(time.monotonic() + 1)
        self.assertEqual(list(s.participants.launches), ["L"], "and it does not take the new launch's place")

    def test_once_its_lockstep_launch_ended_it_goes_on_in_realtime(self):
        s = self.srv
        self.ros.hello("lockstep")
        self.assertEqual(s.waiting_for(), [])  # the step has only just been published
        s.gate.waited_since -= 2
        self.assertEqual(s.waiting_for(), ["ctl (step 0 not done)"])
        s.k, s.t_ns, epoch = 500, 5_000_000_000, s.epoch
        s.handle({"cmd": "pause"})
        self.assertEqual(s.waiting_for(), [])  # stands still because it is paused
        self.ros.hello("lockstep", op="bye")
        s.follow_launches()
        self.assertEqual((s.mode, s.epoch, s.k, s.paused), ("realtime", epoch, 500, True))  # from where it stood
        self.assertEqual(self.last("/fw_sim/world")["mode"], "realtime")
        self.assertIn({"event": "mode", "mode": "realtime"}, s.events)

    def test_a_launch_run_again_starts_from_step_0_however_soon_it_comes(self):
        """In the same look at ROS as the bye of the one before, or right after it, it may have read of the epoch that
        had not ended yet: it is told of a reset. A launch that comes later has not."""
        s = self.srv
        self.ros.hello("lockstep", launch="L0")
        for n, (same_look, later, told) in enumerate([(True, 0, True), (False, 0, True), (False, 60, False)]):
            with self.subTest(same_look=same_look, later=later):
                s.k, s.t_ns, epoch = 500, 5_000_000_000, s.epoch
                del self.ros.log[:]
                self.ros.hello("lockstep", op="bye", launch=f"L{n}")
                if not same_look:
                    s.follow_launches()
                    self.assertEqual(s.mode, "realtime")
                s._epoch_ended -= later
                self.ros.hello("lockstep", launch=f"L{n + 1}")
                s.follow_launches()
                self.assertEqual([m["op"] for m in self.ros.msgs("/fw_sim/control")], ["reset"] if told else [])
                self.ros.say("status", "ready", launch=f"L{n + 1}", epoch=s.epoch)
                s._poll_reset(time.monotonic())
                self.assertEqual((s.mode, s.epoch > epoch, s.k), ("lockstep", True, 0))
                s.follow_launches()
                self.assertFalse(s.reset_wait.pending)  # it has started over: not once more

    def test_a_launch_run_again_after_a_kill_starts_from_step_0(self):
        s = self.srv
        self.ros.hello("lockstep")
        s.k, epoch = 500, s.epoch
        self.ros.hello("lockstep", launch="M")  # no bye from L, and its node name is in the graph again
        s.follow_launches()
        self.assertEqual(set(s.participants.launches), {"M"})
        self.assertEqual(
            self.last("/fw_sim/control"), {"proto": protocol.PROTO, "op": "reset", "epoch": epoch + 1, "sent": {}}
        )
        self.ros.say("status", "ready", launch="M", epoch=epoch + 1)
        s._poll_reset(time.monotonic())
        self.assertEqual((s.epoch, s.k), (epoch + 1, 0))
        s.follow_launches()
        self.assertFalse(s.reset_wait.pending)

    def test_a_launch_whose_box_comes_after_the_killed_one_was_dropped_starts_from_step_0(self):
        """L was killed; M's ctl came while L's other box still counted, and M's other box once that was dropped."""
        s = self.srv
        self.ros.nodes = {"/fw/ctl", "/fw/other"}
        boxes = {"boxes": ["ctl", "other"]}
        for box in boxes["boxes"]:
            self.ros.hello("lockstep", box=box, **boxes)
        s.k, epoch = 500, s.epoch
        self.ros.nodes = {"/fw/ctl"}
        self.ros.hello("lockstep", launch="M", **boxes)
        s._prune(time.monotonic() + 60)
        self.ros.hello("lockstep", box="other", launch="M", **boxes)
        s.follow_launches()
        self.assertEqual((s.reset_wait.pending, s.epoch), (True, epoch + 1))

    def test_the_loop_runs_on_after_the_launch(self):
        s = self.srv
        self.ros.hello("lockstep")
        self.ros.hello("lockstep", op="bye")
        end = time.monotonic() + 10
        s.control.poll = lambda _h: setattr(s, "quit", s.k >= 5 or time.monotonic() > end)  # type: ignore
        s.run()
        self.assertGreaterEqual(s.k, 5)


class Ending(unittest.TestCase):
    """A SIGTERM (docker stop) ends the process as `quit` does: well, and without a word."""

    def world(self, *args: str) -> subprocess.Popen[str]:
        spec = {"fw_world": 1, "robots": {"r1": {"robot_yaml": harness.ROVER}}}
        env = {**os.environ, "PYTHONPATH": WORLD_DIR, server.WORLD_ENV: json.dumps(spec)}
        p = subprocess.Popen(
            [sys.executable, "-u", *args], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
        )
        self.addCleanup(p.communicate)
        self.addCleanup(p.kill)
        return p

    def test_a_world_that_runs(self):
        p = self.world("-m", "fw_world", "--backend", "mock", "--no-ros", "--port", "0")
        assert p.stdout is not None
        self.assertTrue(any(" up: " in line for line in p.stdout))
        p.terminate()
        self.assertEqual((p.communicate(timeout=10)[0], p.returncode), ("", 0))

    def test_a_world_nobody_is_connected_to(self):
        """It ends well by itself, but not while somebody is connected, however silent."""
        p = self.world("-m", "fw_world", "--backend", "mock", "--no-ros", "--port", "0", "--alone-limit", "2")
        assert p.stdout is not None
        self.assertTrue(any(" up: " in line for line in p.stdout))
        out = p.communicate(timeout=15)[0]
        self.assertIn("nobody has been connected for 2 s: the world ends", out)
        self.assertEqual(p.returncode, 0)

    def test_a_world_that_is_being_made(self):
        p = self.world(
            "-c",
            "import os, signal, time; from fw_world import __main__; from fw_world.backends import mock\n"
            "mock.run = lambda *_: (os.kill(os.getpid(), signal.SIGTERM), time.sleep(10))\n"
            "__main__.main(['--backend', 'mock'])",
        )
        self.assertEqual((p.communicate(timeout=10)[0], p.returncode), ("", 0))


class Alone(ServerCase):
    """--alone-limit: the world ends once no window has been connected for so long."""

    config = {"alone_limit": 30.0}

    def look(self, alone: bool, at: float) -> bool:
        with mock.patch.object(ControlServer, "alone", alone):
            self.srv._end_alone(at)
        return self.srv.quit

    def test_ends_after_the_limit_from_when_the_last_one_left(self):
        self.assertFalse(self.look(True, 0.0), "just opened: a window has as long to connect")
        self.assertFalse(self.look(False, 25.0))
        self.assertFalse(self.look(False, 9000.0), "a window whose link is down for hours is still connected")
        self.assertFalse(self.look(True, 9001.0))
        self.assertFalse(self.look(True, 9030.0))
        self.assertTrue(self.look(True, 9031.0))

    def test_a_window_that_reloads_is_back_in_time(self):
        self.look(True, 0.0)
        self.look(False, 20.0)
        self.assertFalse(self.look(True, 40.0))
        self.assertFalse(self.look(True, 69.0))

    def test_told_to_run_on_it_never_ends(self):
        self.assertEqual(self.srv.handle({"cmd": "set_alone_limit", "seconds": 0}), {"alone_limit": 0.0})
        self.look(True, 0.0)
        self.assertFalse(self.look(True, 1e9))
        for bad in (-1, "30", None, True, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.srv.handle({"cmd": "set_alone_limit", "seconds": bad})
        self.assertEqual(self.srv.cmd_status({})["alone_limit"], 0.0)


class OpenedInLockstep(ServerCase):
    config = {"mode": "lockstep"}

    def test_each_launch_starts_from_step_0(self):
        s = self.srv
        self.ros.hello("lockstep")
        self.ros.done(0, epoch=0)
        self.tick()
        self.assertEqual(s.k, 1)
        self.ros.hello("lockstep", op="bye")
        s.follow_launches()
        self.assertEqual((s.mode, s.k, s.epoch), ("lockstep", 0, 1))
        self.assertEqual(s.waiting_for(), ["an fw launch"])
        self.ros.hello("lockstep", launch="M")  # at once: it may count from epoch 0, and is told of another
        s.follow_launches()
        self.assertEqual((self.last("/fw_sim/control")["op"], s.epoch), ("reset", 2))


class Lockstep(ServerCase):
    def setUp(self):
        super().setUp()
        self.ros.nodes = {"/fw/ctl", "/fw/io", "/fw/log"}
        self.ros.hello("lockstep")

    def test_the_step_comes_after_its_data_and_its_clock(self):
        s = self.srv
        self.ros.log.clear()
        self.ros.done(0, epoch=1)
        self.tick()
        topics = [t for t, _ in self.ros.log]
        self.assertEqual(topics[-2:], ["/clock", "/fw_sim/step"])
        self.assertIn("/r1/truth/base_link", topics[:-2])
        self.assertEqual(self.last("/fw_sim/step")["sent"], dict.fromkeys(topics[:-2], 1))
        self.assertEqual((s.k, self.last("/clock")), (1, 10_000_000))

    def test_a_missing_box_is_waited_for_without_end(self):
        s = self.srv
        self.ros.hello("lockstep", boxes=["ctl", "io"])
        self.ros.done(0, epoch=1)
        self.tick(time.monotonic() + 1000)
        self.assertEqual(s.k, 0)
        self.assertEqual(s.waiting_for(), ["io (no hello yet)"])
        self.ros.hello("lockstep", box="io", boxes=["ctl", "io"])
        self.ros.done(0, epoch=1, box="io")
        self.tick()
        self.assertEqual(s.k, 1)

    def test_waiting_names_the_box_that_ended_while_the_others_go_on(self):
        s = self.srv
        for box in ("ctl", "io"):
            self.ros.hello("lockstep", box=box, boxes=["ctl", "io", "log"])
        self.ros.hello("lockstep", op="bye")
        self.assertEqual(s.waiting_for(), ["ctl (it has ended)", "log (no hello yet)"])
        self.assertEqual(s.mode, "lockstep")  # io still takes part

    def test_step_1_waits_until_dds_matched_the_boxes_subscriptions(self):
        s, topic = self.srv, "/r1/truth/base_link"
        self.ros.publishers[topic].matched = 0
        self.ros.done(0, epoch=1, ins=[topic])
        now = time.monotonic()
        self.tick(now)
        self.assertEqual(s.k, 0, "what it published now would be lost")
        self.ros.publishers[topic].matched = 1
        self.ros.subscribers[topic] = 2  # the ROS graph shows another one
        self.tick(now + 0.1)
        self.assertEqual(s.k, 0)
        self.ros.publishers[topic].matched = 2
        self.tick(now + 0.2)
        self.assertEqual(s.k, 1)
        self.ros.publishers[topic].matched = 0  # a later step does not wait for it
        self.ros.done(1, epoch=1)
        self.tick(now + 0.3)
        self.assertEqual(s.k, 2)

    def test_unmatched_is_given_up_after_the_timeout_and_said(self):
        s = self.srv
        self.ros.publishers["/r1/truth/base_link"].matched = 0
        self.ros.done(0, epoch=1, ins=["/r1/truth/base_link"])
        now = time.monotonic()
        self.tick(now)
        self.tick(now + s.cfg.step_timeout + 1)
        self.assertEqual(s.k, 1)
        self.assertIn("/r1/truth/base_link: 0 of 1", s.logs(level="warn")[-1])

    def test_commands_sent_must_have_arrived(self):
        s = self.srv
        self.ros.done(0, epoch=1, cmds={"/r1/wheels/cmd": 1})
        self.tick()
        self.assertEqual(s.k, 0)
        self.ros.subscriptions["/r1/wheels/cmd"](message("sensor_msgs/JointState", name=["fl"], velocity=[2.0]))
        self.tick()
        self.assertEqual(s.k, 1)
        self.assertEqual(s.backend.joint_state("r1", ["fl"])[1], [2.0])


class Order(ServerCase):
    """What a step publishes, one after the other: the tenth, at which the rover's camera and lidar are due too."""

    def topics(self, mode: str) -> list[str]:
        self.srv.switch_mode(mode, "a test")
        while self.srv.k % 10 != 9:
            self.srv.step()
        self.ros.log.clear()
        self.srv.step()
        return [t for t, _ in self.ros.log]

    SEEN = ["/r1/front/camera_info", "/r1/front", "/r1/lidar"]

    def test_in_realtime_the_clock_does_not_wait_for_pictures_and_scans(self):
        topics = self.topics("realtime")
        self.assertEqual(topics[-4:], ["/clock", *self.SEEN])
        self.assertIn("/r1/joints", topics[:-4])

    def test_in_lockstep_all_the_data_comes_before_the_clock(self):
        self.assertEqual(self.topics("lockstep")[-5:], [*self.SEEN, "/clock", "/fw_sim/step"])


class QuietSteps(unittest.TestCase):
    """Lockstep passes the steps at which there is nothing for fw: no data, and no box with something to do. The joints
    are due at every fifth step of 10 ms."""

    def world(self, truth: str = "[]", rate: int = 20, more: str = "") -> None:
        """`more`: a sensor beside the joints."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        wheels = "joints: [fl, fr, rl, rr]"
        path = harness.robot(
            folder.name,
            f"  joints: {{ kind: joint_state, {wheels}, rate: {rate} }}\n{more}",
            f"wheels: {{ kind: joint_velocity, {wheels} }}",
            truth,
        )
        self.srv, self.ros = harness.start(harness.world(robots={"r1": {"robot_yaml": path}}), mode="lockstep")
        self.addCleanup(self.srv.close)
        one_a_turn = mock.patch.object(server, "BURST_S", 0.0)
        one_a_turn.start()
        self.addCleanup(one_a_turn.stop)
        self.ros.nodes = {"/fw/ctl"}
        self.srv.open()
        self.ros.hello("lockstep")

    def told(self, until: int, answer: Callable[[int], dict[str, Any]]) -> list[int]:
        """The steps a box is told of until the world is at step `until`: it answers each with `answer(t_ns)`."""
        steps: list[int] = []
        while self.srv.k < until:
            step = self.ros.msgs("/fw_sim/step")[-1]
            if step["k"] not in steps[-1:]:
                steps.append(step["k"])
                self.ros.done(step["k"], step["epoch"], **answer(step["t_ns"]))
            self.srv.turn()
        return steps

    def test_a_box_without_anything_to_do_hears_of_those_with_data(self):
        self.world()
        self.assertEqual(self.told(16, lambda _t: {"next_ns": None}), [0, 1, 5, 10, 15])
        self.assertEqual(self.ros.msgs("/clock"), [0, 10_000_000, 50_000_000, 100_000_000, 150_000_000])
        self.assertEqual(
            [m["sent"] for m in self.ros.msgs("/fw_sim/step")], [{}, {}] + [{"/r1/joints": n} for n in (1, 2, 3)]
        )

    def test_and_of_the_first_step_after_0_from_which_its_periods_count(self):
        self.world(rate=1)
        self.assertEqual(self.told(7, lambda t: {"next_ns": t + 50_000_000 if t else None}), [0, 1, 6])
        self.srv.begin_reset()
        self.srv.reset_wait.on_ready({"op": "ready", "launch": "L", "box": "ctl", "epoch": self.srv.epoch})
        while self.srv.reset_wait.pending:
            self.srv.turn()
        self.assertEqual(self.told(7, lambda t: {"next_ns": t + 50_000_000 if t else None}), [0, 1, 6])

    def test_and_of_those_at_which_it_has_something_to_do(self):
        self.world()
        every_30_ms = [k for k in range(16) if k == 1 or k % 3 == 0 or k % 5 == 0]
        self.assertEqual(self.told(16, lambda t: {"next_ns": (t // 30_000_000 + 1) * 30_000_000}), every_30_ms)

    def test_what_is_due_between_two_steps_is_done_at_the_later_one(self):
        self.world(rate=1)
        self.assertEqual(self.told(6, lambda t: {"next_ns": 35_000_000 if t < 35_000_000 else None})[:4], [0, 1, 3, 4])

    def test_in_realtime_every_step_has_its_clock(self):
        self.world()
        self.srv.switch_mode("realtime", "a test")
        self.ros.log.clear()
        for _ in range(4):
            self.srv.step()
        self.assertEqual(self.ros.log, [("/clock", k * 10_000_000) for k in (1, 2, 3, 4)])

    def test_a_box_that_does_not_say_when_hears_of_every_step(self):
        self.world()
        self.assertEqual(self.told(6, lambda _t: {}), [0, 1, 2, 3, 4, 5])

    def test_it_hears_of_one_every_tenth_of_a_second_at_least(self):
        self.world(rate=1)
        self.assertEqual(self.told(35, lambda _t: {"next_ns": None}), [0, 1, 11, 21, 31])

    def test_it_takes_them_without_looking_up_for_a_while(self):
        self.world(rate=1)
        self.told(2, lambda _t: {"next_ns": None})
        with mock.patch.object(server, "BURST_S", 10.0):
            self.srv.turn()
        self.assertEqual((self.srv.k, self.ros.msgs("/fw_sim/step")[-1]["k"]), (11, 1))
        self.assertEqual(self.told(12, lambda _t: {"next_ns": None}), [1, 11])

    def test_the_truth_is_data_while_somebody_listens(self):
        self.world(truth="[base_link]")
        self.assertEqual(self.told(3, lambda _t: {"next_ns": None}), [0, 1, 2])
        self.ros.publishers["/r1/truth/base_link"].matched = 0
        self.assertEqual(self.told(11, lambda _t: {"next_ns": None}), [3, 5, 10])
        self.assertEqual(self.ros.msgs("/fw_sim/step")[-1]["sent"], {"/r1/joints": 2, "/r1/truth/base_link": 3})

    def test_it_names_the_sensors_without_a_rate_when_they_alone_keep_it_from_quiet_steps(self):
        imu, camera = (
            "imu: { kind: imu, frame: base_link",
            "front: { kind: camera, frame: cam_link, width: 8, height: 6",
        )
        for what, sensor, joints_hz, period_ms, unrated in (
            ("the box needs one step in five", imu, 20, 50, ["r1/imu"]),
            ("a picture is two messages", camera, 20, 50, ["r1/front"]),
            ("the box needs every step itself", imu, 20, 10, []),
            ("the box needs every other step", imu, 20, 20, ["r1/imu"]),
            ("the joints leave one step in four: little to gain", imu, 75, 50, []),
            ("the joints have data at every step too", imu, 100, 50, []),
            ("it has a rate", f"{imu}, rate: 20", 20, 50, []),
        ):
            with self.subTest(what):
                self.world(rate=joints_hz, more=f"  {sensor} }}")
                period = period_ms * 1_000_000
                for until in (20, 40):
                    self.told(until, lambda t, period=period: {"next_ns": (t // period + 1) * period})
                    self.a_second_later()
                    tick = [e for e in self.srv.events if e["event"] == "tick"][-1]
                    self.assertEqual((tick["unrated"], self.srv.cmd_status({})["unrated"]), (unrated, unrated))
                said = [line for line in self.srv.logs() if line.startswith("lockstep waits for fw at every step for")]
                self.assertEqual(
                    [f"the data of {', '.join(unrated)}: " in line for line in said], [True] * len(unrated)
                )
        self.world(more=f"  {imu} }}")
        self.told(20, lambda _t: {"next_ns": None})
        self.a_second_later()
        self.srv.switch_mode("realtime", "a test")
        self.srv.step()
        self.a_second_later()
        self.assertEqual(self.srv.unrated, [], "realtime waits for nobody")

    def a_second_later(self) -> None:
        now = time.monotonic()
        self.srv._window = (now - 1.0, self.srv.k)
        self.srv._measure(now)

    def test_a_box_that_comes_finds_the_world_standing_at_the_last_step_it_told_of(self):
        self.world()
        self.told(3, lambda _t: {"next_ns": None})
        self.srv.gate.waited_since -= 10.0
        self.assertEqual((self.srv.k, self.ros.msgs("/fw_sim/step")[-1]["k"], self.srv.waiting_for()), (3, 1, []))
        self.ros.hello("lockstep", launch="M", box="other")
        for _ in range(3):
            self.srv.turn()
        self.assertEqual((self.srv.k, self.ros.msgs("/fw_sim/step")[-1]["k"]), (3, 3))

    def test_the_data_is_the_same_as_when_it_hears_of_every_step(self):
        """The box reads the joints and commands the wheels every 30 ms."""

        def run(quiet: bool) -> tuple[list[int], list[tuple[str, bytes]]]:
            self.world()
            sent = 0

            def answer(t_ns: int) -> dict[str, Any]:
                nonlocal sent
                if t_ns % 30_000_000 == 0:
                    read = self.ros.msgs("/r1/joints")
                    speed = math.sin(t_ns / 1e8) + (read[-1].position[0] if read else 1.0)
                    self.ros.subscriptions["/r1/wheels/cmd"](
                        message("sensor_msgs/JointState", name=["fl", "rr"], velocity=[speed, -speed])
                    )
                    sent += 1
                after = (t_ns // 30_000_000 + 1) * 30_000_000 if quiet else t_ns + 10_000_000
                return {"next_ns": after, "cmds": {"/r1/wheels/cmd": sent}}

            steps = self.told(300, answer)
            return steps, [(t, serializer()(m)) for t, m in self.ros.log if t == "/r1/joints"]

        (some, data), (every, same) = run(True), run(False)
        self.assertEqual((len(every), len(data)), (300, 60))
        self.assertLess(len(some), 150)
        self.assertEqual(data, same)
        self.assertGreater(len({m for _, m in data}), 50, "it moved")


class CommandsIn(ServerCase):
    def tell(self, **fields: Any) -> None:
        self.ros.subscriptions["/r1/wheels/cmd"](message("sensor_msgs/JointState", **fields))

    def speeds(self) -> list[float]:
        return self.srv.backend.joint_state("r1", ["fl", "fr", "rl", "rr"])[1]

    def test_joints_not_named_hold_what_they_were_told(self):
        self.tell(name=["fl", "fr", "rl", "rr"], velocity=[1.0, 2.0, 3.0, 4.0])
        self.tell(name=["fr"], velocity=[-2.0])
        self.assertEqual(self.speeds(), [1.0, -2.0, 3.0, 4.0])
        self.assertEqual(self.srv.received(), {"/r1/wheels/cmd": 2})

    def test_what_is_not_a_command_is_ignored_and_said_once(self):
        for _ in range(3):
            self.tell(name=["fl", "elbow"], velocity=[1.0, 5.0])
            self.tell(name=["fr"], velocity=[math.nan])
            twist = message("geometry_msgs/Twist")
            twist.linear.x = math.inf
            self.ros.subscriptions["/r1/base/cmd"](twist)
        self.assertEqual(self.speeds(), [1.0, 0.0, 0.0, 0.0])
        self.srv.step()
        self.assertTrue(math.isfinite(float(self.srv.backend.link_pose("r1")[0][0])))
        warned = self.srv.logs(level="warn")
        self.assertEqual(len(warned), 3)
        self.assertIn("'elbow' is not one of", warned[0])


class Control(ServerCase):
    def test_garbage_messages_are_logged_not_fatal(self):
        s = self.srv
        for f in (s.on_hello, s.on_status, s.on_done):
            f("not json")
            f(json.dumps({"proto": 99, "op": "hello"}))
        self.assertEqual(len(s.logs()), 6)
        self.assertTrue(any("proto 99" in t for t in s.logs()))

    def test_changes_only_while_paused(self):
        s = self.srv
        edit = {"cmd": "upsert_object", "name": "b", "spec": {"box": [1, 1, 1], "position": [0, 3, 0.5]}}
        with self.assertRaisesRegex(ValueError, "pause it first"):
            s.handle(edit)
        s.handle({"cmd": "pause"})
        s.handle(edit)
        self.assertIn("b", s.cmd_status({})["objects"])
        s.handle({"cmd": "remove_object", "name": "b"})
        self.assertNotIn("b", s.cmd_status({})["objects"])
        s.handle({"cmd": "remove_instance", "ns": "r1"})
        self.assertEqual(s.scene.namespaces(), set())
        with self.assertRaisesRegex(ValueError, "unknown command"):
            s.handle({"cmd": "fly"})
        self.assertFalse(s.handle({"cmd": "resume"})["paused"])

    def test_a_robot_added_and_removed_takes_its_topics_along(self):
        s = self.srv
        s.handle({"cmd": "pause"})
        before = dict(self.ros.publishers)
        s.handle({"cmd": "add_instance", "robot_yaml": harness.ROVER, "position": [0, 2, 0]})
        self.assertIn("/r2/truth/base_link", self.ros.publishers)
        self.assertIn("/r2/wheels/cmd", self.ros.subscriptions)
        self.assertEqual({t: self.ros.publishers[t] for t in before}, before, "r1's were not made again")
        self.assertEqual([i["ns"] for i in self.last("/fw_sim/world")["instances"]], ["r1", "r2"])
        s.handle({"cmd": "remove_instance", "ns": "r2"})
        self.assertEqual(self.ros.publishers, before)
        self.assertNotIn("/r2/wheels/cmd", self.ros.subscriptions)

    def test_a_launch_whose_robot_is_removed_is_refused(self):
        s = self.srv
        self.ros.hello("realtime")
        s.handle({"cmd": "pause"})
        s.handle({"cmd": "remove_instance", "ns": "r1"})
        self.assertEqual((s.participants.launches, list(s.participants.refused)), ({}, [("L", "ctl")]))

    def test_a_missing_field_is_named(self):
        self.srv.handle({"cmd": "pause"})
        for cmd, field in (("remove_object", "name"), ("open_view", "name"), ("add_instance", "robot_yaml")):
            with self.assertRaisesRegex(ValueError, f"{cmd}: missing required field '{field}'"):
                self.srv.handle({"cmd": cmd})

    def test_every_command_of_the_spec_is_there(self):
        with open(os.path.join(harness.HERE, "..", "spec", "control-protocol-v2.md")) as f:
            table = f.read().split("## Commands")[1].split("\n## ")[0]
        commands = [
            c
            for line in table.splitlines()
            if line.startswith("| `")
            for c in re.findall(r"`(\w+)`", line.split("|")[1])
        ]
        self.assertGreater(len(commands), 15)
        for cmd in commands:
            self.assertTrue(hasattr(self.srv, f"cmd_{cmd}") or cmd == "inspect", cmd)

    def test_the_real_time_factor_is_told_once_a_second(self):
        s = self.srv
        t0 = time.monotonic()
        s._window = (t0, 0)
        for _ in range(50):
            s.step()
        s._measure(t0 + 0.5)
        self.assertFalse(any(e.get("event") == "tick" for e in s.events))
        s._measure(t0 + 1.0)
        tick = next(e for e in s.events if e.get("event") == "tick")
        self.assertEqual((tick["k"], tick["rtf"]), (50, 0.5))  # 0.5 s simulated in 1 s
        self.assertGreater(s.cmd_status({})["step_ms"], 0.0)


class Pace(ServerCase):
    def test_realtime_keeps_to_the_wall_clock(self):
        s, started = self.srv, time.monotonic()
        s.control.poll = lambda _h: setattr(s, "quit", time.monotonic() - started > 0.5)  # type: ignore
        s.run()
        self.assertAlmostEqual(s.k, 50, delta=5)

    def test_it_says_how_late_the_latest_step_of_a_second_began(self):
        s, now = self.srv, time.monotonic()
        for late in (0.0, 0.02, 0.005):
            s._next_wall = now - late
            s._realtime_step(now)
        s._window = (now, 0)
        s._measure(now + 1.0)
        tick = next(e for e in s.events if e.get("event") == "tick")
        self.assertEqual((tick["late_ms"], s.cmd_status({})["late_ms"]), (20.0, 20.0))
        s._next_wall = time.monotonic() + 0.01
        s._realtime_step(time.monotonic())  # it waits for its time
        s._measure(now + 2.0)
        self.assertLess(s.cmd_status({})["late_ms"], 5.0)


class ControlChannelTest(unittest.TestCase):
    """JSON lines over TCP: replies carry the request's id; a refusal is ok: false with its reason."""

    def setUp(self):
        self.srv = ControlServer()
        self.port = self.srv.listen("127.0.0.1", 0)
        self.addCleanup(self.srv.close)

    def connect(self) -> socket.socket:
        c = socket.create_connection(("127.0.0.1", self.port))
        self.addCleanup(c.close)
        c.setblocking(False)
        return c

    def handle(self, req):
        if req.get("cmd") == "refuse":
            raise ValueError("not now")
        if req.get("cmd") == "crash":
            raise KeyError("bug")
        return {"echo": "x" * req["size"] if "size" in req else req.get("x")}

    def exchange(self, conn: socket.socket, want: int) -> list[dict[str, Any]]:
        buf = b""
        deadline = time.monotonic() + 5
        while buf.count(b"\n") < want and time.monotonic() < deadline:
            self.srv.poll(self.handle)
            try:
                buf += conn.recv(1 << 20)
            except BlockingIOError:
                time.sleep(0.001)
        return [json.loads(line) for line in buf.splitlines() if line.strip()]

    def test_requests_replies_errors_and_broadcast(self):
        c = self.connect()
        # two requests in one packet, one split across packets
        c.sendall(b'{"id": 1, "x": "a"}\n{"id": 2, "cmd": "refuse"}\n{"id": 3, ')
        got = self.exchange(c, 2)
        c.sendall(b'"cmd": "crash"}\nnot json\n[1, 2]\n')
        with contextlib.redirect_stderr(io.StringIO()):  # a bug's traceback is printed for the log
            got += self.exchange(c, 3)
        self.assertEqual(
            got,
            [
                {"id": 1, "ok": True, "echo": "a"},
                {"id": 2, "ok": False, "error": "not now"},
                {"id": 3, "ok": False, "error": "'bug'"},
                {"ok": False, "error": "not JSON"},
                {"ok": False, "error": "request must be a JSON object"},
            ],
        )
        self.srv.broadcast({"event": "log", "text": "hi"})
        self.assertEqual(self.exchange(c, 1), [{"event": "log", "text": "hi"}])

    def test_a_client_that_leaves_is_forgotten_and_the_others_go_on(self):
        gone, stays = self.connect(), self.connect()
        self.srv.poll(self.handle)
        self.srv.poll(self.handle)
        gone.close()
        for _ in range(3):
            self.srv.poll(self.handle)
            self.srv.broadcast({"event": "tick"})
        self.assertEqual(len(self.exchange(stays, 3)), 3)
        self.assertEqual(len(self.srv._clients), 1)

    def test_a_reply_larger_than_the_sockets_buffer_arrives_whole(self):
        c = self.connect()
        c.sendall(b'{"id": 1, "size": 8000000}\n{"id": 2, "x": "after"}\n')
        big, after = self.exchange(c, 2)
        self.assertEqual((len(big["echo"]), after["echo"]), (8_000_000, "after"))

    def test_a_client_that_reads_nothing_does_not_hold_the_world_up(self):
        self.connect()
        self.srv.poll(self.handle)
        t0 = time.monotonic()
        for _ in range(40):
            self.srv.broadcast({"event": "log", "text": "x" * 1_000_000})
        self.assertLess(time.monotonic() - t0, 2.0)
        self.assertEqual(self.srv._clients, [], "dropped once it left too much unread")


if __name__ == "__main__":
    unittest.main()
