"""Unit tests for shared fw_world helpers (common.py and kinematics yaw utilities)."""

import math
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import common, kinematics


class CommonHelpers(unittest.TestCase):
    def test_is_finite_number(self):
        self.assertTrue(common.is_finite_number(0))
        self.assertTrue(common.is_finite_number(3.14))
        self.assertFalse(common.is_finite_number(True))
        self.assertFalse(common.is_finite_number(False))
        self.assertFalse(common.is_finite_number(float("nan")))
        self.assertFalse(common.is_finite_number(float("inf")))
        self.assertFalse(common.is_finite_number("1"))

    def test_parse_vec3(self):
        self.assertEqual(common.parse_vec3([1, 2.5, -3], "pos"), [1.0, 2.5, -3.0])
        with self.assertRaises(ValueError):
            common.parse_vec3([1, 2], "pos")
        with self.assertRaises(ValueError):
            common.parse_vec3([1, 0, 1], "box", positive=True)
        with self.assertRaises(ValueError):
            common.parse_vec3([True, 1, 1], "pos")

    def test_warn_once_mixin(self):
        class Dummy(common.WarnOnceMixin):
            def __init__(self):
                self.warned = set()
                self.messages = []

            def log(self, text, level="info"):
                self.messages.append((level, text))

        d = Dummy()
        d.warn_once("k1", "first")
        d.warn_once("k1", "duplicate")
        d.warn_once("k2", "second")
        self.assertEqual(d.messages, [("warn", "first"), ("warn", "second")])

    def test_step_metrics(self):
        m = common.StepMetrics(
            steps=10, apply=0.01, step=0.02, publish=0.03, renders=2, render=0.04, scans=4, lidar=0.002
        )
        self.assertEqual(
            m.means(0.5),
            {
                "step_ms": 2.0,
                "apply_ms": 1.0,
                "publish_ms": 3.0,
                "lidar_ms": 0.5,
                "render_ms": 20.0,
                "renders_per_s": 4.0,
            },
        )
        m.reset()
        self.assertEqual((m.steps, set(m.means(1.0).values())), (0, {0.0}))

    def test_yaw_roundtrip_in_kinematics(self):
        for deg in (-135.0, -45.0, 0.0, 30.0, 90.0):
            rad = math.radians(deg)
            q = kinematics.yaw_quat(rad)
            self.assertAlmostEqual(kinematics.yaw_of(q), rad, places=6)


if __name__ == "__main__":
    unittest.main()
