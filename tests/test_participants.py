"""Unit tests for world/fw_world/participants.py (no Isaac, no ROS)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world.participants import Participants


def hello(box, launch="L1", ns="r1", op="hello", boxes=("sense", "ctl"), **over):
    m = {
        "proto": 1,
        "op": op,
        "launch": launch,
        "box": box,
        "boxes": list(boxes),
        "node": f"/{ns}/{box}",
        "ns": ns,
        "mode": "realtime",
        "ros_distro": "humble",
    }
    m.update(over)
    return m


class Hello(unittest.TestCase):
    def test_joins_and_reports_missing_boxes(self):
        p = Participants("humble")
        self.assertIn("1/2 of its launch", p.hello(hello("sense"), "realtime", {"r1"}, 0))
        snap = p.snapshot()["launches"][0]
        self.assertEqual((snap["joined"], snap["missing"]), (["sense"], ["ctl"]))
        p.hello(hello("ctl"), "realtime", {"r1"}, 0)
        self.assertEqual(p.snapshot()["launches"][0]["missing"], [])

    def test_refused_with_reasons_then_accepted(self):
        p = Participants("humble")
        line = p.hello(hello("sense", ns="r9", mode="lockstep"), "realtime", {"r1"}, 0)
        self.assertIn("refused", line)
        r = p.snapshot()["refused"][0]
        self.assertEqual(r["problems"], ["instance 'r9' does not exist (there are: r1)"], "the mode is not one")
        self.assertEqual(p.snapshot()["launches"], [])
        p.hello(hello("sense", ns="r1"), "realtime", {"r1"}, 0)  # relaunched right
        self.assertEqual(p.snapshot()["refused"], [])

    def test_a_hello_in_the_other_mode_says_which_launch_is_in_its_way(self):
        p = Participants("humble")
        self.assertEqual(p.others("L2"), [])
        p.hello(hello("sense", launch="L1"), "realtime", {"r1"}, 0)
        self.assertEqual((p.others("L2"), p.others("L1")), (["L1"], []))  # its own other boxes are not
        line = p.hello(hello("sense", launch="L2", mode="lockstep"), "realtime", {"r1"}, 0)
        self.assertIn("mode 'lockstep', the world runs realtime for launch L1", line)
        p.hello(hello("sense", launch="L2", ns="r9", mode="lockstep"), "realtime", {"r1"}, 0)
        self.assertEqual(len(p.snapshot()["refused"][0]["problems"]), 2, "both stand in its way")
        p.hello(hello("sense", launch="L1", op="bye"), "realtime", {"r1"}, 0)
        self.assertEqual(p.others("L2"), [])

    def test_bye_drops_the_box_and_an_empty_launch(self):
        p = Participants("humble")
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        self.assertEqual(p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 0), "bye from L1/sense")
        self.assertEqual(p.snapshot()["launches"], [])
        self.assertIsNone(p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 0))  # already gone


class Leaving(unittest.TestCase):
    def test_a_box_that_ended_is_told_from_one_that_never_came(self):
        p = Participants("humble")
        boxes = ("drive", "io", "ctl")
        for b in ("drive", "io"):
            p.hello(hello(b, boxes=boxes), "realtime", {"r1"}, 0)
        p.hello(hello("drive", boxes=boxes, op="bye"), "realtime", {"r1"}, 0)
        snap = p.snapshot()["launches"][0]
        self.assertEqual((snap["missing"], snap["left"]), (["ctl", "drive"], ["drive"]))
        p.hello(hello("drive", boxes=boxes), "realtime", {"r1"}, 0)  # started again
        self.assertEqual(p.snapshot()["launches"][0]["left"], [])
        p.prune({"/r1/io"}, 1)
        p.prune({"/r1/io"}, 3.5)  # drive crashed: no bye
        self.assertEqual(p.snapshot()["launches"][0]["left"], ["drive"])

    def test_a_launch_run_again_takes_the_place_of_the_one_that_was_killed(self):
        p = Participants("humble")
        for box in ("sense", "ctl"):
            p.hello(hello(box), "realtime", {"r1"}, 0)
            self.assertEqual(p.supersede(hello(box)), [])  # its own hello again
        self.assertEqual(p.supersede(hello("sense", launch="L2", op="bye")), [])
        self.assertEqual(p.supersede(hello("sense", launch="L2", node="/r2/sense")), [])  # another robot's launch
        self.assertFalse(p.needs_reset("lockstep", (0, 7)))
        self.assertIn("L1/sense", p.supersede(hello("sense", launch="L2"))[0])
        p.hello(hello("sense", launch="L2"), "realtime", {"r1"}, 1, (0, 7))
        self.assertFalse(p.needs_reset("lockstep", (0, 7)))  # L1/ctl still counts, and L2 lacks its own ctl
        p.supersede(hello("ctl", launch="L2"))
        p.hello(hello("ctl", launch="L2"), "realtime", {"r1"}, 1, (0, 7))
        self.assertEqual([x["launch"] for x in p.snapshot()["launches"]], ["L2"])
        self.assertTrue(p.needs_reset("lockstep", (0, 7)))
        self.assertFalse(p.needs_reset("realtime", (0, 7)))  # that goes on from where it is
        self.assertFalse(p.needs_reset("lockstep", (1, 0)))  # it started over
        self.assertFalse(p.needs_reset("lockstep", (1, 7)))

    def test_a_box_that_missed_a_reset_is_told_once_its_launch_is_there_whoever_else_takes_part(self):
        p = Participants("humble")
        p.tell(("L1", "sense"))  # it does not take part
        p.hello(hello("drive", launch="other", boxes=("drive",), node="/r2/drive"), "realtime", {"r1"}, 0)
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        p.tell(("L1", "sense"))
        self.assertFalse(p.needs_reset("realtime", (1, 0)))  # ctl is missing
        p.hello(hello("ctl"), "realtime", {"r1"}, 0)
        self.assertTrue(p.needs_reset("realtime", (1, 0)))
        p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 0)
        self.assertFalse(p.needs_reset("realtime", (1, 0)))


class Prune(unittest.TestCase):
    def test_gone_node_dropped_after_3s(self):
        p = Participants("humble")
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        self.assertEqual(p.prune({"/r1/sense"}, 1), [])
        self.assertEqual(p.prune(set(), 3.5), [])  # absent 2.5 s since last seen at 1
        self.assertEqual(len(p.prune(set(), 4.5)), 1)  # absent 3.5 s
        self.assertEqual(p.snapshot()["launches"], [])

    def test_stale_latched_hello_from_an_ended_box(self):
        p = Participants("humble")
        p.hello(hello("sense"), "realtime", {"r1"}, 10)  # node never in the graph
        self.assertEqual(len(p.prune(set(), 13.1)), 1)


class Recheck(unittest.TestCase):
    def test_instance_removed_refuses_its_boxes(self):
        p = Participants("humble")
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        lines = p.recheck(set())
        self.assertEqual(len(lines), 1)
        self.assertEqual(p.snapshot()["launches"], [])
        self.assertIn("does not exist", p.snapshot()["refused"][0]["problems"][0])


if __name__ == "__main__":
    unittest.main()
