"""What a person does in the extension while a world runs, in any order (hypothesis draws it): views opened, moved and
closed, robots and objects edited, pause, reset, launches of both modes. The pictures are drawn by a thread of their own,
as MuJoCo's are, and take a while. Whatever comes when, the world runs on, refuses with a reason what cannot be done, and
publishes every picture a camera is due, once, in order and of its own step."""

from __future__ import annotations

import atexit
import os
import sys
import tempfile
import time
import unittest
import urllib.request
from typing import Any
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
import test_launches as launches
from fw_world import protocol
from fw_world.core import server

try:
    from hypothesis import strategies as st
    from hypothesis.stateful import RuleBasedStateMachine, initialize, invariant, precondition, rule
except ImportError as e:
    raise unittest.SkipTest(str(e)) from e

DT = launches.DT_NS / 1e9
FOLDER = tempfile.TemporaryDirectory()
atexit.register(FOLDER.cleanup)
EYES = harness.robot(
    FOLDER.name,
    "  front: { kind: camera, frame: cam_link, rate: 50, width: 16, height: 12 }\n"
    "  depth: { kind: depth, frame: cam_link, rate: 25, width: 16, height: 12 }\n"
    "  imu: { kind: imu, frame: cam_link, rate: 50 }",
)
VIEWS: dict[str, Any] = {
    "top": {"position": [0, 0, 9], "free": True},
    "chase": {"follow": "r1", "smooth": 0.1},
    "lost": {"follow": "r9"},
}
CAMERAS = {"front": 50.0, "depth": 25.0}
NAMES = [*VIEWS, "r1/front", "r1/depth", "r2/front", "r1/no_such"]
POSITIONS = st.sampled_from([[1.0, 2.0, 0.5], [-3.0, 0.0, 2.0]])
EDITS: list[tuple[str, dict[str, Any]]] = [
    ("upsert_object", {"name": "box", "spec": {"box": [1, 1, 1], "position": [2, 0, 0.5]}}),
    ("update_object_pose", {"name": "box", "position": [3, 0, 0.5]}),
    ("upsert_object", {"name": "door", "spec": {"box": [1, 0.1, 2], "joint": {"type": "hinge", "range": [0, 90]}}}),
    ("set_object_joint", {"name": "door", "position": 45}),
    ("upsert_object", {"name": "knob", "spec": {"sphere": 0.05, "position": [0.4, -0.1, 0], "parent": "door"}}),
    ("update_object_pose", {"name": "door", "position": [0, 3, 1], "yaw": 30}),
    ("remove_object", {"name": "door"}),
    ("remove_object", {"name": "knob"}),
    ("remove_object", {"name": "box"}),
    ("add_instance", {"ns": "r2", "robot_yaml": EYES, "position": [0, 2, 0]}),
    ("add_instance", {"ns": "r3", "robot_yaml": os.path.join(FOLDER.name, "gone", "robot.yaml")}),
    ("remove_instance", {"ns": "r2"}),
    ("remove_instance", {"ns": "r1"}),
    ("add_instance", {"ns": "r1", "robot_yaml": EYES}),
]


class Sleepy(harness.Beside):
    """Its pictures take `slow` seconds each."""

    slow = 0.0

    def render_view(self, *args: Any) -> Any:
        time.sleep(self.slow)
        return super().render_view(*args)


