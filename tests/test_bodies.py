"""What of world.yaml's objects moves as one, and on what (core/bodies.py), and the rules for `joint`."""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "world"))
from fw_world.core.bodies import (
    assemble,
    flatten_objects,
    joints,
    parents_first,
    placed_parts,
    places,
    with_children,
)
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

    def test_a_group_in_one_that_moves_weighs_its_own_unless_all_is_weighed_together(self):
        crate = {"mass": 3, "group": {"box": BOX, "lids": {"mass": 1, "group": {"a": BOX}}}}
        for mass, on in (
            ({}, [("cart/crate", "fixed", ["cart/crate/box", "cart/crate/lids/a"], [])]),
            ({"mass": 20}, []),
        ):
            with self.subTest(mass):
                (cart,) = bodies(cart={"static": False, **mass, "group": {"bed": BOX, "crate": crate}})
                self.assertEqual([outline(child) for child in cart.children], on)
                self.assertEqual([b.mass for b in cart.tree()], [mass.get("mass"), *(3 for _ in on)])
                self.assertEqual(sum(len(b.parts) for b in cart.tree()), 3)
        still = bodies(room={"group": {"crate": crate}})
        self.assertEqual([b.name for b in still], ["room/crate/box", "room/crate/lids/a"], "nothing there is weighed")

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


