"""Unit tests for world/fw_world/coordination.py:  python3 -m unittest tests/test_coordination.py"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world.coordination import ResetWait  # noqa: E402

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

    def test_nobody_taking_part(self):
        r = ResetWait()
        r.begin(1, now=0)
        self.assertEqual(r.check(set(), {}, now=0), (True, []))


if __name__ == "__main__":
    unittest.main()
