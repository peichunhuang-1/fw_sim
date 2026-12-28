"""The convex pieces that a model collides as (authoring/solids.py): the same solid however it is written, and one that
holds all of what it is made from. Hypothesis draws the shapes and how they are moved."""

from __future__ import annotations

import math
import sys
import threading
import time
import types
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "world"))

try:
    import numpy as np
    import trimesh
    from hypothesis import given, settings
    from hypothesis import strategies as st
    from scipy.spatial.transform import Rotation

    from fw_world.authoring import solids
    from fw_world.authoring.mesh import Mesh, joined
    from fw_world.authoring.solids import MOST_CORNERS, MOST_PIECES, THIN, Solid
except ImportError as e:
    raise unittest.SkipTest(f"needs hypothesis and the authoring extra (pip install -e '.[dev,authoring]'): {e}") from e

DIRECTIONS = np.vstack([np.eye(3), -np.eye(3), np.random.default_rng(1).normal(size=(60, 3))])


def moving(turn: Any = (0, 0, 0), at: Any = (0, 0, 0), scale: Any = (1, 1, 1)) -> np.ndarray:
    m = np.eye(4)
    m[:3, :3] = np.diag(scale) @ Rotation.from_rotvec(turn).as_matrix().T
    m[3, :3] = at
    return m


def furthest(solid: Solid, ways: np.ndarray) -> np.ndarray:
    """How far a solid goes in each of some directions, of whatever length: by which a convex one is known."""
    if solid.kind == "hull":
        return (solid.points @ ways.T).max(axis=0)
    own = ways @ solid.place[:3, :3].T
    middle = ways @ solid.place[3, :3]
    if solid.kind == "box":
        return middle + np.abs(own) @ np.array(solid.size)
    radius, *half = solid.size
    long = half[0] * np.abs(own[:, 2]) if half else 0
    return middle + long + radius * np.linalg.norm(own[:, :2] if solid.kind == "cylinder" else own, axis=1)


def box_mesh(size: Any, m: np.ndarray | None = None, color: Any = (0.5, 0.5, 0.5)) -> Mesh:
    made = trimesh.creation.box(extents=size)
    mesh = Mesh(np.asarray(made.vertices), np.asarray(made.faces), np.tile(color, (len(made.faces), 1)))
    return mesh if m is None else mesh.moved(m)


def tray(thick: float = 0.02) -> list[Mesh]:
    """Five boards around what is hollow, 0.6 x 0.4 x 0.2, open at the top."""
    boards = [((0.6, 0.4, thick), (0, 0, thick / 2))]
    boards += [((thick, 0.4, 0.2), (x, 0, 0.1)) for x in (-0.3 + thick / 2, 0.3 - thick / 2)]
    boards += [((0.6, thick, 0.2), (0, y, 0.1)) for y in (-0.2 + thick / 2, 0.2 - thick / 2)]
    return [box_mesh(size, moving(at=at)) for size, at in boards]


def in_one_piece(boards: list[Mesh]) -> Mesh:
    """The tray as somebody would model it, with one skin: a box with a hole that is a smaller one."""
    outside, hole = (
        box_mesh((0.6, 0.4, 0.2), moving(at=(0, 0, 0.1))),
        box_mesh((0.56, 0.36, 0.18), moving(at=(0, 0, 0.11))),
    )
    rim = outside.verts[outside.verts[:, 2] > 0.19], hole.verts[hole.verts[:, 2] > 0.19]
    walls = [mesh.part(np.flatnonzero(mesh.verts[mesh.faces][:, :, 2].min(axis=1) < 0.19)) for mesh in (outside, hole)]
    walls[1].faces = walls[1].faces[:, ::-1]
    order = [sorted(range(4), key=lambda i: math.atan2(some[i, 1], some[i, 0])) for some in rim]
    corners = np.vstack([rim[0][order[0]], rim[1][order[1]]])
    faces = [f for i in range(4) for f in ([i, (i + 1) % 4, 4 + i], [(i + 1) % 4, 4 + (i + 1) % 4, 4 + i])]
    top = Mesh(corners, np.array(faces), np.full((8, 3), 0.5))
    return joined([*walls, top])


def holds(solid: Solid, point: Any) -> bool:
    return bool((np.asarray(point) @ DIRECTIONS.T <= furthest(solid, DIRECTIONS) + 1e-9).all())


