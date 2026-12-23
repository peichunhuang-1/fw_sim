"""The generic world server (core/server.py) without ROS or a simulator: reset as a handshake with the fw boxes, the
world taking the mode of the launch that says hello, what it refuses while running, and the control channel
(control.py) over a real socket."""

from __future__ import annotations

import contextlib
import io
import json
import os
import socket
import sys
import time
import unittest
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import protocol  # noqa: E402
from fw_world.backends.mock.backend import MockBackend  # noqa: E402
from fw_world.control import ControlServer  # noqa: E402
from fw_world.core.server import GenericWorldServer  # noqa: E402

ROVER_YAML = os.path.join(os.path.dirname(__file__), "..", "examples", "rover", "robot.yaml")


class RecordingRos:
    """NullRosIO that keeps what the server publishes; node_names says which nodes are in the graph."""

    def __init__(self) -> None:
        self.control: list[dict[str, Any]] = []
        self.steps: list[dict[str, Any]] = []
        self.worlds: list[dict[str, Any]] = []
        self.clock: list[int] = []
        self.nodes: set[str] = set()

    def publish_world(self, msg):
        self.worlds.append(msg)

    def publish_control(self, msg):
        self.control.append(msg)

    def publish_step(self, msg):
        self.steps.append(msg)

    def publish_clock(self, t_ns):
        self.clock.append(t_ns)

    def spin(self, timeout):
        return

    def spin_once(self, _most=64):
        return

    def node_names(self):
        return self.nodes

    def close(self):
        return


