"""A model file with an object's scale, mass, colour and collision in it (core/mjcf.py)."""

import itertools
import os
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "world")]
from backend_contract import write_cube, write_flap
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

    def test_what_is_on_a_joint_of_what_stands_still_has_play(self):
        """All round and however its shape is given, less where it is thin, and it is where it was and weighs what it did.
        PhysX is told so (tests/test_isaac_usd.py)."""
        corners = [(x, y, z) for x in (1.0, 1.2) for y in (2.0, 2.4) for z in (3.0, 3.1)]
        faces = "f 1 2 4 3\nf 5 7 8 6\nf 1 5 6 2\nf 3 4 8 7\nf 1 3 7 5\nf 2 6 8 4\n"
        Path(self.folder, "brick.obj").write_text("".join("v {} {} {}\n".format(*c) for c in corners) + faces)
        shapes = {
            "ball": 'size="0.1"',
            "pill": 'type="capsule" size="0.05 0.2" pos="1 0 0"',
            "pill_between": 'type="capsule" size="0.05" fromto="0 0 0 0.3 0 0.4"',
            "rod": 'type="cylinder" size="0.05 0.2" euler="30 0 0"',
            "rod_between": 'type="cylinder" size="0.05" fromto="1 0 0 1.3 0 0.4"',
            "egg": 'type="ellipsoid" size="0.1 0.2 0.3"',
            "crate": 'type="box" size="0.1 0.2 0.3" zaxis="1 1 1"',
            "beam": 'type="box" size="0.1 0.2" fromto="0 1 0 0 2 0"',
            "brick": 'type="mesh" mesh="brick" euler="0 10 0"',
            "other_brick": 'type="mesh" mesh="other brick" pos="0.3 0 0" euler="0 0 40"',
            "sheet": 'type="box" size="0.1 0.2 0.001"',
            "seen": 'type="box" size="0.1 0.1 0.1" contype="0" conaffinity="0"',
        }
        text = f"""<mujoco><asset>
          <mesh name="brick" file="brick.obj"/><mesh name="still brick" file="brick.obj" scale="3 3 3"/>
          <mesh name="other brick" file="brick.obj" scale="2 2 2" refpos="0.1 0.2 0.3" refquat="1 1 0 0"/>
        </asset><worldbody>
          <geom name="still" size="0.1"/><geom name="still_brick" type="mesh" mesh="still brick"/>
          <body name="arm" pos="0 0 1" euler="10 20 30">
            <joint axis="0 1 0"/>
            {"".join(f'<geom name="{name}" {shape}/>' for name, shape in shapes.items())}
            <body name="hand" pos="0 0 1"><geom name="palm" type="box" size="0.1 0.2 0.3"/></body>
          </body>
        </worldbody></mujoco>"""
        plain = self.model(text, static=False).compile()  # what moves as a whole gives way as one
        m = self.model(text).compile()
        for name in ("still", "still_brick", *shapes, "palm"):
            i = m.geom(f"model/{name}").id
            by = {"still": 0, "still_brick": 0, "seen": 0, "sheet": 0.0001}.get(name, 0.001)
            half = plain.geom_aabb[i] - [0, 0, 0, by, by, by]
            np.testing.assert_allclose(m.geom_aabb[i], half, atol=1e-6, err_msg=name)
            np.testing.assert_allclose(m.geom_pos[i], plain.geom_pos[i], atol=1e-6, err_msg=name)
        for name in ("arm", "hand"):
            now, before = (it.body(f"model/{name}") for it in (m, plain))
            for of in ("mass", "ipos", "inertia"):
                np.testing.assert_allclose(getattr(now, of), getattr(before, of), rtol=1e-6, atol=1e-9, err_msg=of)
        nothing = '<mujoco><worldbody><body><joint/><geom size="0.1" density="0"/></body></worldbody></mujoco>'
        with self.assertRaisesRegex(ValueError, "mass and inertia", msg="MuJoCo refuses it as before"):
            self.model(nothing).compile()

    def test_play_is_left_once_and_only_where_the_whole_stands_still(self):
        from fw_world.core.bodies import assemble
        from fw_world.core.mjcf import mechanism_model
        from fw_world.world_schema import object_spec

        for path in write_flap(self.folder)["mujoco"]:
            leaf = {"box": [1, 0.1, 1], "joint": {"type": "hinge"}}
            parts = {"frame": {"box": [1, 1, 1]}, "leaf": leaf, "flap": {"file": path}}
            for spec, on_joints, by in (
                ({"group": parts}, ("leaf", "lid"), 0.001),
                ({"group": parts, "joint": {"type": "slide"}}, ("frame", "leaf", "post", "lid"), 0.001),
                ({"group": parts, "static": False}, (), 0),
            ):
                [root] = assemble({"o": object_spec("o", spec)})
                m = mechanism_model(mujoco, root, self.said.append).compile()
                half = {}
                for i in range(m.ngeom):
                    body = m.body(m.geom_bodyid[i]).name
                    known = {
                        "o/flap/object": "post",
                        "o/flap/model/post": "post",
                        "o/flap/model/lid": "lid",
                        "o/leaf": "leaf",
                    }
                    half[known.get(body, "frame")] = m.geom_size[i].tolist()
                whole = {"frame": 0.5, "leaf": 0.05, "post": 0.2, "lid": 0.01}
                got = {name: round(whole[name] - min(size), 6) for name, size in half.items()}
                self.assertEqual(got, {name: by if name in on_joints else 0 for name in whole}, (path, spec))
                self.assertAlmostEqual(float(m.body("o/leaf").mass[0]), 100, places=5)
                self.assertAlmostEqual(float(m.body("o/flap/model/lid").mass[0]), 1, places=5)

    def test_the_parts_of_a_mechanism_do_not_collide_with_one_another(self):
        """For MuJoCo by the pairs of them, for Genesis by their masks: there these are for what is in the file alone."""
        from fw_world.core.bodies import assemble
        from fw_world.core.mjcf import mechanism_model
        from fw_world.world_schema import object_spec

        drawer = {"box": [1, 1, 1], "joint": {"type": "slide"}}
        ghost = {"sphere": {"radius": 1}, "joint": {"type": "hinge"}, "collision": "none"}
        group = {"flap": {"file": write_flap(self.folder)["mujoco"][0]}, "a": drawer, "b": drawer, "ghost": ghost}
        [root] = assemble({"o": object_spec("o", {"group": group})})
        for masks in (False, True):
            m = mechanism_model(mujoco, root, self.said.append, masks=masks).compile()
            hits = [i for i in range(m.ngeom) if m.geom_contype[i] or m.geom_conaffinity[i]]
            excluded = {(int(it) >> 16, int(it) & 0xFFFF) for it in m.exclude_signature}
            self.assertEqual((len(hits), m.ngeom), (4, 5), "the ghost is only seen")
            if masks:
                self.assertEqual(len(excluded), 1, "the two of the flap, by its own file: it takes long with many")
            for one, other in itertools.combinations(hits, 2):
                bodies = tuple(sorted(int(m.geom_bodyid[it]) for it in (one, other)))
                match = (
                    m.geom_contype[one] & m.geom_conaffinity[other] or m.geom_contype[other] & m.geom_conaffinity[one]
                )
                self.assertTrue(not match if masks else bodies in excluded, (masks, bodies))

    def test_a_file_is_read_whatever_its_name_ends_in(self):
        """With what it refers to, beside it and in what it includes."""
        from fw_world.core.mjcf import object_model

        Path(write_cube(self.folder)["mujoco"]).with_name("knob.xml").write_text(
            "<mujocoinclude><worldbody><geom size='0.1'/></worldbody></mujocoinclude>"
        )
        text = "<mujoco><include file='knob.xml'/><asset><mesh name='cube' file='cube.obj'/></asset>"
        text += "<worldbody><geom type='mesh' mesh='cube'/></worldbody></mujoco>"
        for name in ("it.xml", "it.mjcf", "it.XML", "it"):
            path = Path(self.folder, name)
            path.write_text(text)
            m = object_model(mujoco, str(path), {}, self.said.append).compile()
            self.assertEqual((m.ngeom, m.nmesh), (2, 1), name)

    def test_what_nothing_can_move_from_its_place_gives_way_as_what_is_loose(self):
        """A wheel in balance on an axle that stands still: MuJoCo has a 0 for it, and lets the ground push it as hard as it
        likes. What can move keeps what MuJoCo has, and so does what never moves."""
        from fw_world.core.mjcf import given_way

        def wheel(name: str, mass: float, *on_it: str, axle: float = 0) -> str:
            shape = f"<joint axis='0 1 0' pos='{axle} 0 0'/><geom size='0.1' mass='{mass}'/>"
            return f"<body name='{name}'>{shape}{''.join(on_it)}</body>"

        m = mujoco.MjModel.from_xml_string(
            "<mujoco><worldbody><body name='still'><geom size='1'/></body>"
            f"{wheel('balanced', 0.5, wheel('on_it', 1.5))}{wheel('arm', 1, axle=0.5)}"
            "<body name='ball'><freejoint/><geom size='0.1' mass='4'/></body></worldbody></mujoco>"
        )
        weights = m.body_invweight0.copy()
        got = given_way(weights, m.body_parentid, m.body_dofnum, m.body_mass)
        balanced, on_it, arm, ball = (m.body(it).id for it in ("balanced", "on_it", "arm", "ball"))
        np.testing.assert_allclose(weights[[balanced, on_it], 0], 0, atol=1e-9)
        np.testing.assert_allclose(got[[balanced, on_it], 0], 1 / (0.5 + 1.5), err_msg="by all that turns with it")
        self.assertGreater(weights[arm, 0], 0.1)
        rest = [0, m.body("still").id, arm, ball]
        np.testing.assert_array_equal(got[rest], weights[rest])
        np.testing.assert_array_equal(got[:, 1], weights[:, 1])
        np.testing.assert_array_equal(m.body_invweight0, weights, "it is not changed in its place")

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

    def test_a_body_weighs_in_the_written_file_what_it_does_in_the_model(self):
        """In the six figures of MuJoCo one of three doors as thin as these is a body that there cannot be, and 3.17 has a 0
        for the inertia of the flake: it reads neither again."""
        from fw_world.core.bodies import assemble
        from fw_world.core.mjcf import mechanism_model, written
        from fw_world.world_schema import object_spec

        doors = [([0.7 + 0.03 * i, 0.001, 2.0], 7.0 + i / 3) for i in range(20)]
        for box, mass in (*doors, ([0.01, 0.01, 0.01], 1e-10)):
            sheet = {"box": box, "mass": mass, "position": [0.4, 0.1, 0], "rotation": [20, 0, 30]}
            of = object_spec("it", {"group": {"sheet": sheet}, "joint": {"type": "hinge"}})
            spec = mechanism_model(mujoco, assemble({"it": of})[0], self.said.append)
            m = spec.compile()
            again = mujoco.MjModel.from_xml_path(written(spec, Path(self.folder)))
            self.assertAlmostEqual(float(again.body("it").mass[0]) / mass, 1.0)
            for key in ("body_mass", "body_ipos", "body_iquat", "body_inertia"):
                np.testing.assert_allclose(getattr(again, key), getattr(m, key), rtol=1e-12, err_msg=f"{key} of {box}")


if __name__ == "__main__":
    unittest.main()
