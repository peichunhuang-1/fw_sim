"""The lidar's shapes (world/fw_world/rayscene.py) and rays (lidar.py), numpy only, and where warp casts them.

Each shape is checked as a closed surface with its triangles facing out: its signed volume (divergence theorem)
is the shape's own. A ray caster in numpy (Moller-Trumbore) then checks that rays hit the shapes where they are.
"""

import importlib.util
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import rayscene as rs
from fw_world.backends.base import CPU_WORK, WarpLidars
from fw_world.core.sensor_math import rotate_many
from fw_world.lidar import Lidar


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
        _, t = rs.mesh(np.zeros((9, 3)), [4, 5], list(range(9)))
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


def lidar(**entry):
    return Lidar("lidar", {"kind": "lidar", **entry}, "r1")


ORIGIN, LEVEL = np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0])


class LidarRays(unittest.TestCase):
    def test_one_ring(self):
        start, dirs = lidar().world_rays(ORIGIN, LEVEL)
        self.assertEqual((start.shape, dirs.shape), ((3,), (360, 3)))
        self.assertEqual(float(np.abs(dirs[:, 2]).max()), 0.0)  # level
        np.testing.assert_allclose(dirs[180], [1.0, 0.0, 0.0], atol=1e-12)  # azimuth 0 straight ahead
        self.assertAlmostEqual(lidar().pattern.angle_min, -math.pi)

    def test_channels(self):
        L = lidar(channels=16, samples=90, vertical_fov=30)
        _, dirs = L.world_rays(ORIGIN, LEVEL)
        self.assertEqual((L.n, L.pattern.channels), (16 * 90, 16))
        np.testing.assert_allclose(np.linalg.norm(dirs, axis=1), 1.0, atol=1e-6)
        el = np.degrees(np.arcsin(dirs[::90, 2]))  # each ring's first ray: from the lowest up
        # the table is float32 (the Warp kernels take it): 1e-6 degree off, by how this machine's numpy takes arcsin
        np.testing.assert_allclose(el, np.linspace(-15, 15, 16), atol=1e-5)
        _, dirs = lidar(channels=4).world_rays(ORIGIN, LEVEL)
        self.assertAlmostEqual(float(np.degrees(np.arcsin(dirs[:, 2].max()))), 15.0, places=5)  # 30 by default

    def test_the_rays_turn_with_the_frame(self):
        yaw90 = np.array([0.0, 0.0, math.sin(math.pi / 4), math.cos(math.pi / 4)])
        start, dirs = lidar(samples=4).world_rays(np.array([1.0, 2.0, 3.0]), yaw90)
        np.testing.assert_allclose(start, [1.0, 2.0, 3.0])
        np.testing.assert_allclose(dirs[2], [0.0, 1.0, 0.0], atol=1e-7)

    def test_a_height_scanner_stays_level_on_a_robot_that_pitches(self):
        L = lidar(pattern="height_scanner", size=[1.0, 0.01], resolution=0.5, height=2.0, align="yaw")
        pitch = math.radians(30.0)
        q = np.array([0.0, math.sin(pitch / 2), 0.0, math.cos(pitch / 2)])
        start, dirs = L.world_rays(ORIGIN, q)
        np.testing.assert_allclose(dirs, np.tile([0.0, 0.0, -1.0], (L.n, 1)), atol=1e-12)
        np.testing.assert_allclose(start[:, 2], 2.0)
        points = L.points(np.full(L.n, 2.0, dtype=np.float32))  # the ground, as high as the robot's frame
        in_world = rotate_many(q, points)
        np.testing.assert_allclose(in_world[:, 2], 0.0, atol=1e-5)
        np.testing.assert_allclose(in_world[:, 0], start[:, 0], atol=1e-5)

    def test_points_are_of_the_rays_that_hit(self):
        L = lidar(samples=4)
        L.world_rays(ORIGIN, LEVEL)
        points = L.points(np.array([np.inf, np.inf, 2.0, 3.0], dtype=np.float32))
        np.testing.assert_allclose(points, [[2.0, 0.0, 0.0], [0.0, 3.0, 0.0]], atol=1e-6)
        self.assertEqual(points.dtype, np.float32)

    def test_noise_of_the_ranges(self):
        L = lidar(
            samples=4000, range_min=0.1, range_max=50.0, noise={"range": 0.05, "range_scale": 0.01, "dropout": 0.1}
        )
        raw = np.full(L.n, 10.0, dtype=np.float32)
        r1, r2 = (L.apply_noise(raw, np.random.default_rng(1234)) for _ in range(2))
        np.testing.assert_array_equal(r1, r2)
        seen = r1[np.isfinite(r1)]  # sigma = 0.05 + 0.01 * 10 m
        self.assertAlmostEqual(1.0 - len(seen) / len(r1), 0.1, delta=0.03)
        self.assertAlmostEqual(float(seen.mean()), 10.0, delta=0.03)
        self.assertAlmostEqual(float(seen.std()), 0.15, delta=0.03)
        np.testing.assert_array_equal(raw, 10.0)

    def test_noise_of_the_directions(self):
        exact, L = lidar(samples=1000), lidar(samples=1000, noise={"angle": 0.5})
        (_, d0), (_, d1), (_, d2) = (x.world_rays(ORIGIN, LEVEL, np.random.default_rng(7)) for x in (exact, L, L))
        np.testing.assert_array_equal(d1, d2)
        np.testing.assert_allclose(np.linalg.norm(d1, axis=1), 1.0, atol=1e-5)
        off = np.degrees(np.arccos(np.clip((d1 * d0).sum(axis=1), -1.0, 1.0)))
        self.assertAlmostEqual(float(off.mean()), 0.5 * math.sqrt(math.pi / 2), delta=0.05)  # Rayleigh's mean


