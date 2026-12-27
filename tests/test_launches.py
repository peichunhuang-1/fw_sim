"""fw launches that come, answer, stop, are killed and run again in any order (hypothesis draws it), and what the world
promises them whatever happens (sim-protocol.md): each lockstep launch starts from step 0, no step is taken that a box
has not answered the one before of, none is passed over at which there was something for it, and nobody waits without
end. tests/model has the same as a model, which goes through every order of the messages; this is the code itself."""

from __future__ import annotations

import atexit
import os
import sys
import tempfile
import unittest
import unittest.mock
from functools import partial
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world.core import server as server_module

try:
    from hypothesis import HealthCheck, settings
    from hypothesis import strategies as st
    from hypothesis.stateful import (
        RuleBasedStateMachine,
        initialize,
        invariant,
        precondition,
        rule,
        run_state_machine_as_test,
    )
except ImportError as e:
    raise unittest.SkipTest("hypothesis is not installed (pip install -e '.[dev]')") from e

BOXES = {"ctl": 3, "io": None}  # each with a cycle of so many steps; None: it has nothing to do but with what it hears
DT_NS = 10_000_000
DATA_STEPS = 5  # the robot's only sensor is due at every fifth step
FOLDER = tempfile.TemporaryDirectory()
atexit.register(FOLDER.cleanup)
JOINTS = f"  joints: {{ kind: joint_state, joints: [fl, fr, rl, rr], rate: {1e9 / DT_NS / DATA_STEPS:g} }}"
ROBOTS = {"r1": {"robot_yaml": harness.robot(FOLDER.name, JOINTS)}}