def hello(launch: str, mode: str, *, box: str = "ctl", node: str = "/fw/ctl", op: str = "hello") -> str:
    return json.dumps(
        {
            "proto": protocol.PROTO,
            "op": op,
            "launch": launch,
            "box": box,
            "boxes": [box],
            "ns": "r1",
            "mode": mode,
            "ros_distro": protocol.ROS_DISTRO,
            "node": node,
        }
    )


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.backend = MockBackend()
        self.resets = 0
        orig = self.backend.reset

        def counted_reset():
            self.resets += 1
            return orig()

        self.backend.reset = counted_reset  # type: ignore[method-assign]
        ir = protocol.world_spec(
            {
                "fw_world": 1,
                "name": "srv",
                "physics_dt": 0.01,
                "objects": {"wall": {"box": [0.2, 2, 1], "position": [2, 0, 0.5]}},
                "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0, 0, 0], "yaw": 0}},
            }
        )
        self.srv = GenericWorldServer(self.backend, ir, port=0, view_port=0, use_ros=False)
        self.ros = RecordingRos()
        self.srv.ros = self.ros
        self.events: list[dict[str, Any]] = []
        self.srv.control.broadcast = self.events.append  # type: ignore[method-assign]

    def tearDown(self):
        self.srv.close()

    def test_reset_waits_for_ready_then_starts_a_new_epoch_from_zero(self):
        s = self.srv
        s.on_hello(hello("L", "realtime"))
        self.assertEqual(list(s.participants.launches), ["L"])
        for _ in range(5):
            s.physics_step()
        self.assertEqual((s.k, s.t_ns), (5, 50_000_000))

        st = s.handle({"cmd": "reset"})
        self.assertEqual((st["epoch"], st["resetting"]), (1, True))
        self.assertEqual(self.ros.control[-1], {"proto": protocol.PROTO, "op": "reset", "epoch": 1})
        s.handle({"cmd": "reset"})  # a second reset while one waits: the same epoch
        self.assertEqual(s.epoch, 1)

        # the loop checks: not yet (no ready); a ready of another epoch does not count
        done, _ = s.reset_wait.check(s.participants.keys(), {}, time.monotonic())
        self.assertFalse(done)
        s.on_status(json.dumps({"proto": protocol.PROTO, "op": "ready", "launch": "L", "box": "ctl", "epoch": 0}))
        self.assertFalse(s.reset_wait.check(s.participants.keys(), {}, time.monotonic())[0])
        s.on_status(json.dumps({"proto": protocol.PROTO, "op": "ready", "launch": "L", "box": "ctl", "epoch": 1}))
        done, lines = s.reset_wait.check(s.participants.keys(), {}, time.monotonic())
        self.assertEqual((done, lines), (True, []))
        s.finish_reset()
        self.assertEqual((s.k, s.t_ns, self.resets), (0, 0, 1))
        self.assertEqual(self.ros.control[-1], {"proto": protocol.PROTO, "op": "start", "epoch": 1})
        self.assertEqual(self.ros.clock[-1], 0)
        self.assertEqual(self.events[-1], {"event": "start", "epoch": 1})
        self.assertFalse(s.status()["resetting"])

    def test_reset_starts_anyway_when_a_box_never_answers(self):
        s = self.srv
        s.on_hello(hello("L", "realtime"))
        s.handle({"cmd": "reset"})
        done, lines = s.reset_wait.check(s.participants.keys(), {}, time.monotonic() + 60)
        self.assertTrue(done)
        self.assertIn("no ready from L/ctl", lines[0])

    def test_a_lockstep_reset_says_what_was_sent(self):
        s = self.srv
        s.mode = "lockstep"
        s._sent_counts = lambda: {"/r1/imu": 3}
        s.begin_reset()
        self.assertEqual(
            self.ros.control[-1], {"proto": protocol.PROTO, "op": "reset", "epoch": 1, "sent": {"/r1/imu": 3}}
        )

    def test_a_lockstep_hello_switches_the_world_and_steps_wait_for_it(self):
        s = self.srv
        # an old hello (its node is gone from the graph) does not choose the mode
        s.on_hello(hello("L", "lockstep"))
        self.assertEqual(s.mode, "realtime")
        self.ros.nodes = {"/fw/ctl"}
        s.on_hello(hello("L", "lockstep"))
        self.assertEqual((s.mode, s.epoch), ("lockstep", 1))
        self.assertIn({"event": "mode", "mode": "lockstep"}, self.events)
        # a new epoch from step 0, announced by the first step message (not by "start")
        self.assertEqual(
            self.ros.steps[-1], {"proto": protocol.PROTO, "op": "step", "epoch": 1, "k": 0, "t_ns": 0, "sent": {}}
        )
        self.assertNotIn("start", [c["op"] for c in self.ros.control])
        self.assertEqual(list(s.participants.launches), ["L"])
        # another launch in realtime is refused, and does not switch the world back
        self.ros.nodes |= {"/fw2/ctl"}
        s.on_hello(hello("M", "realtime", node="/fw2/ctl"))
        self.assertEqual(s.mode, "lockstep")
        self.assertIn(("M", "ctl"), s.participants.refused)
        # step k=0 waits for L's done
        ok, _ = s.gate.may_step(s.participants.launches, s.k, {}, time.monotonic())
        self.assertFalse(ok)
        s.on_done(json.dumps({"proto": protocol.PROTO, "op": "done", "launch": "L", "box": "ctl", "epoch": 1, "k": 0}))
        ok, _ = s.gate.may_step(s.participants.launches, s.k, {}, time.monotonic())
        self.assertTrue(ok)
        # bye, then a realtime hello: back to realtime
        s.on_hello(hello("L", "lockstep", op="bye"))
        s.on_hello(hello("M", "realtime", node="/fw2/ctl"))
        self.assertEqual(s.mode, "realtime")

    def test_a_world_whose_lockstep_launch_ended_goes_on_in_realtime(self):
        s = self.srv
        self.ros.nodes = {"/fw/ctl"}
        s.on_hello(hello("L", "lockstep"))
        t = time.monotonic()
        self.assertEqual(s.waiting_for(), [])  # the step has only just been published
        s.gate.waited_since = t - 2
        self.assertEqual(s.waiting_for(), ["ctl (step 0 not done)"])
        s.on_hello(hello("L", "lockstep", op="bye"))
        self.assertEqual(s.waiting_for(), ["an fw launch"])
        s.handle({"cmd": "pause"})
        self.assertEqual(s.waiting_for(), [])  # stands still because it is paused
        epoch, k = s.epoch, s.k
        s.follow_launches()
        self.assertEqual((s.mode, s.epoch, s.k, s.paused), ("realtime", epoch, k, True))  # from where it stood
        self.assertEqual(self.ros.worlds[-1]["mode"], "realtime")
        self.assertIn({"event": "mode", "mode": "realtime"}, self.events)

    def test_a_lockstep_launch_run_again_at_once_starts_from_step_0(self):
        s = self.srv
        self.ros.nodes = {"/fw/ctl"}
        s.on_hello(hello("L", "lockstep"))
        s.k, s.t_ns, epoch = 500, 1_000_000_000, s.epoch
        s.on_hello(hello("L", "lockstep", op="bye"))
        s.follow_launches()
        self.assertEqual((s.mode, s.k), ("realtime", 500))
        s.on_hello(hello("M", "lockstep"))
        self.assertEqual((s.mode, s.epoch, s.k), ("lockstep", epoch + 1, 0))
        s.follow_launches()
        self.assertFalse(s.reset_wait.pending)  # it has started over: not once more

    def test_a_lockstep_launch_run_again_after_a_kill_starts_from_step_0(self):
        s = self.srv
        self.ros.nodes = {"/fw/ctl"}
        s.on_hello(hello("L", "lockstep"))
        s.k, epoch = 500, s.epoch
        s.on_hello(hello("M", "lockstep"))  # no bye from L, and its node name is in the graph again
        self.assertEqual(set(s.participants.launches), {"M"})
        s.follow_launches()
        self.assertEqual(self.ros.control[-1], {"proto": protocol.PROTO, "op": "reset", "epoch": epoch + 1, "sent": {}})
        s.on_status(
            json.dumps({"proto": protocol.PROTO, "op": "ready", "launch": "M", "box": "ctl", "epoch": epoch + 1})
        )
        self.assertTrue(s.reset_wait.check(s.participants.keys(), {}, time.monotonic())[0])
        s.finish_reset()
        self.assertEqual((s.epoch, s.k), (epoch + 1, 0))
        s.follow_launches()
        self.assertFalse(s.reset_wait.pending)

    def test_the_loop_runs_on_after_the_launch(self):
        s = self.srv
        self.ros.nodes = {"/fw/ctl"}
        s.on_hello(hello("L", "lockstep"))
        s.on_hello(hello("L", "lockstep", op="bye"))
        s.next_prune = float("inf")
        end = time.monotonic() + 10
        s.control.poll = lambda _h: setattr(s, "quit", s.k >= 5 or time.monotonic() > end)  # type: ignore
        with contextlib.redirect_stdout(io.StringIO()):
            s.run()
        self.assertGreaterEqual(s.k, 5)

    def test_waiting_names_the_box_that_ended_while_the_others_go_on(self):
        s = self.srv
        self.ros.nodes = {"/fw/ctl", "/fw/io"}
        for box in ("ctl", "io"):
            m = {**json.loads(hello("L", "lockstep", box=box, node=f"/fw/{box}")), "boxes": ["ctl", "io", "log"]}
            s.on_hello(json.dumps(m))
        s.on_hello(hello("L", "lockstep", op="bye"))
        self.assertEqual(s.waiting_for(), ["ctl (it has ended)", "log (no hello yet)"])
        s.follow_launches()
        self.assertEqual(s.mode, "lockstep")  # io still takes part

    def test_garbage_messages_are_logged_not_fatal(self):
        s = self.srv
        for f in (s.on_hello, s.on_status, s.on_done):
            f("not json")
            f(json.dumps({"proto": 99, "op": "hello"}))
        logs = [e["text"] for e in self.events if e.get("event") == "log"]
        self.assertEqual(len(logs), 6)
        self.assertTrue(any("proto 99" in t for t in logs))

    def test_changes_only_while_paused(self):
        s = self.srv
        with self.assertRaisesRegex(ValueError, "pause it first"):
            s.handle({"cmd": "upsert_object", "name": "b", "spec": {"box": [1, 1, 1], "position": [0, 3, 0.5]}})
        s.handle({"cmd": "pause"})
        s.handle({"cmd": "add_box", "name": "b", "size": [1, 1, 1], "position": [0, 3, 0.5]})
        self.assertIn("b", s.status()["objects"])
        s.handle({"cmd": "remove_box", "name": "b"})
        self.assertNotIn("b", s.status()["objects"])
        s.handle({"cmd": "remove_instance", "ns": "r1"})
        self.assertEqual(s.backend.namespaces(), set())
        with self.assertRaisesRegex(ValueError, "unknown command"):
            s.handle({"cmd": "fly"})
        self.assertFalse(s.handle({"cmd": "resume"})["paused"])

    def test_measure_reports_the_real_time_factor_once_a_second(self):
        s = self.srv
        t0 = time.monotonic()
        s.rate_window = (t0, 0)
        for _ in range(50):
            s.physics_step()
        s.measure(t0 + 0.5)
        self.assertFalse(any(e.get("event") == "tick" for e in self.events))
        s.measure(t0 + 1.0)
        tick = next(e for e in self.events if e.get("event") == "tick")
        self.assertEqual((tick["k"], tick["rtf"]), (50, 0.5))  # 0.5 s simulated in 1 s

    def test_missing_command_field_raises_value_error(self):
        self.srv.handle({"cmd": "pause"})
        with self.assertRaises(ValueError):
            self.srv.handle({"cmd": "remove_object"})
        with self.assertRaises(ValueError):
            self.srv.handle({"cmd": "open_view"})