class Sessions(RuleBasedStateMachine):
    backend: Any = Sleepy

    def __init__(self) -> None:
        super().__init__()
        self.due: dict[str, list[tuple[int, int]]] = {}  # by camera topic: the (epoch, ns) of the pictures due so far
        self.up: list[launches.Box] = []  # of the launch that runs
        self.serial = 0
        self.panels: list[Any] = []  # the streams that are watched
        self.commands: list[Any] = []  # what the world's next turn finds on the control channel

    @initialize(slow=st.sampled_from([0.0, 0.0005, 0.003]), mode=st.sampled_from(["realtime", "realtime", "lockstep"]))
    def open(self, slow: float, mode: str) -> None:
        backend = self.backend()
        backend.slow = slow
        robots = {"r1": {"robot_yaml": EYES}}
        ir = harness.world(physics_dt=DT, robots=robots, views=VIEWS)
        self.srv, self.ros = harness.start(ir, backend=backend, mode=mode, rtf=0)
        physics = self.srv.step_physics

        def step_physics() -> None:
            physics()
            k, now = self.srv.k + 1, (self.srv.epoch, self.srv.t_ns + self.srv.dt_ns)
            for ns in self.srv.topics:
                for camera, rate in CAMERAS.items():
                    if protocol.due(rate, k, DT):
                        self.due.setdefault(f"/{ns}/{camera}", []).append(now)

        self.srv.step_physics = step_physics
        self.srv.control.poll = lambda handle: self.commands.pop()(handle) if self.commands else None
        self.srv.open()

    def teardown(self) -> None:
        if hasattr(self, "srv"):
            try:
                self.srv.settle()
                self.every_picture_came()
            finally:
                for panel in self.panels:
                    panel.close()
                self.srv.close()

    def every_picture_came(self) -> None:
        epoch, came = 0, {topic: [] for topic in self.due}
        for topic, m in self.ros.log:
            if (topic == "/fw_sim/control" and m["op"] == "start") or topic == "/fw_sim/world":
                epoch = m["epoch"]
            elif topic in came:
                came[topic].append((epoch, m.header.stamp.sec * 1_000_000_000 + m.header.stamp.nanosec))
        assert came == self.due, f"published: {came}, due: {self.due}"

    def turn(self) -> None:
        for box in self.up:
            box.act()
        self.srv.turn()

    def ask(self, cmd: str, **req: Any) -> bool:
        """A command as the extension sends it: whether it was done. A ValueError is a refusal, anything else a fault."""
        done = []

        def poll(handle: Any) -> None:
            try:
                handle({"cmd": cmd, **req})
                done.append(True)
            except ValueError as e:
                assert str(e)
                done.append(False)

        self.commands.append(poll)
        self.turn()
        return done[0]

    @invariant()
    def it_says_how_it_is(self) -> None:
        if hasattr(self, "srv"):
            assert self.ask("status")

    # -- what happens ------------------------------------------------------------------------------
    @rule(turns=st.integers(1, 12))
    def it_runs(self, turns: int) -> None:
        for _ in range(turns):
            self.turn()

    @rule(name=st.sampled_from(NAMES), size=st.sampled_from([(64, 48), (32, 16)]))
    def a_view_is_opened(self, name: str, size: tuple[int, int]) -> None:
        ns, _, camera = name.partition("/")
        there = ns in self.srv.topics and camera in CAMERAS if camera else name in self.srv.views.specs
        assert self.ask("open_view", name=name, width=size[0], height=size[1]) == (there or name in self.srv.views.open)

    @rule(which=st.integers(0, 7))
    def a_panel_watches(self, which: int) -> None:
        urls = [v.stream()["url"] for _, v in sorted(self.srv.views.open.items()) if v.shot is not None]
        if urls:
            self.panels.append(urllib.request.urlopen(urls[which % len(urls)], timeout=5))

    @precondition(lambda self: self.panels)
    @rule()
    def a_panel_is_gone(self) -> None:
        self.panels.pop(0).close()

    @rule(name=st.sampled_from(NAMES))
    def a_view_is_closed(self, name: str) -> None:
        assert self.ask("close_view", name=name)
        assert name not in self.srv.views.open

    @rule(name=st.sampled_from(["top", "chase"]), at=POSITIONS)
    def a_view_is_moved(self, name: str, at: list[float]) -> None:
        done = self.ask("move_view", name=name, position=at, look_at=[0, 0, 0])
        assert done == (name == "top"), f"move_view({name}) returned {done}"

    @rule(at=POSITIONS, chase=st.booleans())
    def world_yaml_has_other_views(self, at: list[float], chase: bool) -> None:
        views = {**VIEWS, "top": {"position": at, "free": True}}
        if not chase:
            del views["chase"]
        assert self.ask("set_views", views=views)

    @rule(paused=st.booleans())
    def it_is_paused_or_goes_on(self, paused: bool) -> None:
        assert self.ask("pause" if paused else "resume")

    @rule()
    def it_is_reset(self) -> None:
        assert self.ask("reset")

    @rule(edit=st.sampled_from(EDITS), pause=st.booleans())
    def the_scene_is_edited(self, edit: tuple[str, dict[str, Any]], pause: bool) -> None:
        if pause:
            self.ask("pause")
        cmd, fields = edit
        objs = self.srv.scene.objects
        expected = False
        if self.srv.paused:
            if cmd == "upsert_object":
                parent = fields["spec"].get("parent")
                expected = parent is None or parent.split("/")[0] in objs
            elif cmd == "update_object_pose":
                name = fields["name"]
                expected = name in objs and "parent" not in objs[name]
            elif cmd == "set_object_joint":
                expected = fields["name"].split("/")[0] in objs
            elif cmd == "remove_object":
                name = fields["name"]
                held = any(o.get("parent", "").split("/")[0] == name for o in objs.values())
                expected = name in objs and not held
            elif cmd == "add_instance":
                expected = fields["ns"] not in self.srv.topics and os.path.exists(fields["robot_yaml"])
            elif cmd == "remove_instance":
                expected = fields["ns"] in self.srv.topics
        done = self.ask(cmd, **fields)
        assert done == expected, f"{cmd}({fields}) while paused={self.srv.paused}: got {done}, expected {expected}"

    @precondition(lambda self: not self.up)
    @rule(mode=st.sampled_from(["realtime", "lockstep"]))
    def a_launch_starts(self, mode: str) -> None:
        self.serial += 1
        self.up = [launches.Box(self.ros, name, f"L{self.serial}", mode) for name in launches.BOXES]

    @precondition(lambda self: self.up)
    @rule()
    def the_launch_ends(self) -> None:
        for box in self.up:
            self.ros.nodes.discard(f"/fw/{box.name}")
            box.say("bye")
        self.up = []


class AnySession(unittest.TestCase):
    @mock.patch.object(server, "IDLE_S", 1e-4)
    def test_the_world_runs_on_and_every_picture_comes(self):
        launches.run_at_random(Sessions, examples=60, steps=40)


if __name__ == "__main__":
    unittest.main()
