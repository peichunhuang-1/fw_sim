"""The Isaac world (main.py) says start in its log before it announces it: a box acts on op start at once, so whoever
saw a box start again and then reads the world's log finds the start there (fw's tools/fw_sim_mock.py made the same
change after its test failed under load, fw docs/plans/issues/2026-12-21-sim-mock-start-logged-late.md). Runs without
Isaac: finish_reset's simulator parts are stubbed."""

from __future__ import annotations

import contextlib
import io
import os
import sys
import unittest
from types import SimpleNamespace
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world.main import WorldServer  # noqa: E402
from fw_world.participants import Participants  # noqa: E402


def stub_world(events: list[str], mode: str) -> Any:
    w = object.__new__(WorldServer)
    nothing = lambda *_a, **_k: None  # noqa: E731
    w.reload_physics = w.bind_sensors = w.publish_world = nothing
    w.publish_step_msg = lambda: events.append("step")
    w.sensors, w.actuators, w.renders = {}, {}, []
    w.gate = SimpleNamespace(reset=nothing)
    w.participants = Participants()
    w.views = SimpleNamespace(reset=nothing)
    w.ros = SimpleNamespace(
        publish_control=lambda m: events.append("op " + m["op"]),
        publish_clock=lambda _t: events.append("clock"),
    )
    w.control = SimpleNamespace(
        broadcast=lambda e: events.append("log " + e["text"].split("] ")[-1] if e["event"] == "log" else e["event"])
    )
    w.protocol = SimpleNamespace(PROTO=1)
    w.mode, w.epoch, w.k, w.t_ns = mode, 1, 0, 0
    return w


class StartIsLoggedFirst(unittest.TestCase):
    def test_log_before_announce(self) -> None:
        for mode in ("realtime", "lockstep"):
            events: list[str] = []
            with contextlib.redirect_stdout(io.StringIO()) as out:
                stub_world(events, mode).finish_reset()
            self.assertIn("start", out.getvalue())
            self.assertLess(events.index("log start"), events.index("op start"), (mode, events))
            self.assertEqual(events[-1], "start", (mode, events))  # the control channel's start event comes last

    def test_unannounced_start_still_logged(self) -> None:
        events: list[str] = []
        with contextlib.redirect_stdout(io.StringIO()):
            stub_world(events, "realtime").finish_reset(announce=False)
        self.assertIn("log start", events)
        self.assertNotIn("op start", events)


if __name__ == "__main__":
    unittest.main()
