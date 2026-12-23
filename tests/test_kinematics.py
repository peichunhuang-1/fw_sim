"""Unit tests for world/fw_world/kinematics.py (numpy only):  python3 -m unittest tests/test_kinematics.py"""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import kinematics as km  # noqa: E402

G = (0.0, 0.0, -9.81)


def yaw(a):
    return np.array([0.0, 0.0, math.sin(a / 2), math.cos(a / 2)])


class Kinematics(unittest.TestCase):
    def test_rotate_yaw(self):
        np.testing.assert_allclose(km.rotate(yaw(math.pi / 2), [1, 0, 0]), [0, 1, 0], atol=1e-12)
        np.testing.assert_allclose(km.unrotate(yaw(math.pi / 2), [0, 1, 0]), [1, 0, 0], atol=1e-12)

    def test_relative_inverts_compose(self):
        p0, q0 = np.array([1.0, 2.0, 0.5]), yaw(0.7)
        p, q = km.compose(p0, q0, [0.3, -0.1, 0.2], yaw(-0.2))
        rp, rq = km.relative(p0, q0, p, q)
        np.testing.assert_allclose(rp, [0.3, -0.1, 0.2], atol=1e-12)
        np.testing.assert_allclose(rq, yaw(-0.2), atol=1e-12)

    def test_imu_at_rest_reads_gravity_up(self):
        s = km.frame_state([0, 0, 0.1, *yaw(1.0)], [0] * 6, [0, 0, 0], [0, 0, 0], [0, 0, 0, 1], [0] * 6)
        _, w, a = km.imu_reading(s, G)
        np.testing.assert_allclose(w, [0, 0, 0], atol=1e-12)
        np.testing.assert_allclose(a, [0, 0, 9.81], atol=1e-12)

    def test_offset_frame_on_spinning_link(self):
        # link spins at w about z through its com at the origin; a frame 0.5 m out along x
        w = 2.0
        s = km.frame_state([0, 0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, w], [0, 0, 0], [0.5, 0, 0], [0, 0, 0, 1], [0] * 6)
        np.testing.assert_allclose(s.p, [0.5, 0, 0], atol=1e-12)
        np.testing.assert_allclose(s.v, [0, 0.5 * w, 0], atol=1e-12)  # w x r
        np.testing.assert_allclose(s.a, [-0.5 * w * w, 0, 0], atol=1e-12)  # centripetal
        v, ang = km.body_twist(s)
        np.testing.assert_allclose(ang, [0, 0, w], atol=1e-12)

    def test_com_offset_moves_velocity_to_origin(self):
        # com 0.08 above the link origin, spinning about x: the origin moves opposite to the com's lever
        s = km.frame_state([0, 0, 0, 0, 0, 0, 1], [0, 0, 0, 1.0, 0, 0], [0, 0, 0.08], [0, 0, 0], [0, 0, 0, 1])
        np.testing.assert_allclose(s.v, np.cross([1.0, 0, 0], [0, 0, -0.08]), atol=1e-12)

    def test_body_twist_in_child_frame(self):
        s = km.frame_state([0, 0, 0, *yaw(math.pi / 2)], [0, 1.0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0, 1])
        v, _ = km.body_twist(s)
        np.testing.assert_allclose(v, [1.0, 0, 0], atol=1e-12)  # moving along world y = forward when facing y

    def test_navsat(self):
        o = (47.3977, 8.5456, 488.0)
        self.assertEqual(km.navsat((0, 0, 0), o), o)
        lat, lon, alt = km.navsat((100.0, 200.0, 3.0), o)  # 100 m east, 200 m north, 3 m up
        radius = 6378137.0  # fw inverts it exactly
        self.assertAlmostEqual(math.radians(lat - o[0]) * radius, 200.0, places=6)
        self.assertAlmostEqual(math.radians(lon - o[1]) * radius * math.cos(math.radians(o[0])), 100.0, places=6)
        self.assertAlmostEqual(alt, 491.0)


if __name__ == "__main__":
    unittest.main()
