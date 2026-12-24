"""Unit tests for world/fw_world/coordination.py:  python3 -m unittest tests/test_coordination.py"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world.coordination import LockstepGate, ResetWait
from fw_world.participants import Launch

BOXES = {("L", "sense"), ("L", "ctl")}


class Reset(unittest.TestCase):
    def test_waits_for_every_ready(self):
        r = ResetWait(timeout=10)
        r.begin(1, now=0)
        self.assertTrue(r.on_ready({"op": "ready", "launch": "L", "box": "sense", "epoch": 1}))
        self.assertEqual(r.check(BOXES, {}, now=1), (False, []))
        r.on_ready({"op": "ready", "launch": "L", "box": "ctl", "epoch": 1})
        self.assertEqual(r.check(BOXES, {}, now=1), (True, []))
        self.assertFalse(r.pending)

    def test_ignores_other_epochs_and_ops(self):
        r = ResetWait()
        r.begin(2, now=0)
        self.assertFalse(r.on_ready({"op": "ready", "launch": "L", "box": "ctl", "epoch": 1}))
        self.assertFalse(r.on_ready({"op": "done", "launch": "L", "box": "ctl", "epoch": 2}))

    def test_timeout_names_the_missing(self):
        r = ResetWait(timeout=10)
        r.begin(1, now=0)
        done, lines = r.check(BOXES, {}, now=11)
        self.assertTrue(done)
        self.assertIn("L/ctl", lines[0])

    def test_lockstep_waits_for_the_stop_commands(self):  # rule 9
        r = ResetWait(timeout=10)
        r.begin(1, now=0)
        r.on_ready({"op": "ready", "launch": "L", "box": "ctl", "epoch": 1, "cmds": {"/r1/wheels/cmd": 61}})
        self.assertFalse(r.check({("L", "ctl")}, {"/r1/wheels/cmd": 60}, now=1)[0])
        self.assertTrue(r.check({("L", "ctl")}, {"/r1/wheels/cmd": 61}, now=1)[0])

    def test_lockstep_waits_for_what_the_boxes_told_each_other(self):
        r = ResetWait(timeout=10)
        r.begin(1, now=0)
        ready = {"op": "ready", "launch": "L", "epoch": 1}
        r.on_ready({**ready, "box": "sense", "links": {"x>ctl": [5, None]}})
        r.on_ready({**ready, "box": "ctl", "links": {"x>ctl": [None, 4]}})
        self.assertFalse(r.check(BOXES, {}, now=1, link_offset={})[0])
        self.assertTrue(r.on_ready({**ready, "box": "ctl", "links": {"x>ctl": [None, 5]}}))  # it arrived: said again
        self.assertEqual(r.check(BOXES, {}, now=1, link_offset={}), (True, []))

    def test_what_a_link_lost_is_counted_as_arrived_after_the_timeout(self):
        r, g = ResetWait(timeout=10), LockstepGate()
        g.link_offset[("L", "x>ctl")] = 1  # lost earlier
        r.begin(1, now=0)
        ready = {"op": "ready", "launch": "L", "epoch": 1}
        r.on_ready({**ready, "box": "sense", "links": {"x>ctl": [5, None]}})
        r.on_ready({**ready, "box": "ctl", "links": {"x>ctl": [None, 2]}})
        done, lines = r.check(BOXES, {}, now=11, link_offset=g.link_offset)
        self.assertTrue(done)
        self.assertEqual(
            lines, ["reset: link x>ctl: 5 sent, 3 received; starting anyway (this run is not deterministic)"]
        )
        self.assertEqual(g.link_offset, {("L", "x>ctl"): 3})

    def test_nobody_taking_part(self):
        r = ResetWait()
        r.begin(1, now=0)
        self.assertEqual(r.check(set(), {}, now=0), (True, []))


L1 = {"L": Launch("r1", boxes={"sense", "ctl"}, joined={"sense", "ctl"})}


def done(box, k, **kw):
    return {"op": "done", "launch": "L", "box": box, "epoch": 0, "k": k, **kw}


class Lockstep(unittest.TestCase):
    def test_waits_for_hello_and_dones(self):
        g = LockstepGate()
        self.assertEqual(g.blockers({}, 0, {}), ["no fw box has said hello"])
        half = {"L": Launch("r1", boxes={"sense", "ctl"}, joined={"sense"})}
        self.assertTrue(any("no hello yet from ctl" in b for b in g.blockers(half, 0, {})))
        g.stepped(0)
        g.on_done(done("sense", 0), 0)
        self.assertEqual(g.may_step(L1, 0, {}, now=0), (False, None))
        g.on_done(done("ctl", 0), 0)
        self.assertEqual(g.may_step(L1, 0, {}, now=0), (True, None))

    def test_old_step_or_epoch_does_not_count(self):
        g = LockstepGate()
        g.on_done(done("sense", 4), 0)
        g.on_done({**done("ctl", 5), "epoch": 1}, 0)
        self.assertEqual(len(g.blockers(L1, 5, {})), 2)

    def test_links_not_less_and_commands(self):  # rules 3, 4
        g = LockstepGate()
        g.on_done(done("sense", 3, links={"/fw/sense/imu/out>ctl": [10, None]}), 0)
        g.on_done(done("ctl", 3, links={"/fw/sense/imu/out>ctl": [None, 9]}, cmds={"/r1/wheels/cmd": 2}), 0)
        b = g.blockers(L1, 3, {"/r1/wheels/cmd": 1})
        self.assertEqual(len(b), 2)
        g.on_done(done("ctl", 3, links={"/fw/sense/imu/out>ctl": [None, 11]}, cmds={"/r1/wheels/cmd": 2}), 0)
        self.assertEqual(g.blockers(L1, 3, {"/r1/wheels/cmd": 3}), [])

    def test_timeout_steps_on_and_counts_shortfall_as_arrived(self):  # rules 5, 6, 8
        g = LockstepGate(timeout=2)
        g.stepped(0)
        g.on_done(done("sense", 1, links={"x>ctl": [5, None]}), 0)
        g.on_done(done("ctl", 1, links={"x>ctl": [None, 4]}, cmds={"/c": 3}), 0)
        self.assertEqual(g.may_step(L1, 1, {"/c": 1}, now=1), (False, None))  # every done is in: 2 s from here
        self.assertEqual(g.may_step(L1, 1, {"/c": 1}, now=2.9), (False, None))
        ok, line = g.may_step(L1, 1, {"/c": 1}, now=3.1)
        self.assertTrue(ok)
        self.assertIn("lost", line)
        g.stepped(3)  # the next step: the same counts are now enough
        g.on_done(done("sense", 2, links={"x>ctl": [5, None]}), 0)
        g.on_done(done("ctl", 2, links={"x>ctl": [None, 4]}, cmds={"/c": 3}), 0)
        self.assertEqual(g.blockers(L1, 2, {"/c": 1}), [])
        g.reset()  # commands count per epoch: their offset goes; links keep theirs
        self.assertEqual(g.cmd_offset, {})
        self.assertEqual(g.link_offset, {("L", "x>ctl"): 1})

    def test_no_timeout_while_a_done_is_missing(self):  # rule 6: the box has its own timeout
        g = LockstepGate(timeout=2)
        g.stepped(0)
        g.on_done(done("sense", 1), 0)
        self.assertEqual(g.may_step(L1, 1, {}, now=100), (False, None))

    def test_the_timeout_runs_from_the_last_done(self):
        """A step whose boxes took longer than the timeout to handle it: what they sent is on its way, not lost."""
        g = LockstepGate(timeout=2)
        g.stepped(0)
        g.on_done(done("sense", 1), 0)
        self.assertEqual(g.may_step(L1, 1, {}, now=60), (False, None))
        g.on_done(done("ctl", 1, cmds={"/c": 1}), 0)
        self.assertEqual(g.may_step(L1, 1, {}, now=60), (False, None))
        self.assertEqual(g.may_step(L1, 1, {"/c": 1}, now=60.1), (True, None))

    def test_only_step_1_waits_for_the_publishers_to_be_matched(self):
        g = LockstepGate(timeout=2)
        asked = []

        def unmatched(subscribed):
            asked.append(subscribed)
            return ["/r1/imu: 0 of 2 subscription(s) matched"]

        def answer(k):
            g.stepped(0)
            for box in ("sense", "ctl"):
                g.on_done(done(box, k, ins=["/r1/imu"]), 0)

        answer(0)
        self.assertEqual(g.may_step(L1, 0, {}, now=0, unmatched=unmatched), (False, None))
        self.assertEqual(asked, [{"/r1/imu": 2}])
        ok, line = g.may_step(L1, 0, {}, now=2.1, unmatched=unmatched)
        self.assertTrue(ok)
        self.assertIn("0 of 2", line)
        answer(1)
        self.assertEqual(g.may_step(L1, 1, {}, now=0, unmatched=unmatched), (True, None))

    def test_lost_reported_once(self):
        g = LockstepGate()
        self.assertIn("lost", g.on_done(done("ctl", 1, lost={"/r1/imu": 1}), 0))
        self.assertIsNone(g.on_done(done("ctl", 2, lost={"/r1/imu": 1}), 0))


if __name__ == "__main__":
    unittest.main()