numbers = st.floats(-1, 1).map(lambda v: round(v, 3))
points = st.tuples(numbers, numbers, numbers)
turns = st.one_of(st.just((0, 0, 0)), st.tuples(*[st.floats(-math.pi, math.pi).map(lambda v: round(v, 3))] * 3))
sides = st.floats(0.01, 1).map(lambda v: round(v, 3))
places = st.builds(moving, turns, points)
shapes = st.one_of(
    st.builds(Solid, st.just("box"), st.tuples(sides, sides, sides), places),
    st.builds(Solid, st.just("sphere"), st.tuples(sides), places),
    st.builds(Solid, st.sampled_from(["cylinder", "capsule"]), st.tuples(sides, sides), places),
)
blocks = st.tuples(
    st.tuples(*[st.integers(0, 3)] * 3), st.tuples(*[st.integers(1, 2)] * 3)
)  # where it begins, its size
signs = st.sampled_from([1.0, -1.0])
one_scale = st.builds(lambda s, x, y, z: (s * x, s * y, s * z), st.floats(0.1, 10), signs, signs, signs)


class Shapes(unittest.TestCase):
    def assert_same(self, got: Solid, solid: Solid, m: np.ndarray, near: float) -> None:
        """What is `got` goes as far in every direction as `solid` does after `m`."""
        want = furthest(solid, DIRECTIONS @ m[:3, :3].T) + DIRECTIONS @ m[3, :3]
        size = float((want[:3] + want[3:6]).max())
        np.testing.assert_allclose(furthest(got, DIRECTIONS), want, atol=near * size * 3)

    @given(shapes, st.builds(moving, turns, points, one_scale))
    def test_a_simple_shape_stays_one_after_a_turn_a_mirror_and_a_scale(self, solid, m):
        got = solid.moved(m).settled()
        self.assertEqual(got.kind, solid.kind)
        self.assert_same(got, solid, m, 1e-9)
        np.testing.assert_allclose(got.place[:3, :3] @ got.place[:3, :3].T, np.eye(3), atol=1e-9)
        self.assertGreater(np.linalg.det(got.place[:3, :3]), 0, "a simulator turns a shape, and mirrors none")
        np.testing.assert_allclose(got.volume, solid.volume * abs(np.linalg.det(m[:3, :3])), rtol=1e-9)
        np.testing.assert_allclose(Rotation.from_quat(got.quat).as_matrix().T, got.place[:3, :3], atol=1e-9)

    @settings(deadline=None)
    @given(shapes, turns, st.tuples(*[st.floats(0.2, 3)] * 3), turns)
    def test_one_that_is_stretched_is_what_that_makes_of_it(self, solid, before, scale, after):
        m = moving(before) @ moving(scale=scale) @ moving(after)
        got = solid.moved(m).settled()
        self.assert_same(got, solid, m, 0.02)  # what is round has corners then, and what is nearly a box is one

    def test_what_is_as_long_across_its_axis_as_before_is_still_round(self):
        for kind, scale, same in (
            ("cylinder", (2, 2, 5), "cylinder"),
            ("cylinder", (2, 3, 2), "hull"),
            ("capsule", (1, 1, 2), "hull"),
            ("sphere", (1, 1, 2), "hull"),
            ("box", (1, 2, 3), "box"),
        ):
            size = {"box": (0.1, 0.2, 0.3), "sphere": (0.1,)}.get(kind, (0.1, 0.3))
            self.assertEqual(Solid(kind, size).moved(moving(scale=scale)).settled().kind, same, (kind, scale))

    @given(shapes)
    def test_its_reach_and_what_it_holds(self, solid):
        far = furthest(solid, DIRECTIONS)
        np.testing.assert_allclose(solid.reach, [-far[3:6], far[:3]], atol=1e-9)
        made = trimesh.convex.convex_hull(solid.triangles()[0])
        np.testing.assert_allclose(made.volume, solid.volume, rtol=0.05)  # 24 corners around are not quite round