def next_cycle(box: str, k: int) -> int | None:
    """The step after k at which `box` has something to do."""
    cycle = BOXES[box]
    return None if cycle is None else (k // cycle + 1) * cycle


class Clock:
    """time, for the server: it goes on only when the test says so, or the server sleeps."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    perf_counter = monotonic

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class Box:
    """A box as fw's src/ros/sim_world.cpp is one: it takes the epoch from /fw_sim/world when it starts and once that says
    its mode, then moves on with reset and start alone, and answers the newest step of its epoch. What it says waits for
    the world's next look (FakeRos.inbox), and it hears of the world only when it acts."""

    def __init__(self, ros: harness.FakeRos, name: str, launch: str, mode: str) -> None:
        self.ros, self.name, self.launch, self.mode = ros, name, launch, mode
        self.world: dict[str, Any] = ros.msgs("/fw_sim/world")[-1]  # both are latched
        self.step: dict[str, Any] | None = next(iter(ros.msgs("/fw_sim/step")[-1:]), None)
        self.read = len(ros.log)
        self.epoch = self.world["epoch"]
        self.active = self.resetting = self.owes_ready = False
        self.answered: list[tuple[int, int]] = []  # the (epoch, k) it said done for
        ros.nodes.add(f"/fw/{name}")
        self.say("hello")

    def say(self, op: str, **fields: Any) -> None:
        if op in ("hello", "bye"):
            fields = {"mode": self.mode, "boxes": list(BOXES), "op": op}
            call = partial(self.ros.hello, box=self.name, launch=self.launch, **fields)
        else:
            topic = "status" if op == "ready" else "done"
            call = partial(self.ros.say, topic, op, self.name, self.launch, **fields)
        self.ros.inbox.append(call)

    def act(self) -> None:
        for topic, m in self.ros.log[self.read :]:
            if topic == "/fw_sim/world":
                self.world = m
            elif topic == "/fw_sim/step":
                self.step = m
            elif topic == "/fw_sim/control":
                if m["op"] == "reset" and m["epoch"] > self.epoch:
                    self.epoch, self.resetting, self.owes_ready = m["epoch"], True, True
                elif m["op"] == "start" and m["epoch"] == self.epoch:
                    self.resetting = False
        self.read = len(self.ros.log)
        if not self.active and self.world["mode"] == self.mode:
            self.active, self.epoch = True, max(self.epoch, self.world["epoch"])
        if self.active and self.owes_ready:
            self.owes_ready = False
            self.say("ready", epoch=self.epoch)
        elif self.active and not self.resetting and self.mode == "lockstep" and self.step:
            step = (self.step["epoch"], self.step["k"])
            if step[0] == self.epoch and step not in self.answered[-1:]:
                self.answered.append(step)
                after = next_cycle(self.name, step[1])
                self.say("done", epoch=step[0], k=step[1], next_ns=None if after is None else after * DT_NS)


class Launches(RuleBasedStateMachine):
    def __init__(self) -> None:
        super().__init__()
        self.clock = Clock()
        patch = unittest.mock.patch.object(server_module, "time", self.clock)
        patch.start()
        self.undo = patch.stop
        self.serial = 0  # of the launch that runs, or ran last
        self.mode = ""  # that launch's
        self.up: dict[str, Box] = {}  # its boxes
        self.read = 0  # how much of what the world published has been looked at
        self.told: dict[int, list[int]] = {}  # the steps of each epoch the boxes were told of
        self.last_clock = 0

    @initialize(
        mode=st.sampled_from(["lockstep", "realtime"]),
        launch=st.sampled_from(["lockstep", "lockstep", "realtime", None]),
        both=st.sampled_from([True, True, False]),
        works=st.sampled_from([1, 3, 2, 0]),
    )
    def open(self, mode: str, launch: str | None, both: bool, works: int) -> None:
        self.srv, self.ros = harness.start(harness.world(robots=ROBOTS), mode=mode)
        step = self.srv.step
        self.srv.step = lambda: (self.nobody_is_behind(), step())[1]
        self.srv.open()
        self.opened = mode
        if launch:
            self.launch_starts(launch, "ctl", both)
            self.launch_works(works)

    def teardown(self) -> None:
        try:
            if hasattr(self, "srv"):
                self.everything_ends_well()
        finally:
            self.undo()
            if hasattr(self, "srv"):
                self.srv.close()

    # -- what happens ------------------------------------------------------------------------------
    def box_comes(self, name: str) -> None:
        self.up[name] = Box(self.ros, name, f"L{self.serial}", self.mode)

    @precondition(lambda self: not self.up)
    @rule(
        mode=st.sampled_from(["lockstep", "lockstep", "realtime"]),
        first=st.sampled_from(list(BOXES)),
        both=st.booleans(),
    )
    def launch_starts(self, mode: str, first: str, both: bool) -> None:
        self.serial, self.mode = self.serial + 1, mode
        self.box_comes(first)
        if both:
            self.the_other_box_comes()

    @precondition(lambda self: len(self.up) == 1)
    @rule()
    def the_other_box_comes(self) -> None:
        self.box_comes(next(b for b in BOXES if b not in self.up))

    @precondition(lambda self: self.up)
    @rule(killed=st.booleans())
    def launch_ends(self, killed: bool) -> None:
        for name, box in self.up.items():
            self.ros.nodes.discard(f"/fw/{name}")
            if not killed:
                box.say("bye")
        self.up = {}

    @precondition(lambda self: self.up)
    @rule(box=st.sampled_from(list(BOXES)))
    def box_acts(self, box: str) -> None:
        if box in self.up:
            self.up[box].act()

    @precondition(lambda self: self.up)
    @rule(turns=st.integers(1, 4))
    def launch_works(self, turns: int) -> None:
        for _ in range(turns):
            for box in self.up.values():
                box.act()
            self.srv.turn()
            self.the_promises()

    @precondition(lambda self: self.up)
    @rule(
        killed=st.booleans(),
        mode=st.sampled_from(["lockstep", "lockstep", "realtime"]),
        first=st.sampled_from(list(BOXES)),
        acts=st.booleans(),
    )
    def launch_is_run_again_at_once(self, killed: bool, mode: str, first: str, acts: bool) -> None:
        """Before the world has had a turn. `acts`: and its boxes are active before it has."""
        self.launch_ends(killed)
        self.launch_starts(mode, first, both=True)
        for box in self.up.values() if acts else ():
            box.act()

    @rule(seconds=st.sampled_from([0.0, 0.1, 3.5, 11.0]))
    def time_passes(self, seconds: float) -> None:
        self.clock.now += seconds
        self.srv.turn()

    @rule(reset=st.booleans())
    def a_person_resets_or_pauses(self, reset: bool) -> None:
        self.srv.handle({"cmd": "reset" if reset else "resume" if self.srv.paused else "pause"})

    # -- what must hold ----------------------------------------------------------------------------
    def nobody_is_behind(self) -> None:
        """A step is about to be taken: in lockstep each box that takes part has answered the last it was told of."""
        if self.srv.mode == "lockstep":
            last, taking_part = self.ros.msgs("/fw_sim/step")[-1], self.srv.participants.keys()
            for name, box in self.up.items():
                if (box.launch, name) in taking_part:
                    assert (last["epoch"], last["k"]) in box.answered, f"{box.launch}/{name} did not answer {last}"

    @invariant()
    def the_promises(self) -> None:
        if not hasattr(self, "srv"):
            return
        new, self.read = self.ros.log[self.read :], len(self.ros.log)
        for topic, m in new:
            if topic == "/clock":
                assert m == 0 or m > self.last_clock, "time goes back within an epoch"
                self.last_clock = m
            if topic != "/fw_sim/step":
                continue
            epoch, k = m["epoch"], m["k"]
            told = self.told.setdefault(epoch, [])
            assert m["t_ns"] == k * DT_NS
            assert k > told[-1] if told else k == 0, f"step {k} of epoch {epoch} after {told}"
            assert len(told) != 1 or k == 1, f"step {k} of epoch {epoch}: a box's periods count from step 1"
            data = m["sent"].get("/r1/joints", 0)
            assert data == k // DATA_STEPS, f"step {k} of epoch {epoch}: {data} messages sent"
            assert not told or (k - 1) // DATA_STEPS == told[-1] // DATA_STEPS, f"data between steps {told[-1]} and {k}"
            for name in self.up:
                due = next_cycle(name, told[-1]) if told else None
                assert due is None or k <= due, f"{name}: step {k} of epoch {epoch}, past what it has to do at {due}"
            told.append(k)
        assert self.srv.t_ns == self.srv.k * DT_NS

    def everything_ends_well(self) -> None:
        """The launch comes to an end and another one runs at once: the world runs in its mode and steps with it, and
        once that one is gone too, it is as it was opened. Nothing is left standing."""
        self.srv.handle({"cmd": "resume"})
        killed, mode = self.serial % 2 == 0, "realtime" if self.serial % 3 == 2 else "lockstep"
        if self.up:
            self.launch_is_run_again_at_once(killed, mode, list(BOXES)[self.serial % 2], acts=self.serial % 4 < 2)
        else:
            self.launch_starts(mode, "ctl", both=True)
        self.the_promises()
        for _ in range(16):
            self.clock.now += 0.1
            self.launch_works(1)
        assert self.srv.mode == mode, f"it runs {self.srv.mode}; refused: {self.srv.participants.refused}"
        assert self.srv.k >= 5, f"at step {self.srv.k} after 16 turns; it waits for {self.srv.waiting_for()}"
        assert self.srv.participants.keys() == {(f"L{self.serial}", box) for box in BOXES}
        self.launch_ends(killed=True)
        for _ in range(5):
            self.time_passes(1.5)
        assert not self.srv.participants.launches, f"it still waits for {self.srv.participants.keys()}"
        assert self.srv.mode == self.opened
        assert self.srv.k == 0 or self.opened == "realtime"


def run_at_random(machine: type[RuleBasedStateMachine], examples: int, steps: int) -> None:
    """The same histories every time, `examples` of up to `steps` things that happen; with FW_SIM_EXAMPLES, so many others."""
    run_state_machine_as_test(
        machine,
        settings=settings(
            max_examples=int(os.environ.get("FW_SIM_EXAMPLES", examples)),
            stateful_step_count=steps,
            deadline=None,
            derandomize="FW_SIM_EXAMPLES" not in os.environ,
            suppress_health_check=[HealthCheck.too_slow],
            database=None,
        ),
    )


class LaunchesTest(unittest.TestCase):
    def test_whatever_happens(self) -> None:
        run_at_random(Launches, examples=150, steps=20)


if __name__ == "__main__":
    unittest.main()
