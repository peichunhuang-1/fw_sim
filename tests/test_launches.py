"""fw launches that come, answer, stop, are killed and run again in any order (hypothesis draws it), and what the world
promises them in lockstep whatever happens (sim-protocol.md): each launch starts from step 0, and no step is taken that a
box has not answered the one before of."""

from __future__ import annotations

import os
import sys
import unittest
import unittest.mock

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

BOXES = ("ctl", "io")
DT_NS = 10_000_000


class Clock:
    """time, for the server: it goes on only when the test says so, or the server sleeps."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    perf_counter = monotonic

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class Launches(RuleBasedStateMachine):
    def __init__(self) -> None:
        super().__init__()
        self.clock = Clock()
        patch = unittest.mock.patch.object(server_module, "time", self.clock)
        patch.start()
        self.undo = patch.stop
        self.serial = 0  # of the launch that runs, or ran last
        self.up: dict[str, bool] = {}  # its boxes that said hello -> whether they have been told of a reset
        self.answered: dict[str, set[tuple[int, int]]] = {}  # box -> the (epoch, k) it said done for
        self.read = 0  # how much of what the world published has been looked at
        self.k_of_epoch: dict[int, int] = {}  # the last step seen of each epoch
        self.clock_of_epoch: list[int] = []

    @initialize(
        mode=st.sampled_from(["lockstep", "realtime"]),
        boxes=st.sampled_from([2, 1, 2, 1, 0]),
        works=st.sampled_from([1, 3, 2, 0]),
    )
    def open(self, mode: str, boxes: int, works: int) -> None:
        self.srv, self.ros = harness.start(harness.world(), mode=mode)
        self.srv.open()
        self.opened = mode
        if boxes:
            self.launch_starts(BOXES[0], both=boxes == 2)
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
    @property
    def launch(self) -> str:
        return f"L{self.serial}"

    def running(self) -> bool:
        return bool(self.up)

    @precondition(lambda self: not self.running())
    @rule(first=st.sampled_from(BOXES), both=st.booleans())
    def launch_starts(self, first: str, both: bool) -> None:
        self.serial += 1
        self.answered = {box: set() for box in BOXES}
        self.says_hello(first)
        if both:
            self.the_other_box_comes()

    @precondition(lambda self: self.running() and len(self.up) < len(BOXES))
    @rule()
    def the_other_box_comes(self) -> None:
        self.says_hello(next(b for b in BOXES if b not in self.up))

    def says_hello(self, box: str) -> None:
        self.ros.nodes.add(f"/fw/{box}")
        self.up[box] = True
        self.ros.hello("lockstep", box=box, launch=self.launch, boxes=list(BOXES))

    @precondition(lambda self: self.running())
    @rule()
    def launch_stops(self) -> None:
        for box in list(self.up):
            self.ros.nodes.discard(f"/fw/{box}")
            self.ros.hello("lockstep", box=box, launch=self.launch, boxes=list(BOXES), op="bye")
        self.up = {}

    @precondition(lambda self: self.running())
    @rule()
    def launch_is_killed(self) -> None:
        self.ros.nodes -= {f"/fw/{box}" for box in self.up}
        self.up = {}

    @precondition(lambda self: self.running())
    @rule(box=st.sampled_from(BOXES))
    def answers(self, box: str) -> None:
        """What a box does with the world's last word: a step it has not answered is done, a reset is ready."""
        if box not in self.up:
            return
        if self.srv.reset_wait.pending:
            self.ros.say("status", "ready", box, self.launch, epoch=self.srv.epoch)
            return
        for step in self.ros.msgs("/fw_sim/step")[-1:]:
            self.answered[box].add((step["epoch"], step["k"]))
            self.ros.done(step["k"], epoch=step["epoch"], box=box, launch=self.launch)

    @precondition(lambda self: self.running() and len(self.ros.msgs("/fw_sim/step")) > 1)
    @rule(box=st.sampled_from(BOXES))
    def an_old_answer_arrives(self, box: str) -> None:
        """One that was on its way while the world went on."""
        step = self.ros.msgs("/fw_sim/step")[-2]
        self.ros.done(step["k"], epoch=step["epoch"], box=box, launch=self.launch)

    @precondition(lambda self: self.running())
    @rule(turns=st.integers(1, 4))
    def launch_works(self, turns: int) -> None:
        for _ in range(turns):
            for box in BOXES:
                self.answers(box)
            self.srv.turn()
            self.the_promises()

    @precondition(lambda self: self.running())
    @rule(killed=st.booleans(), first=st.sampled_from(BOXES))
    def launch_is_run_again_at_once(self, killed: bool, first: str) -> None:
        """Before the world has had a turn."""
        if killed:
            self.launch_is_killed()
        else:
            self.launch_stops()
        self.launch_starts(first, both=True)

    @rule(seconds=st.sampled_from([0.0, 0.1, 3.5, 11.0]))
    def time_passes(self, seconds: float) -> None:
        self.clock.now += seconds
        self.srv.turn()

    @rule(reset=st.booleans())
    def a_person_resets_or_pauses(self, reset: bool) -> None:
        self.srv.handle({"cmd": "reset" if reset else "resume" if self.srv.paused else "pause"})

    # -- what must hold ----------------------------------------------------------------------------
    @invariant()
    def the_promises(self) -> None:
        if not hasattr(self, "srv"):
            return
        new, self.read = self.ros.log[self.read :], len(self.ros.log)
        for topic, m in new:
            if topic == "/clock":
                if self.clock_of_epoch and m != 0:
                    assert m > self.clock_of_epoch[-1], "time goes back within an epoch"
                self.clock_of_epoch = [m] if m == 0 else [*self.clock_of_epoch, m]
            if topic != "/fw_sim/step":
                continue
            epoch, k = m["epoch"], m["k"]
            assert m["t_ns"] == k * DT_NS
            assert k == self.k_of_epoch.get(epoch, -1) + 1 or (k == 0 and epoch not in self.k_of_epoch), (
                f"step {k} of epoch {epoch} after step {self.k_of_epoch.get(epoch)}"
            )
            self.k_of_epoch[epoch] = k
            for box in self.up:
                missed = [j for j in range(k) if (epoch, j) not in self.answered[box]]
                assert not missed, f"{self.launch}/{box}: step {k} of epoch {epoch}, and it did not answer {missed}"
        assert self.srv.t_ns == self.srv.k * DT_NS

    def everything_ends_well(self) -> None:
        """The launch comes to an end and another one runs at once: the world steps with it, and once that one is gone
        too, it is as it was opened. Nothing is left standing."""
        self.srv.handle({"cmd": "resume"})
        if self.running():
            self.launch_is_run_again_at_once(killed=self.serial % 2 == 0, first=BOXES[0])
        else:
            self.launch_starts(BOXES[0], both=True)
        self.the_promises()
        before = len(self.ros.msgs("/fw_sim/step"))
        for _ in range(12):
            self.clock.now += 0.1
            self.launch_works(1)
        steps = len(self.ros.msgs("/fw_sim/step")) - before
        assert steps >= 5, f"{steps} steps in 12 turns; it waits for {self.srv.waiting_for()}"
        self.launch_is_killed()
        for _ in range(5):
            self.time_passes(1.5)
        assert not self.srv.participants.launches, f"it still waits for {self.srv.participants.keys()}"
        assert self.srv.mode == self.opened
        assert self.srv.k == 0 or self.opened == "realtime"


class LaunchesTest(unittest.TestCase):
    def test_whatever_happens(self) -> None:
        run_state_machine_as_test(
            Launches,
            settings=settings(
                max_examples=int(os.environ.get("FW_SIM_EXAMPLES", "150")),
                stateful_step_count=20,
                deadline=None,
                derandomize="FW_SIM_EXAMPLES" not in os.environ,
                suppress_health_check=list(HealthCheck),
                database=None,
            ),
        )


if __name__ == "__main__":
    unittest.main()