class ControlChannelTest(unittest.TestCase):
    """JSON lines over TCP: replies carry the request's id; a refusal is ok: false with its reason."""

    def setUp(self):
        self.srv = ControlServer("127.0.0.1", 0)
        self.port = self.srv.srv.getsockname()[1]

    def tearDown(self):
        self.srv.close()

    def handle(self, req):
        if req.get("cmd") == "refuse":
            raise ValueError("not now")
        if req.get("cmd") == "crash":
            raise KeyError("bug")
        return {"echo": req.get("x")}

    def exchange(self, conn: socket.socket, want: int) -> list[dict[str, Any]]:
        buf = b""
        deadline = time.monotonic() + 3
        while buf.count(b"\n") < want and time.monotonic() < deadline:
            self.srv.poll(self.handle)
            try:
                buf += conn.recv(65536)
            except BlockingIOError:
                time.sleep(0.01)
        return [json.loads(line) for line in buf.splitlines() if line.strip()]

    def test_requests_replies_errors_and_broadcast(self):
        c = socket.create_connection(("127.0.0.1", self.port))
        c.setblocking(False)
        try:
            # two requests in one packet, one split across packets
            c.sendall(b'{"id": 1, "x": "a"}\n{"id": 2, "cmd": "refuse"}\n{"id": 3, ')
            got = self.exchange(c, 2)
            c.sendall(b'"cmd": "crash"}\nnot json\n')
            with contextlib.redirect_stderr(io.StringIO()):  # a bug's traceback is printed for the log
                got += self.exchange(c, 2)
            self.assertEqual(
                got,
                [
                    {"id": 1, "ok": True, "echo": "a"},
                    {"id": 2, "ok": False, "error": "not now"},
                    {"id": 3, "ok": False, "error": "'bug'"},
                    {"ok": False, "error": "not JSON"},
                ],
            )
            self.srv.broadcast({"event": "log", "text": "hi"})
            self.assertEqual(self.exchange(c, 1), [{"event": "log", "text": "hi"}])
            self.assertEqual(len(self.srv.clients), 1)
        finally:
            c.close()
        # a client that leaves is dropped at the next poll
        deadline = time.monotonic() + 3
        while self.srv.clients and time.monotonic() < deadline:
            self.srv.poll(self.handle)
            time.sleep(0.01)
        self.assertEqual(self.srv.clients, {})

    def test_non_object_json_returns_error_without_crashing(self):
        self.assertEqual(
            self.srv.answer(b"[1, 2, 3]", self.handle),
            {"ok": False, "error": "request must be a JSON object"},
        )
        self.assertEqual(
            self.srv.answer(b"42", self.handle),
            {"ok": False, "error": "request must be a JSON object"},
        )


if __name__ == "__main__":
    unittest.main()