class Parents(unittest.TestCase):
    """What is in the frame of another, or of a part of it."""

    DOOR = {"position": [2, 0, 0], "yaw": 90, "scale": [2, 2, 2]}
    LEAF = {**BOX, "position": [1, 0, 0], "joint": {**HINGE, "at": [-1, 0, 0]}}

    def test_what_is_in_the_frame_of_what_moves_is_a_body_on_it(self):
        lamp = {"mass": 3, "group": {"foot": BOX, "arm": {**BOX, "joint": HINGE}}}
        roots = bodies(
            bell={**BOX, "parent": "lamp/arm"},
            lamp={**lamp, "parent": "cart"},
            cart={"static": False, "mass": 20, "group": {"bed": BOX}},
            handle={**BOX, "parent": "door/leaf"},
            door={"group": {"frame": BOX, "leaf": self.LEAF}},
            hatch={**BOX, "parent": "door/leaf", "joint": HINGE},
        )
        arm = ("lamp/arm", "hinge", ["lamp/arm"], [("bell", "fixed", ["bell"], [])])
        on_leaf = [("handle", "fixed", ["handle"], []), ("hatch", "hinge", ["hatch"], [])]
        self.assertEqual(
            [outline(b) for b in roots],
            [
                ("cart", "free", ["cart/bed"], [("lamp", "fixed", ["lamp/foot"], [arm])]),
                ("door/", "fixed", ["door/frame"], [("door/leaf", "hinge", ["door/leaf"], on_leaf)]),
            ],
        )
        cart, door = roots
        lamp, handle = cart.children[0], door.children[0].children[0]
        self.assertEqual((cart.mass, lamp.mass), (20, 3), "each weighs what it did")
        self.assertEqual((lamp.carrier, lamp.children[0].carrier), (cart, lamp.children[0]))
        self.assertTrue(lamp.moves and handle.moves and not cart.alone)
        self.assertFalse(handle.parts[0].spec["static"])

    def test_it_is_where_its_parents_joints_put_it_and_has_its_own_size(self):
        door = {**self.DOOR, "group": {"leaf": self.LEAF}}
        roots = bodies(door=door, handle={**BOX, "position": [0.5, 0, 0], "parent": "door/leaf"})
        np.testing.assert_allclose(placed_parts(roots)["handle"][0], [2, 2.5, 0], atol=1e-9)
        ((_, _), (_, handle)) = flatten_objects(
            {"door": object_spec("door", door), "handle": object_spec("handle", {**BOX, "parent": "door"})}
        )
        self.assertNotIn("scale", handle, "the scale of a group is for what is in it")
        open_ = placed_parts(roots, {"door/leaf": math.pi / 2})
        np.testing.assert_allclose(open_["handle"][0], [-0.5, 0, 0], atol=1e-9)

    def test_in_the_frame_of_what_stands_still_it_is_a_thing_of_its_own_unless_on_a_joint(self):
        roots = bodies(
            desk={"position": [1, 0, 0], "yaw": 90, "group": {"top": BOX, "side": BOX}},
            screen={**BOX, "position": [1, 0, 0], "parent": "desk/top"},
            lid={**BOX, "position": [0, 1, 0], "parent": "screen", "joint": HINGE},
            button={**BOX, "parent": "lid"},
        )
        lid = ("lid", "hinge", ["lid"], [("button", "fixed", ["button"], [])])
        self.assertEqual(
            [outline(b) for b in roots],
            [
                ("desk/top", "fixed", ["desk/top"], []),
                ("desk/side", "fixed", ["desk/side"], []),
                ("screen", "fixed", ["screen"], [lid]),
            ],
        )
        np.testing.assert_allclose(placed_parts(roots)["screen"][0], [1, 1, 0], atol=1e-9)
        np.testing.assert_allclose(placed_parts(roots)["button"][0], [0, 1, 0], atol=1e-9)

    def test_a_joint_on_a_part_that_stands_still_is_on_that_part_and_on_a_group_on_all_of_it(self):
        room = {"group": {"n": BOX, "s": {"group": {"left": BOX, "right": BOX}}, "cat": {**BOX, "static": False}}}
        door = {**BOX, "joint": HINGE}
        wall = (
            "room/s/",
            "fixed",
            ["room/s/left", "room/s/right"],
            [("a", "hinge", ["a"], []), ("b", "hinge", ["b"], [])],
        )
        cat = ("room/cat", "free", ["room/cat"], [])
        some = {"room": room, "a": {**door, "parent": "room/s"}, "b": {**door, "parent": "room/s"}}
        self.assertEqual([outline(b) for b in bodies(**some)], [("room/n", "fixed", ["room/n"], []), wall, cat])
        whole = ["room/n", "room/s/left", "room/s/right"]
        leaves = [(name, "hinge", [name], []) for name in "abc"]
        self.assertEqual(
            [outline(b) for b in bodies(**some, c={**door, "parent": "room"})],
            [("room/", "fixed", whole, leaves), cat],
        )

    def test_every_object_has_a_place_on_the_body_it_is_one_piece_with(self):
        objects = {
            "desk": {"position": [1, 0, 0], "yaw": 90, "group": {"top": BOX, "side": {**BOX, "position": [1, 0, 0]}}},
            "cart": {"static": False, "position": [5, 0, 0], "group": {"bed": {**BOX, "position": [0, 0, 2]}}},
            "lamp": {"parent": "cart", "position": [0, 1, 0], "yaw": 90, "group": {"arm": {**BOX, "joint": HINGE}}},
            "bell": {**BOX, "parent": "lamp/arm", "position": [0, 0, 3]},
            "door": {"position": [9, 0, 0], "group": {"leaf": {**BOX, "position": [1, 0, 0], "joint": HINGE}}},
        }
        found = places({name: object_spec(name, spec) for name, spec in objects.items()})
        self.assertEqual(
            {name: (body and body.name, on[0].round(9).tolist()) for name, (body, on) in found.items()},
            {
                "desk": (None, [1, 0, 0]),
                "desk/top": (None, [1, 0, 0]),
                "desk/side": (None, [1, 1, 0]),
                "cart": ("cart", [0, 0, 0]),
                "cart/bed": ("cart", [0, 0, 2]),
                "lamp": ("cart", [0, 1, 0]),
                "lamp/arm": ("lamp/arm", [0, 0, 0]),
                "bell": ("lamp/arm", [0, 0, 3]),
                "door": (None, [9, 0, 0]),
                "door/leaf": ("door/leaf", [0, 0, 0]),
            },
        )
        np.testing.assert_allclose(found["lamp"][1][1], [0, 0, math.sqrt(0.5), math.sqrt(0.5)], atol=1e-9)

    def test_a_parent_that_is_not_there_is_refused(self):
        for objects, why in (
            ({"a": {**BOX, "parent": "b"}}, "objects.a.parent: there is no b"),
            ({"a": {**BOX, "parent": "b/leaf"}, "b": {"group": {"frame": BOX}}}, "there is no b/leaf"),
            ({"a": {**BOX, "parent": "b/leaf"}, "b": BOX}, "there is no b/leaf"),
            ({"a": {**BOX, "parent": "a"}}, "a: each is in the frame of another"),
            ({"a": {**BOX, "parent": "b"}, "c": BOX, "b": {**BOX, "parent": "a"}}, "a, b: each is in the frame"),
        ):
            with self.subTest(objects), self.assertRaisesRegex(ValueError, why):
                bodies(**objects)
        for spec, why in (
            ({**BOX, "parent": 3}, "parent must be an object"),
            ({**BOX, "parent": ""}, "parent must be an object"),
            ({**BOX, "parent": "b", "static": False}, "goes with no parent"),
            ({"group": {"a": {**BOX, "parent": "b"}}}, "objects.o.a: what is in a group"),
        ):
            with self.subTest(spec), self.assertRaisesRegex(ValueError, why):
                object_spec("o", spec)

    def test_parents_come_first_and_children_along(self):
        objects = {"d": {"parent": "c/x"}, "a": {}, "c": {"parent": "a", "group": {"x": {}}}, "b": {}}
        self.assertEqual(list(parents_first(objects)), ["a", "b", "c", "d"])
        self.assertEqual(list(with_children(objects, "a")), ["a", "c", "d"])
        self.assertEqual(list(with_children(objects, "b")), ["b"])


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
