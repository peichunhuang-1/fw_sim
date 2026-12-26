"""A model file with an object's scale, mass, colour and collision in it (core/mjcf.py)."""

import os
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "world")]
from backend_contract import write_cube
from fw_world.backends.base import configure_headless_gl

try:
    configure_headless_gl("MUJOCO_GL")
    import mujoco
except ImportError:
    mujoco = None

TABLE = """<mujoco model="table">
  <worldbody>
    <geom name="foot" type="cylinder" size="0.1 0.4" pos="0 0 0.4" rgba="0.2 0.1 0 1" mass="4"/>
    <geom name="top" type="box" size="0.5 0.3 0.05" pos="0 0 0.85" density="100"/>
    <geom name="knob" type="sphere" size="0.02" pos="0.4 0 0.92"/>
    <body name="drawer" pos="0.1 0 0.7" quat="0.7071068 0 0 0.7071068"><geom type="box" size="0.1 0.2 0.05"/></body>
  </worldbody>
</mujoco>
"""


@unittest.skipUnless(mujoco, "mujoco is not installed")
class ObjectModel(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.said: list = []

    def model(self, text: str = TABLE, **o):
        from fw_world.core.mjcf import object_model

        path = os.path.join(self.folder, "table.xml")
        Path(path).write_text(text)
        return object_model(mujoco, path, o, self.said.append)

    def test_every_part_is_scaled(self):
        m = self.model(scale=[2.0, 2.0, 2.0]).compile()
        foot, top, knob = (m.geom(f"model/{n}") for n in ("foot", "top", "knob"))
        np.testing.assert_allclose((foot.size, foot.pos), ((0.2, 0.8, 0.0), (0.0, 0.0, 0.8)), atol=1e-9)
        np.testing.assert_allclose((top.size, top.pos), ((1.0, 0.6, 0.1), (0.0, 0.0, 1.7)), atol=1e-9)
        np.testing.assert_allclose(knob.size[0], 0.04)
        np.testing.assert_allclose(m.body("model/drawer").pos, (0.2, 0.0, 1.4), atol=1e-9)
        self.assertEqual(self.said, [])

    def test_a_scale_along_one_axis_says_that_turned_parts_are_only_near_it(self):
        self.model(scale=[2.0, 1.0, 1.0])
        self.assertIn("turned", self.said[0])

    def test_it_stands_still_or_falls_with_its_mass(self):
        self.assertEqual(self.model().compile().njnt, 0)
        m = self.model(static=False).compile()
        self.assertEqual((m.njnt, m.jnt_type[0]), (1, mujoco.mjtJoint.mjJNT_FREE))
        heavier = self.model(static=False, mass=30.0).compile()
        self.assertAlmostEqual(float(heavier.body_subtreemass[1]), 30.0, places=6)
        share = float(m.body_mass[1] / m.body_subtreemass[1])
        self.assertAlmostEqual(float(heavier.body_mass[1]) / 30.0, share, places=6, msg="each part of it its share")

    def test_the_colour_is_for_what_has_none(self):
        m = self.model(color=[1.0, 0.0, 0.0]).compile()
        np.testing.assert_allclose(m.geom("model/top").rgba, (1, 0, 0, 1))
        np.testing.assert_allclose(m.geom("model/foot").rgba, (0.2, 0.1, 0, 1), atol=1e-6)

    def test_without_collision_nothing_touches_it(self):
        m = self.model(collision="none").compile()
        self.assertFalse(np.any(m.geom_contype) or np.any(m.geom_conaffinity))

    def test_what_moves_and_collides_as_nothing_has_a_mass(self):
        """By its geoms it has none, and MuJoCo takes no such body. In Isaac it is the same (tests/test_isaac_usd.py)."""
        text = """<mujoco><worldbody>
          <geom type="box" size="0.5 0.05 0.5" pos="0 0 1" contype="0" conaffinity="0" density="0"/>
        </worldbody></mujoco>"""
        for o, mass, inertia, middle in (
            ({}, 100, (8.416667, 16.666667, 8.416667), (0, 0, 1)),
            ({"mass": 3.0}, 3, (0.2525, 0.5, 0.2525), (0, 0, 1)),
            ({"mass": 12.0, "scale": [1.0, 1.0, 2.0]}, 12, (4.01, 5.0, 1.01), (0, 0, 2)),
        ):
            with self.subTest(o):
                m = self.model(text, static=False, **o).compile()
                self.assertAlmostEqual(float(m.body_mass[1]), mass, places=5)
                np.testing.assert_allclose(sorted(m.body_inertia[1]), sorted(inertia), rtol=1e-5)
                np.testing.assert_allclose(m.body_ipos[1], middle, atol=1e-6)

    def test_a_body_with_nothing_on_it_moves_between_two_joints(self):
        from fw_world.core.bodies import assemble
        from fw_world.core.mjcf import mechanism_model
        from fw_world.world_schema import object_spec

        hinge = {"type": "hinge"}
        sign = {"box": [1, 0.1, 1], "joint": {**hinge, "axis": [1, 0, 0]}, "mass": 2}
        [root] = assemble({"o": object_spec("o", {"joint": hinge, "group": {"sign": sign}})})
        m = mechanism_model(mujoco, root, self.said.append).compile()
        self.assertEqual({m.body(i).name: round(m.body_mass[i], 6) for i in range(2, 4)}, {"o": 1, "o/sign": 2})

    def test_the_file_written_for_genesis_is_whole_wherever_it_is(self):
        from fw_world.core.mjcf import object_model, written

        cube = write_cube(self.folder)["mujoco"]
        spec = object_model(mujoco, cube, {"scale": [1, 1, 3], "static": False, "mass": 2.0}, self.said.append)
        with tempfile.TemporaryDirectory() as elsewhere:
            path = written(spec, Path(elsewhere) / "objects")
            m = mujoco.MjModel.from_xml_path(path)
            self.assertAlmostEqual(float(m.body_mass[1]), 2.0, places=5)
            self.assertAlmostEqual(float(np.ptp(m.mesh_vert[:, 2])), 1.5, places=5)
            again = object_model(mujoco, cube, {"scale": [1, 1, 3], "static": False, "mass": 2.0}, self.said.append)
            self.assertEqual(written(again, Path(elsewhere) / "objects"), path, "the same object, the same file")


if __name__ == "__main__":
    unittest.main()