class Hulls(unittest.TestCase):
    @settings(deadline=None)
    @given(st.tuples(*[st.floats(0.002, 2)] * 3), st.builds(moving, turns, points))
    def test_the_corners_of_a_box_are_a_box(self, size, m):
        got = solids.hull(box_mesh(size, m).verts)
        self.assertEqual(got.kind, "box")
        whole = Solid("box", tuple(it / 2 for it in size))
        np.testing.assert_allclose(
            furthest(got, DIRECTIONS), furthest(whole, DIRECTIONS @ m[:3, :3].T) + DIRECTIONS @ m[3, :3], atol=1e-6
        )

    def test_corners_that_are_there_twice_and_not_quite_in_one_place(self):
        """As a file has those of each face, rounded: between them a hull has faces without an area."""
        for size in ((0.6, 0.4, 0.5), (1, 0.3, 0.7), (0.1, 0.2, 0.3)):
            corners = box_mesh(size).verts
            with np.errstate(all="raise"):
                got = solids.hull(np.vstack([corners, corners + 1e-9]))
            self.assertEqual(got.kind, "box")
            np.testing.assert_allclose(got.size, np.array(size) / 2, atol=1e-6)

    @settings(deadline=None)
    @given(st.lists(points, min_size=1, max_size=40))
    def test_it_holds_every_point_and_is_nowhere_much_larger(self, some):
        """However they lie: in one place, on a line or in a plane it is as thick as a simulator needs."""
        verts = np.array(some, dtype=float)
        got = solids.hull(verts)
        far, want = furthest(got, DIRECTIONS), (verts @ DIRECTIONS.T).max(axis=0)
        length = np.linalg.norm(DIRECTIONS, axis=1)
        self.assertTrue((far >= want - 1e-6 * length).all())
        if got.kind == "hull":
            self.assertTrue((far <= want + 2 * THIN * length).all())
        self.assertGreaterEqual(got.volume, 0.9 * THIN**3)

    def test_what_is_hardly_rounded_is_a_box_and_a_wedge_is_none(self):
        edge = np.array(
            [
                [x * a, y * b, z * c]
                for x in (-1, 1)
                for y in (-1, 1)
                for z in (-1, 1)
                for a, b, c in ((1, 0.98, 0.98), (0.98, 1, 0.98), (0.98, 0.98, 1))
            ]
        )
        self.assertEqual(solids.hull(edge).kind, "box")
        self.assertEqual(solids.hull(box_mesh((1, 1, 1)).verts[:7]).kind, "hull")
        self.assertEqual(solids.hull(trimesh.creation.cylinder(0.5, 1, sections=8).vertices).kind, "hull")

    @settings(deadline=None)
    @given(st.tuples(*[st.floats(0.01, 2)] * 3), turns, st.lists(points, max_size=20))
    def test_the_box_around_points_lies_as_what_they_are_of_does(self, size, turn, more):
        """A box is found however it is turned; of anything else it holds every point, and is none that is larger than the
        one along the axes."""
        corners = box_mesh(size, moving(turn)).verts
        got = solids.box_around(corners)
        self.assertLessEqual(got.volume, 1.03 * float(np.prod(size)))
        for some in (corners, np.array([*corners, *more]), np.array(more or [(0, 0, 0)], dtype=float)):
            got = solids.box_around(some)
            self.assertEqual(got.kind, "box")
            self.assertTrue((furthest(got, DIRECTIONS) >= (some @ DIRECTIONS.T).max(axis=0) - 1e-6).all())
            along = solids.box(some.min(axis=0), some.max(axis=0))
            self.assertLessEqual(got.volume, along.volume * (1 + 1e-9))

    def test_the_box_around_what_has_no_sides_across_each_other_is_along_the_axes(self):
        """A cone that stands: a smaller one would lie askew, and stand on an edge."""
        for made in (
            trimesh.creation.cone(0.5, 1),
            trimesh.creation.cylinder(0.5, 1),
            trimesh.creation.icosphere(2, 0.5),
        ):
            got = solids.box_around(np.asarray(made.vertices))
            np.testing.assert_allclose(got.place[:3, :3], np.eye(3), err_msg=str(made.extents))
            np.testing.assert_allclose(got.size, made.extents / 2)

    def test_one_with_many_corners_is_as_good_as_round(self):
        ball = trimesh.creation.icosphere(subdivisions=4, radius=0.5)
        got = solids.hull(ball.vertices)
        self.assertLessEqual(len(got.points), MOST_CORNERS)
        self.assertGreater(got.volume, 0.97 * ball.volume)


