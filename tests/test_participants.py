"""Unit tests for world/fw_world/participants.py (no Isaac, no ROS)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world.participants import Participants  # noqa: E402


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
        p = Participants()
        self.assertIn("1/2 of its launch", p.hello(hello("sense"), "realtime", {"r1"}, 0))
        snap = p.snapshot()["launches"][0]
        self.assertEqual((snap["joined"], snap["missing"]), (["sense"], ["ctl"]))
        p.hello(hello("ctl"), "realtime", {"r1"}, 0)
        self.assertEqual(p.snapshot()["launches"][0]["missing"], [])

    def test_refused_with_reasons_then_accepted(self):
        p = Participants()
        line = p.hello(hello("sense", ns="r9", mode="lockstep"), "realtime", {"r1"}, 0)
        self.assertIn("refused", line)
        r = p.snapshot()["refused"][0]
        self.assertEqual(len(r["problems"]), 2)
        self.assertEqual(p.snapshot()["launches"], [])
        p.hello(hello("sense", ns="r1"), "realtime", {"r1"}, 0)  # relaunched right
        self.assertEqual(p.snapshot()["refused"], [])

    def test_a_hello_in_the_other_mode_switches_the_world(self):
        p = Participants()
        here = {"/r1/sense", "/r1/ctl"}
        self.assertEqual(p.takes_mode(hello("sense", mode="lockstep"), "realtime", here), "lockstep")
        self.assertIsNone(p.takes_mode(hello("sense", mode="realtime"), "realtime", here))  # already
        self.assertIsNone(p.takes_mode(hello("sense", mode="paused"), "realtime", here))  # not a mode
        self.assertIsNone(p.takes_mode(hello("sense", op="bye", mode="lockstep"), "realtime", here))
        self.assertIsNone(
            p.takes_mode(hello("sense", mode="lockstep"), "realtime", set())
        )  # an old hello: its node is gone

    def test_not_while_another_launch_takes_part(self):
        p = Participants()
        here = {"/r1/sense", "/r1/ctl"}
        p.hello(hello("sense", launch="L1"), "realtime", {"r1"}, 0)
        self.assertIsNone(p.takes_mode(hello("sense", launch="L2", mode="lockstep"), "realtime", here))
        # its own launch's other boxes do not hold it back, and once L1 is gone L2 switches it
        self.assertEqual(p.takes_mode(hello("ctl", launch="L1", mode="lockstep"), "realtime", here), "lockstep")
        line = p.hello(hello("sense", launch="L2", mode="lockstep"), "realtime", {"r1"}, 0)
        self.assertIn("mode 'lockstep', the world runs realtime for launch L1", line)
        p.hello(hello("sense", launch="L1", op="bye"), "realtime", {"r1"}, 0)
        self.assertEqual(p.takes_mode(hello("sense", launch="L2", mode="lockstep"), "realtime", here), "lockstep")

    def test_bye_drops_the_box_and_an_empty_launch(self):
        p = Participants()
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        self.assertEqual(p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 0), "bye from L1/sense")
        self.assertEqual(p.snapshot()["launches"], [])
        self.assertIsNone(p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 0))  # already gone


class Leaving(unittest.TestCase):
    def test_a_box_that_ended_is_told_from_one_that_never_came(self):
        p = Participants()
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

    def test_the_mode_goes_back_once_no_launch_takes_part(self):
        p = Participants()
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        self.assertIsNone(p.idle_mode("lockstep", "realtime"))
        p.hello(hello("sense", op="bye"), "realtime", {"r1"}, 10)
        self.assertEqual(p.idle_mode("lockstep", "realtime"), "realtime")
        self.assertIsNone(p.idle_mode("lockstep", "lockstep"))  # opened in lockstep: it stays

    def test_a_launch_run_again_takes_the_place_of_the_one_that_was_killed(self):
        p = Participants()
        for box in ("sense", "ctl"):
            p.hello(hello(box), "realtime", {"r1"}, 0)
            self.assertEqual(p.supersede(hello(box)), [])  # its own hello again
        self.assertEqual(p.supersede(hello("sense", launch="L2", op="bye")), [])
        self.assertEqual(p.supersede(hello("sense", launch="L2", node="/r2/sense")), [])  # another robot's launch
        self.assertFalse(p.starts_anew())
        self.assertIn("L1/sense", p.supersede(hello("sense", launch="L2"))[0])
        p.hello(hello("sense", launch="L2"), "realtime", {"r1"}, 1)
        self.assertFalse(p.starts_anew())  # L1/ctl still counts, and L2 lacks its own ctl
        p.supersede(hello("ctl", launch="L2"))
        p.hello(hello("ctl", launch="L2"), "realtime", {"r1"}, 1)
        self.assertEqual([x["launch"] for x in p.snapshot()["launches"]], ["L2"])
        self.assertTrue(p.starts_anew())
        self.assertFalse(p.starts_anew())  # once


class Prune(unittest.TestCase):
    def test_gone_node_dropped_after_3s(self):
        p = Participants()
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        self.assertEqual(p.prune({"/r1/sense"}, 1), [])
        self.assertEqual(p.prune(set(), 3.5), [])  # absent 2.5 s since last seen at 1
        self.assertEqual(len(p.prune(set(), 4.5)), 1)  # absent 3.5 s
        self.assertEqual(p.snapshot()["launches"], [])

    def test_stale_latched_hello_from_an_ended_box(self):
        p = Participants()
        p.hello(hello("sense"), "realtime", {"r1"}, 10)  # node never in the graph
        self.assertEqual(len(p.prune(set(), 13.1)), 1)


class Recheck(unittest.TestCase):
    def test_instance_removed_refuses_its_boxes(self):
        p = Participants()
        p.hello(hello("sense"), "realtime", {"r1"}, 0)
        lines = p.recheck("realtime", set())
        self.assertEqual(len(lines), 1)
        self.assertEqual(p.snapshot()["launches"], [])
        self.assertIn("does not exist", p.snapshot()["refused"][0]["problems"][0])


if __name__ == "__main__":
    unittest.main()