@unittest.skipUnless(importlib.util.find_spec("warp"), "needs warp-lang")
class CastByWarp(unittest.TestCase):
    """A wall 3 m ahead and a robot of two boxes, r2, that moves; the lidar is r1's, 0.5 m up."""

    def setUp(self):
        self.said: list[str] = []
        self.at = 0.0  # where r2 is, on y
        self.moving = [(*rs.box((0.2, 0.2, 0.5)), 0), (*rs.box((0.1, 0.1, 0.1)), 1)]
        self.lidars = WarpLidars(self.shapes, lambda _key, text: self.said.append(text))
        self.rng = np.random.default_rng(0)

    def shapes(self):
        v, t = rs.box((0.1, 5.0, 2.0))
        where = np.array([[2.0, 0.0, 0.5, 0, 0, 0, 1], [1.0, -3.0, 0.5, 0, 0, 0, 1]], dtype=np.float32)
        return [(v + (3.1, 0.0, 0.0), t)], {"r2": (self.moving, lambda: where + (0, self.at, 0, 0, 0, 0, 0))}

    def scan(self, L: Lidar, k: int) -> np.ndarray:
        ranges = self.lidars.ranges(L, np.array([0.0, 0.0, 0.5]), LEVEL, k, self.rng)
        assert ranges is not None, self.said
        return ranges

    def test_what_moves_is_seen_where_it_is_and_a_scan_stays_as_it_was(self):
        L = lidar(samples=360)
        before = self.scan(L, 1)
        self.at = 1.0
        after = self.scan(L, 2)
        self.assertAlmostEqual(float(before[180]), 1.8, places=4)  # r2, straight ahead
        self.assertAlmostEqual(float(after[180]), 3.0, places=4)  # gone from there: the wall
        self.assertEqual(float(after[0]), math.inf)

    def test_a_scan_is_cast_on_the_cpu_until_one_is_too_large_for_it(self):
        import warp as wp

        small, large = lidar(samples=360), lidar(samples=1024, channels=CPU_WORK // 1024, vertical_fov=30)
        on_cpu = self.scan(small, 1)
        self.assertRegex(self.said[-1], "lidar scene: 36 triangles .* on cpu")
        self.scan(large, 1)
        self.assertRegex(self.said[-1], " on cuda:0" if wp.is_cuda_available() else " on cpu")
        np.testing.assert_allclose(self.scan(small, 1), on_cpu, atol=1e-4)

    def test_what_moves_counts_too(self):
        import warp as wp

        self.moving = [(*rs.sphere(0.5, n=140), 0)]
        self.scan(lidar(samples=8), 1)
        self.assertRegex(self.said[-1], " on cuda:0" if wp.is_cuda_available() else " on cpu")


if __name__ == "__main__":
    unittest.main()
