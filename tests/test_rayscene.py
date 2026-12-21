"""Unit tests for the lidar's shapes (world/fw_world/rayscene.py) and rays (perception.Lidar), numpy only:
    python3 -m unittest tests/test_rayscene.py

Each shape is checked as a closed surface with its triangles facing out: its signed volume (divergence theorem)
is the shape's own. A ray caster in numpy (Moller-Trumbore) then checks that rays hit the shapes where they are.
"""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import rayscene as rs  # noqa: E402
from fw_world.perception import Lidar  # noqa: E402


def volume(v, t):
    a, b, c = v[t[:, 0]], v[t[:, 1]], v[t[:, 2]]
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6)


def polygon_area(r, n=rs.SEGMENTS):
    return n / 2 * r * r * math.sin(2 * math.pi / n)


def first_hit(v, t, o, d):
    """The nearest t > 0 along o + t d over the triangles, or inf."""
    best = math.inf
    for tri in t:
        a, b, c = v[tri]
        e1, e2 = b - a, c - a
        h = np.cross(d, e2)
        det = e1 @ h
        if abs(det) < 1e-12:
            continue
        s = o - a
        u = (s @ h) / det
        q = np.cross(s, e1)
        w = (d @ q) / det
        x = (e2 @ q) / det
        if u >= 0 and w >= 0 and u + w <= 1 and 1e-9 < x < best:
            best = x
    return best


class Shapes(unittest.TestCase):
    def test_box(self):
        v, t = rs.box((0.2, 0.13, 0.05))
        self.assertEqual((len(v), len(t)), (8, 12))
        self.assertAlmostEqual(volume(v, t), 8 * 0.2 * 0.13 * 0.05)

    def test_cylinder_on_each_axis(self):
        for axis, along in (("X", 0), ("Y", 1), ("Z", 2)):
            v, t = rs.cylinder(0.06, 0.04, axis)
            self.assertAlmostEqual(volume(v, t), polygon_area(0.06) * 0.04, msg=axis)
            self.assertAlmostEqual(float(v[:, along].max()), 0.02, msg=axis)  # its height lies along `axis`
            self.assertAlmostEqual(float(np.abs(v).max()), 0.06, msg=axis)

    def test_cone(self):
        v, t = rs.cone(0.5, 2.0)
        self.assertAlmostEqual(volume(v, t), polygon_area(0.5) * 2.0 / 3)

    def test_sphere_and_capsule(self):
        v, t = rs.sphere(1.0)
        self.assertGreater(volume(v, t), 0.9 * 4 / 3 * math.pi)
        self.assertLess(volume(v, t), 4 / 3 * math.pi)
        v, t = rs.capsule(0.1, 0.5, "X")
        self.assertAlmostEqual(float(v[:, 0].max()), 0.35)  # half the height and a radius out along x
        self.assertAlmostEqual(float(np.abs(v[:, 1:]).max()), 0.1)

    def test_plane(self):
        v, t = rs.plane("Z")
        n = np.cross(v[t[0, 1]] - v[t[0, 0]], v[t[0, 2]] - v[t[0, 0]])
        self.assertGreater(n[2], 0)  # facing +z
        self.assertEqual(float(np.abs(v[:, 2]).max()), 0.0)
        self.assertEqual(float(v[:, 0].max()), rs.PLANE_HALF)

    def test_mesh_fans(self):
        v, t = rs.mesh(np.zeros((9, 3)), [4, 5], list(range(9)))
        self.assertEqual(t.tolist(), [[0, 1, 2], [0, 2, 3], [4, 5, 6], [4, 6, 7], [4, 7, 8]])

    def test_merge_and_transform(self):
        a, b = rs.box((1, 1, 1)), rs.box((1, 1, 1))
        m = np.eye(4)
        m[0, 0], m[3, :3] = 2.0, (5.0, 0.0, 0.0)  # x twice as long, then 5 m along x (USD: row vectors)
        v, t = rs.merge([a, (rs.transform(b[0], m), b[1])])
        self.assertEqual((len(v), len(t)), (16, 24))
        self.assertAlmostEqual(volume(v, t), 8 + 16)
        self.assertEqual(float(v[:, 0].max()), 7.0)


