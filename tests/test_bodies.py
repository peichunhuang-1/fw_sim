"""What of world.yaml's objects moves as one, and on what (core/bodies.py), and the rules for `joint`."""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "world"))
from fw_world.core.bodies import assemble, flatten_objects, joints, placed_parts
from fw_world.world_schema import object_spec

BOX = {"box": [1, 1, 1]}
HINGE = {"type": "hinge"}


def bodies(**objects):
    return assemble({name: object_spec(name, spec) for name, spec in objects.items()})


def outline(body):
    """(name, how it moves, its parts, what hangs on it)."""
    how = "free" if body.free else body.joint.kind if body.joint else "fixed"
    return body.name, how, [part.name for part in body.parts], [outline(child) for child in body.children]


class Bodies(unittest.TestCase):
    def test_what_is_fixed_or_free_is_a_body_of_its_own(self):
        roots = bodies(wall=BOX, room={"group": {"ball": {**BOX, "static": False}, "shelf": {"group": {"a": BOX}}}})
        self.assertEqual(
            [outline(b) for b in roots],
            [
                ("wall", "fixed", ["wall"], []),
                ("room/ball", "free", ["room/ball"], []),
                ("room/shelf/a", "fixed", ["room/shelf/a"], []),
            ],
        )
        self.assertTrue(all(b.alone for b in roots))

    def test_a_group_that_is_not_static_is_one_body(self):
        inside = {"top": BOX, "legs": {"group": {"a": {**BOX, "static": False}, "b": {**BOX, "static": True}}}}
        (table,) = bodies(table={"static": False, "mass": 5, "group": inside})
        self.assertEqual(outline(table), ("table", "free", ["table/top", "table/legs/a", "table/legs/b"], []))
        self.assertEqual(table.mass, 5)

    def test_a_joint_hangs_on_the_fixed_things_of_its_group(self):
        loose = {**BOX, "static": False}
        roots = bodies(
            door={"group": {"leaf": {**BOX, "joint": HINGE}, "frame": {"group": {"a": BOX}}, "cat": loose}},
            hatch={**BOX, "joint": HINGE},
        )
        self.assertEqual(
            [outline(b) for b in roots],
            [
                ("door/", "fixed", ["door/frame/a"], [("door/leaf", "hinge", ["door/leaf"], [])]),
                ("door/cat", "free", ["door/cat"], []),
                ("hatch/", "fixed", [], [("hatch", "hinge", ["hatch"], [])]),
            ],
        )

    def test_a_joint_in_what_moves_hangs_on_that(self):
        drawer = {"joint": {"type": "slide"}, "group": {"front": BOX, "lock": {**BOX, "joint": HINGE}}}
        (cart,) = bodies(cart={"static": False, "group": {"body": BOX, "drawer": drawer}})
        lock = ("cart/drawer/lock", "hinge", ["cart/drawer/lock"], [])
        self.assertEqual(
            outline(cart), ("cart", "free", ["cart/body"], [("cart/drawer", "slide", ["cart/drawer/front"], [lock])])
        )

    def test_a_joint_turns_about_its_own_point_in_a_turned_and_scaled_group(self):
        leaf = {**BOX, "position": [0.5, 0, 0], "joint": {**HINGE, "at": [-0.5, 0, 0], "range": [0, 90]}}
        roots = bodies(door={"position": [1, 0, 0], "yaw": 90, "scale": [2, 2, 2], "group": {"leaf": leaf}})
        np.testing.assert_allclose(placed_parts(roots)["door/leaf"][0], [1, 1, 0], atol=1e-9)
        open_ = placed_parts(roots, {"door/leaf": math.pi / 2})
        np.testing.assert_allclose(open_["door/leaf"][0], [0, 0, 0], atol=1e-9)
        np.testing.assert_allclose(np.abs(open_["door/leaf"][1]), [0, 0, 1, 0], atol=1e-9)

    def test_a_slide_moves_what_hangs_on_it(self):
        lock = {**BOX, "position": [0, 0, 1], "joint": HINGE}
        spec = {"joint": {"type": "slide", "axis": [0, 3, 0]}, "group": {"front": BOX, "lock": lock}}
        where = placed_parts(bodies(drawer=spec), {"drawer": 0.5})
        np.testing.assert_allclose(where["drawer/front"][0], [0, 0.5, 0])
        np.testing.assert_allclose(where["drawer/lock"][0], [0, 0.5, 1])

    def test_a_joint_starts_at_0_or_as_near_as_its_range_goes(self):
        for spec, start in (
            ({}, 0),
            ({"range": [-10, 10]}, 0),
            ({"range": [20, 40]}, 20),
            ({"range": [-40, -20]}, -20),
            ({"range": [0, 90], "start": 45}, 45),
        ):
            joint = joints(bodies(o={**BOX, "joint": {**HINGE, **spec}}))["o"]
            self.assertAlmostEqual(math.degrees(joint.start), start, msg=str(spec))
        ((_, leaf),) = flatten_objects({"o": object_spec("o", {**BOX, "joint": {**HINGE, "start": 90}})})
        np.testing.assert_allclose(leaf["quat"], [0, 0, math.sqrt(0.5), math.sqrt(0.5)])
        self.assertFalse(leaf["static"])


class JointRules(unittest.TestCase):
    def test_what_is_no_joint_is_refused_with_the_reason(self):
        for joint, why in (
            ("hinge", "type: hinge or slide"),
            ({"type": "ball"}, "type: hinge or slide"),
            ({**HINGE, "limits": [0, 1]}, "unknown key limits"),
            ({**HINGE, "axis": [0, 0, 0]}, "axis must not be"),
            ({**HINGE, "at": [0, 0]}, "at must be"),
            ({**HINGE, "range": [90, 0]}, "lowest, highest"),
            ({**HINGE, "range": [0, 270]}, "within -180 and 180"),
            ({**HINGE, "range": [0, 90], "start": 100}, "within its range"),
            ({"type": "slide", "damping": -1}, "damping must be"),
            ({"type": "slide", "friction": "much"}, "friction must be"),
            ({"type": "slide", "rest": 0.1}, "it needs stiffness"),
            ({"type": "slide", "stiffness": 5, "rest": None}, "rest must be"),
        ):
            with self.subTest(joint), self.assertRaisesRegex(ValueError, why):
                object_spec("o", {**BOX, "joint": joint})
        with self.assertRaisesRegex(ValueError, "static is not for"):
            object_spec("o", {**BOX, "static": False, "joint": HINGE})

    def test_a_joint_is_kept_as_it_was_sent(self):
        joint = {"type": "slide", "axis": [1, 0, 0], "range": [0, 0.4], "damping": 3, "friction": 2}
        for spring in ({}, {"stiffness": 40, "rest": -0.1}):
            self.assertEqual(object_spec("o", {**BOX, "joint": {**joint, **spring}})["joint"], {**joint, **spring})

    def test_a_spring_pulls_a_joint_shut_unless_told_where(self):
        def rest(**joint) -> float:
            ((_, found),) = joints(assemble({"o": object_spec("o", {**BOX, "joint": {**HINGE, **joint}})})).items()
            return math.degrees(found.rest)

        self.assertAlmostEqual(rest(start=30, stiffness=5), 0, msg="a door that starts open closes")
        self.assertAlmostEqual(rest(range=[10, 90], stiffness=5), 10)
        self.assertAlmostEqual(rest(start=30, stiffness=5, rest=-10), -10)


if __name__ == "__main__":
    unittest.main()