class OfMeshes(unittest.TestCase):
    def test_what_is_not_joined_is_apart(self):
        boards = tray()
        self.assertEqual(len(solids.separate(joined(boards))), 5)
        one = in_one_piece(boards)
        self.assertEqual(len(solids.separate(one)), 1)
        loose = Mesh(one.verts[one.faces].reshape(-1, 3), np.arange(len(one.faces) * 3).reshape(-1, 3), one.face_rgb)
        self.assertEqual(len(solids.separate(loose)), 1, "its faces share corners by where these are")

    @settings(deadline=None)
    @given(st.lists(blocks, min_size=1, max_size=10), st.builds(moving, turns, points), st.booleans(), st.booleans())
    def test_blocks_are_apart_however_they_touch(self, some, m, soup, inside_out):
        """On a grid as coarse as this one most have corners, edges and faces where others have them."""
        apart: list[Any] = []
        for low, size in some:  # each that is in none of those before it
            if all(any(a + b <= c or c + d <= a for a, b, c, d in zip(low, size, *it)) for it in apart):
                apart.append((low, size))
        boxes = [box_mesh(size, moving(at=np.add(low, np.array(size) / 2))) for low, size in apart]
        whole = joined(boxes).moved(m)
        if soup:  # each face with corners of its own, as those are in a file that has hard edges
            corners = whole.verts[whole.faces].reshape(-1, 3)
            whole = Mesh(corners, np.arange(len(corners)).reshape(-1, 3), whole.face_rgb)
        if inside_out:
            whole.faces = whole.faces[:, ::-1]
        each = solids.separate(whole)
        self.assertEqual([len(it.faces) for it in each], [12] * len(boxes))
        sizes = [round(solids.hull(it.verts).volume, 6) for it in each]
        self.assertEqual(sorted(sizes), sorted(float(np.prod(size)) for _, size in apart))

    def test_a_tray_of_boards_is_hollow_and_a_box_around_it_is_not(self):
        boards, inside = tray(), (0, 0, 0.1)
        for collision, many, hollow in (
            ("pieces", 5, True),
            ("coacd", 5, True),
            ("box", 1, False),
            ("convex_hull", 1, False),
            ("none", 0, True),
        ):
            got = solids.of_meshes(boards, collision)
            self.assertEqual((len(got), not any(holds(it, inside) for it in got)), (many, hollow), collision)
            self.assertEqual({it.kind for it in got} - {"box"}, set(), collision)
        with self.assertRaisesRegex(ValueError, "collision must be one of pieces, coacd, "):
            solids.of_meshes(boards, "mesh")

    def test_there_are_at_most_so_many_and_they_hold_all_of_it(self):
        many = [box_mesh((0.01, 0.01, 0.01), moving(at=(x * 0.1, y * 0.1, 0))) for x in range(10) for y in range(10)]
        many.append(box_mesh((1, 1, 0.01), moving(at=(0.45, 0.45, -0.2))))
        got = solids.of_meshes(many, "pieces")
        self.assertLessEqual(len(got), MOST_PIECES)
        for mesh in many:
            self.assertTrue(any(all(holds(it, v) for v in mesh.verts) for it in got))

    def test_what_is_inside_another_is_left_out(self):
        board, screw = box_mesh((1, 1, 0.1)), box_mesh((0.02, 0.02, 0.05))
        self.assertEqual(len(solids.of_meshes([screw, board], "pieces")), 1)
        self.assertEqual(
            len(solids.of_meshes([screw.moved(moving(at=(0, 0, 0.05))), board], "pieces")), 2, "it stands out"
        )

    def test_what_is_hollow_in_one_piece_is_cut_where_that_can_be(self):
        """By CoACD, which need not be there: then it is known that it is filled."""
        one, filled = in_one_piece(tray()), []
        cut = types.SimpleNamespace(
            Mesh=lambda verts, faces: (verts, faces),
            set_log_level=lambda _: None,
            run_coacd=lambda mesh, **_: [(it.verts, it.faces) for it in tray()],
        )
        with unittest.mock.patch.dict(sys.modules, coacd=cut):
            got = solids.of_meshes([one], "coacd", filled)
            self.assertEqual((len(got), filled), (5, []))
            self.assertEqual(len(solids.of_meshes(tray(), "coacd", filled)), 5, "what is convex is not cut")
        with unittest.mock.patch.dict(sys.modules, coacd=None):
            [got] = solids.of_meshes([one], "coacd", filled)
            self.assertTrue(holds(got, (0, 0, 0.1)))
            self.assertEqual(len(filled), 1)

    def test_much_that_is_hollow_is_cut_side_by_side(self):
        """The last to be done is not the last of what comes out."""
        both = threading.Barrier(2, timeout=10)
        trays = [in_one_piece(tray()).moved(moving(at=(x, 0, 0))) for x in (0, 5)]

        def cut(mesh: Any, **_: Any) -> list[Any]:
            both.wait()
            if mesh[0][:, 0].max() < 2:
                time.sleep(0.05)
            return [mesh]

        fake = types.SimpleNamespace(Mesh=lambda *it: it, set_log_level=lambda _: None, run_coacd=cut)
        with unittest.mock.patch.dict(sys.modules, coacd=fake):
            got = solids.of_meshes(trays, "coacd")
        self.assertEqual([round(float(it.reach[:, 0].mean())) for it in got], [0, 5])

    def test_coacd_itself(self):
        try:
            import coacd  # noqa: F401
        except ImportError:
            self.skipTest("coacd is not installed (pip install coacd)")
        got = solids.of_meshes([in_one_piece(tray(0.02))], "coacd")
        self.assertGreater(len(got), 3)
        self.assertFalse(any(holds(it, (0, 0, 0.12)) for it in got), "it is still hollow")
        reach = np.array([it.reach for it in got])
        np.testing.assert_allclose(
            [reach[:, 0].min(axis=0), reach[:, 1].max(axis=0)], [(-0.3, -0.2, 0), (0.3, 0.2, 0.2)], atol=0.01
        )


if __name__ == "__main__":
    unittest.main()