class Rays(unittest.TestCase):
    def test_a_ray_hits_the_box_where_it_is(self):
        v, t = rs.box((0.5, 2.0, 0.5))
        v = v + (3.0, 0.0, 0.5)  # near face at x = 2.5
        self.assertAlmostEqual(first_hit(v, t, np.array([0.0, 0.0, 0.5]), np.array([1.0, 0.0, 0.0])), 2.5)
        v, t = rs.cylinder(0.06, 0.04, "Y")
        self.assertAlmostEqual(first_hit(v, t, np.array([0.0, -1.0, 0.0]), np.array([0.0, 1.0, 0.0])), 0.98)

    def test_one_ring(self):
        L = Lidar("lidar", {"kind": "lidar"}, "r1", None)
        self.assertEqual(L.dirs.shape, (360, 3))
        self.assertEqual(float(np.abs(L.dirs[:, 2]).max()), 0.0)  # level
        np.testing.assert_allclose(L.dirs[180], [1.0, 0.0, 0.0], atol=1e-12)  # azimuth 0 straight ahead
        self.assertAlmostEqual(L.angle_min, -math.pi)

    def test_channels(self):
        L = Lidar("lidar", {"kind": "lidar", "channels": 16, "samples": 90, "vertical_fov": 30}, "r1", None)
        self.assertEqual(L.dirs.shape, (16 * 90, 3))
        np.testing.assert_allclose(np.linalg.norm(L.dirs, axis=1), 1.0)
        el = np.degrees(np.arcsin(L.dirs[::90, 2]))  # each ring's first ray: from the lowest up
        # dirs are float32 (the Warp kernels take them): 1e-6 degree off, by how this machine's numpy takes arcsin
        np.testing.assert_allclose(el, np.linspace(-15, 15, 16), atol=1e-5)
        L = Lidar("lidar", {"kind": "lidar", "channels": 4}, "r1", None)
        self.assertAlmostEqual(float(np.degrees(np.arcsin(L.dirs[:, 2].max()))), 15.0)  # vertical_fov 30 by default

    def test_bad_entries(self):
        for e, says in (
            ({"channels": 2, "scan": True}, "channels must be 1"),
            ({"channels": 0}, "at least 1"),
            ({"range_min": 5, "range_max": 1}, "range_min"),
        ):
            with self.assertRaises(ValueError) as c:
                Lidar("lidar", {"kind": "lidar", **e}, "r1", None)
            self.assertIn(says, str(c.exception))

    def test_height_scanner_points_under_pitch_tilt(self):
        # Robot pitches 30 deg about +Y; yaw-aligned height_scanner casts straight down along world -Z from z=+2
        L = Lidar(
            "terrain",
            {
                "kind": "lidar",
                "pattern": "height_scanner",
                "size": [1.0, 0.01],
                "resolution": 0.5,
                "height": 2.0,
                "align": "yaw",
            },
            "r1",
            None,
        )
        pitch = math.radians(30.0)
        q_pitch = np.array([0.0, math.sin(pitch / 2), 0.0, math.cos(pitch / 2)], dtype=float)
        # All rays hit ground at distance 2.0 -> world hit points lie at z = 0 relative to sensor height 0
        ranges = np.full(L.n, 2.0, dtype=np.float32)
        pts_sensor = L.ranges_to_points(ranges, frame_q=q_pitch)
        # Rotating sensor-frame points back to world with q_pitch must recover z = 0 exactly
        from fw_world.core.sensor_math import rotate_many

        pts_world = rotate_many(q_pitch, pts_sensor)
        np.testing.assert_allclose(pts_world[:, 2], 0.0, atol=1e-5)
        np.testing.assert_allclose(pts_world[:, 0], L.origins[:, 0], atol=1e-5)

    def test_lidar_noise_determinism_and_stats(self):
        L = Lidar(
            "lidar",
            {
                "kind": "lidar",
                "samples": 4000,
                "range_min": 0.1,
                "range_max": 50.0,
                "noise": {"range": 0.05, "range_scale": 0.01, "angle": 0.5, "dropout": 0.1},
            },
            "r1",
            None,
        )
        raw = np.full(L.n, 10.0, dtype=np.float32)
        r1 = L.apply_noise(raw, np.random.default_rng(1234))
        r2 = L.apply_noise(raw, np.random.default_rng(1234))
        np.testing.assert_array_equal(r1, r2)
        valid = r1[np.isfinite(r1)]
        drop_rate = 1.0 - len(valid) / len(r1)
        self.assertAlmostEqual(drop_rate, 0.1, delta=0.03)
        # expected sigma = 0.05 + 0.01 * 10.0 = 0.15
        self.assertAlmostEqual(float(valid.mean()), 10.0, delta=0.03)
        self.assertAlmostEqual(float(valid.std()), 0.15, delta=0.03)

        # Angular perturbation preserves unit length and shifts directions
        _, d1 = L.next_cpu_rays(np.random.default_rng(7))
        _, d2 = L.next_cpu_rays(np.random.default_rng(7))
        np.testing.assert_allclose(d1, d2)
        np.testing.assert_allclose(np.linalg.norm(d1, axis=1), 1.0, atol=1e-5)
        angles_deg = np.degrees(np.arccos(np.clip((d1 * L.dirs).sum(axis=1), -1.0, 1.0)))
        self.assertGreater(float(angles_deg.mean()), 0.2)
        self.assertLess(float(angles_deg.mean()), 1.5)


if __name__ == "__main__":
    unittest.main()
