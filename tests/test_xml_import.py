"""What an import makes of a URDF and of an MJCF, by examples: the shapes, colours, colliders, masses and joints that are
read of them (authoring/urdf_model.py, mjcf_model.py), and the files that are copied with them (copies.py). What is written
of all that is as of a USD (test_usd_import.py); that each part is where the file has it, for any mechanism, is in
test_mechanisms.py."""

from __future__ import annotations

import math
import os
import shutil
import sys
import tempfile
import unittest
import unittest.mock
import warnings
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

try:
    import mujoco
    import numpy as np
    import trimesh
    from PIL import Image

    from fw_world.authoring import copies, importer, manifest
    from fw_world.authoring.mechanism import Part, parts_of
    from fw_world.authoring.model import Joint, Model, read
    from fw_world.authoring.solids import volume
    from test_usd_import import BLUE, GREEN, HITS, RED, around, cabinet, reach
except ImportError as e:
    raise unittest.SkipTest(f"needs the authoring extra (pip install -e '.[authoring]'): {e}") from e

STILL = "of a kind that does not move here:"


def tag(name: str, /, *inside: str, **said: Any) -> str:
    """An element. Numbers are written with a space between; what is None is not said, and class_ is a class."""

    def text(value: Any) -> str:
        return " ".join(map(str, value)) if isinstance(value, (tuple, list)) else str(value)

    about = "".join(f' {key.rstrip("_")}="{text(value)}"' for key, value in said.items() if value is not None)
    return f"<{name}{about}>{''.join(inside)}</{name}>"


class FromXml(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def whole(self, *inside: str) -> str:
        raise NotImplementedError

    def file(self, text: str, name: str = "it.xml") -> Path:
        out = self.tmp / name
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text)
        return out

    def mesh(self, name: str, size: Any = (1, 1, 1), color: Any = None) -> Path:
        """A box as a mesh file, all of that colour."""
        out = self.tmp / name
        out.parent.mkdir(parents=True, exist_ok=True)
        box = trimesh.creation.box(size)
        if color:
            box.visual.face_colors = [round(it * 255) for it in color]
        box.export(out)
        return out

    def read(self, *inside: str) -> Model:
        return read(self.file(self.whole(*inside)))

    def parts(self, *inside: str) -> tuple[Part, list[str]]:
        """The part that the others hang on, and what is said to be lost."""
        model = self.read(*inside)
        whole, lost = parts_of(model)
        return whole, [*model.left_out, *lost]

    def colors(self, model: Model) -> list[Any]:
        """Of each shape, all of one colour; None: the file says none."""
        out = []
        for mesh in (it.mesh for it in model.pieces):
            self.assertLess(np.ptp(mesh.face_rgb, axis=0).max(), 1e-6)
            out.append(None if mesh.plain is not None and mesh.plain.all() else np.round(mesh.face_rgb[0], 3).tolist())
        return out

    def assert_found_in_a_copy(self, path: Path) -> list[str]:
        """That a copy of a file is the same without all that the file was made of; returns the files of the copy."""
        model = read(path)
        with tempfile.TemporaryDirectory() as there:
            copy = copies.copy(path, model, Path(there))
            gone = self.tmp.with_name(f"{self.tmp.name}_gone")
            self.tmp.rename(gone)
            try:
                again = read(copy)
            finally:
                gone.rename(self.tmp)
            self.assertEqual((reach(again), again.left_out), (reach(model), model.left_out))
            self.assertEqual(
                [it.mesh.face_rgb.tolist() for it in again.pieces], [it.mesh.face_rgb.tolist() for it in model.pieces]
            )
            return sorted(str(it.relative_to(there)) for it in Path(there).rglob("*") if it.is_file())


class WhatItIs(FromXml):
    def test_the_first_element_says_it(self):
        robot = tag("robot", tag("link", tag("visual", tag("geometry", tag("box", size=(1, 1, 1)))), name="a"))
        scene = tag("mujoco", tag("worldbody", tag("geom", type="box", size=(1, 1, 1))))
        for name in ("it.xml", "it.urdf", "it.mjcf", "IT.URDF", "IT.XML"):
            for text, half in ((robot, 0.5), (scene, 1)):
                for before in ("", '<?xml version="1.0"?>\n<!-- a <html> and\n its <body> -->\n', "<!DOCTYPE any>"):
                    self.assertEqual(reach(read(self.file(before + text, name))), [around((0, 0, 0), half)])
        for text, why in (
            ("<html/>", "no URDF and no MJCF (it begins with <html>)"),
            ("<mujocoinclude/>", "a piece of others: import the one that includes it (it begins with <mujocoinclude>)"),
            ("", "no URDF and no MJCF (it begins with <>)"),
        ):
            with self.assertRaises(ValueError) as told:
                read(self.file(text))
            self.assertEqual(str(told.exception), f"{self.tmp / 'it.xml'}: {why}")


# -- URDF --------------------------------------------------------------------------------------------------------------


def shape(which: str, what: str, *more: str, at: Any = None, turn: Any = None) -> str:
    where = [tag("origin", xyz=at, rpy=turn)] if at or turn else []
    return tag(which, *where, tag("geometry", what), *more)


def seen(what: str, *more: str, **where: Any) -> str:
    return shape("visual", what, *more, **where)


def hit(what: str, **where: Any) -> str:
    return shape("collision", what, **where)


def link(name: str, *inside: str, mass: Any = None) -> str:
    weighs = [tag("inertial", tag("mass", value=mass))] if mass is not None else []
    return tag("link", *weighs, *inside, name=name)


def joint(kind: str, name: str, parent: str, child: str, *more: str, at: Any = None, turn: Any = None) -> str:
    where = [tag("origin", xyz=at, rpy=turn)] if at or turn else []
    return tag("joint", tag("parent", link=parent), tag("child", link=child), *where, *more, name=name, type=kind)


CUBE = tag("box", size=(1, 1, 1))


class FromUrdf(FromXml):
    def whole(self, *inside: str) -> str:
        return tag("robot", *inside, name="it")


class UrdfShapes(FromUrdf):
    def test_every_simple_shape_is_as_large_as_it_says(self):
        model = self.read(
            link(
                "a",
                hit(tag("sphere", radius=0.5), at=(0, 5, 0)),
                hit(tag("cylinder", radius=0.5, length=4), turn=(math.pi / 2, 0, 0)),
                hit(tag("capsule", radius=0.5, length=4)),
                seen(tag("box", size=(2, 4, 6)), at=(1, 0, 0)),
            )
        )
        wanted = [
            around((1, 0, 0), (1, 2, 3)),
            around((0, 5, 0), 0.5),
            around((0, 0, 0), (0.5, 2, 0.5)),
            around((0, 0, 0), (0.5, 0.5, 2.5)),
        ]
        np.testing.assert_allclose(reach(model), sorted(wanted), atol=1e-3)
        self.assertEqual([it.seen for it in model.pieces], [True, False, False, False])
        solids: list[Any] = [it.collides for it in model.pieces]
        self.assertEqual([it and it.kind for it in solids], [None, "sphere", "cylinder", "capsule"])
        np.testing.assert_allclose([it.reach for it in solids[1:]], wanted[1:], atol=1e-6)

    def test_a_mesh_is_as_large_as_its_file_says_times_the_scale_of_the_robot(self):
        """Whichever of its axes that says is up."""
        self.mesh("box.stl", (1, 2, 4))
        cm = trimesh.exchange.dae.export_collada(trimesh.creation.box((1, 2, 4))).decode()
        self.file(cm.replace("<up_axis>", '<unit name="cm" meter="0.01"/><up_axis>'), "in_cm.dae")
        model = self.read(
            link(
                "a",
                seen(tag("mesh", filename="box.stl", scale=(1, -1, 0.5)), at=(0, 0, 1)),
                seen(tag("mesh", filename="in_cm.dae", scale=(100, 100, 100)), at=(9, 0, 0)),
                hit(tag("mesh", filename="box.stl")),
            )
        )
        wanted = [around((0, 0, 1), (0.5, 1, 1)), around((9, 0, 0), (0.5, 1, 2)), around((0, 0, 0), (0.5, 1, 2))]
        self.assertEqual(reach(model), sorted(wanted))
        self.assertEqual([it.collides for it in model.pieces], [None, None, "pieces"])
        holds = [volume(it.mesh.verts, it.mesh.faces) for it in model.pieces]
        np.testing.assert_allclose(holds, [4, 8, 8], rtol=1e-6, err_msg="a mirrored one faces outwards too")

    def test_the_colour_of_a_shape_is_of_its_material_unless_its_mesh_has_one(self):
        self.mesh("plain.stl")
        self.mesh("green.ply", color=(*GREEN, 1))
        red = tag("material", tag("color", rgba=(1, 0, 0, 1)), name="")
        blue = tag("material", tag("color", rgba=(0, 0, 1, 1)), name="sea")
        by_name = tag("material", name="sea")
        plain, green = (tag("mesh", filename=it) for it in ("plain.stl", "green.ply"))
        for looks, wanted in (
            ([seen(CUBE), seen(plain), seen(green)], [None, None, GREEN]),
            ([seen(CUBE, red), seen(plain, red), seen(green, red)], [RED, RED, GREEN]),
            ([seen(CUBE, by_name), seen(CUBE, blue), seen(CUBE, tag("material", name="sky"))], [BLUE, BLUE, None]),
        ):
            self.assertEqual(self.colors(self.read(link("a", *looks))), wanted)
        other = tag("material", tag("color", rgba=(0, 1, 0, 1)), name="sea")
        looks = (seen(CUBE, by_name), seen(CUBE, other))
        self.assertEqual(
            self.colors(self.read(blue, link("a", *looks))), [BLUE, GREEN], "a name is of the first that has it"
        )

    def test_what_a_link_weighs(self):
        bodies = self.read(link("a", seen(CUBE), mass=3), link("b", mass=0), link("c")).bodies
        self.assertEqual({name: it.mass for name, it in bodies.items()}, {"a": 3, "b": None, "c": None})


class UrdfJoints(FromUrdf):
    TWO = (link("wall", seen(CUBE)), link("door", seen(CUBE)))

    def joint(self, kind: str, *more: str, **where: Any) -> Joint:
        [found] = self.read(*self.TWO, joint(kind, "it", "wall", "door", *more, **where)).joints
        return found

    def test_what_each_kind_lets_move(self):
        limit = tag("limit", lower=-math.pi / 2, upper=0, effort=1, velocity=1)
        got = self.joint("revolute", limit, tag("axis", xyz=(0, 0, 2)), at=(0.5, 0, 0))
        self.assertEqual((got.name, got.kind, got.parent, got.child), ("it", "hinge", "wall", "door"))
        np.testing.assert_allclose([got.axis, got.at], [(0, 0, 1), (0.5, 0, 0)], atol=1e-9)
        self.assertEqual((got.range, got.drawn, got.stiffness, got.damping, got.friction), ((-90, 0), 0, 0, 0, 0))
        self.assertIsNone(self.joint("continuous", limit).range)
        got = self.joint("prismatic", limit, tag("dynamics", damping=3, friction=2))
        self.assertEqual((got.kind, got.range, got.damping, got.friction), ("slide", (-math.pi / 2, 0), 3, 2))
        self.assertEqual(got.axis.tolist(), [1, 0, 0], "where nothing is said")
        self.assertEqual(self.joint("fixed").kind, "fixed")
        self.assertEqual(self.read(*self.TWO, joint("floating", "it", "wall", "door")).joints, [], "it holds nothing")

    def test_where_it_ends(self):
        for kind, said, wanted in (
            ("prismatic", {"effort": 5}, None),
            ("prismatic", {"upper": 0.5}, (0, 0.5)),
            ("prismatic", {"lower": 1, "upper": -1}, None),
            ("prismatic", {"lower": "-inf", "upper": 0.5}, (-math.inf, 0.5)),
            ("revolute", {"lower": "-inf", "upper": "inf"}, (-math.inf, math.inf)),
        ):
            self.assertEqual(self.joint(kind, tag("limit", **said)).range, wanted, said)
        self.assertIsNone(self.joint("prismatic").range)

    def test_it_is_turned_with_what_it_is_on(self):
        quarter = (0, 0, math.pi / 2)
        model = self.read(
            link("a", seen(CUBE)),
            link("b"),
            link("c", seen(tag("box", size=(2, 4, 6)))),
            joint("prismatic", "bc", "b", "c", at=(1, 0, 0)),
            joint("fixed", "ab", "a", "b", at=(1, 0, 0), turn=quarter),
        )
        self.assertEqual(reach(model), sorted([around((0, 0, 0), 0.5), around((1, 1, 0), (2, 1, 3))]))
        np.testing.assert_allclose([model.joints[0].at, model.joints[0].axis], [(1, 1, 0), (0, 1, 0)], atol=1e-9)

    def test_a_link_is_where_its_first_joint_has_it(self):
        two = [joint("fixed", f"{on}c", on, "c", at=at) for on, at in (("a", (3, 0, 0)), ("b", (5, 0, 0)))]
        model = self.read(*(link(it, seen(CUBE)) for it in "abc"), *two)
        self.assertEqual(reach(model), sorted([around((0, 0, 0), 0.5)] * 2 + [around((3, 0, 0), 0.5)]))

    def test_what_is_not_kept_is_said(self):
        for kind, axis, said in (
            ("planar", 1, "a joint that lets several things move"),
            ("spherical", 1, "a ball joint"),
            ("screw", 1, "a joint of a kind of its own"),
            ("revolute", 0, "a joint whose axis is 0 0 0"),
        ):
            model = self.read(*self.TWO, joint(kind, "it", "wall", "door", tag("axis", xyz=(0, 0, axis))))
            self.assertEqual(([it.kind for it in model.joints], model.left_out), (["fixed"], [f"it is {STILL} {said}"]))
        model = self.read(*self.TWO, joint("continuous", "it", "wall", "door", tag("mimic", joint="other")))
        self.assertEqual([it.kind for it in model.joints], ["hinge"])
        self.assertEqual(model.left_out, ["it couples joints (mimic): here each moves by itself"])


class UrdfFiles(FromUrdf):
    def test_what_does_no_harm_is_read_all_the_same(self):
        two = tag("origin", xyz=(1, 0, 0)) + tag("origin", xyz=(5, 0, 0))
        text = self.whole(
            "<!-- what xacro -- as others -- writes -->",
            tag("link", tag("visual", two, tag("geometry", CUBE)), name="a"),
            tag("gazebo", tag("plugin", name="any")),
        )
        model = read(self.file(f'<!-- first --><?xml version="1.0"?>\n{text}\n'))
        self.assertEqual((reach(model), model.left_out), ([around((1, 0, 0), 0.5)], []))
        ring = [joint("continuous", f"{a}{b}", a, b, at=(1, 0, 0)) for a, b in ("ab", "bc", "ca")]
        model = self.read(*(link(it, seen(CUBE)) for it in "abc"), *ring)
        self.assertEqual(len(model.joints), 3)
        row = [around((x, 0, 0), 0.5) for x in range(3)]
        self.assertEqual(reach(model), sorted(row), "where links go round, the first stays where it is")

    def test_what_is_wrong_is_said_with_where_it_is(self):
        a = link("a", seen(CUBE))
        for text, said in (
            ("<robot><link name='a'></robot>", "this is no XML: "),
            (self.whole(tag("xacro:include", filename="other")), "this is a xacro: "),
            (self.whole(link("a", seen(tag("box", size="1 2")))), "<box> has size='1 2', which is to be 3 numbers"),
            (self.whole(link("a", seen(tag("sphere")))), "<sphere> has radius=None, which is to be 1 number"),
            (self.whole(link("a", seen(CUBE, at="0 0 up"))), "<origin> has xyz='0 0 up', which is to be 3 numbers"),
            (self.whole(link("a", seen(CUBE), mass="nan")), "<mass> has value='nan', which is to be 1 number"),
            (self.whole(a, joint("fixed", "it", "a", "b")), "the joint it is of a link that is not there"),
        ):
            with self.assertRaises(ValueError) as told:
                read(self.file(text))
            self.assertIn(f"{self.tmp / 'it.xml'}: {said}", str(told.exception))

    def test_what_is_not_there_or_not_read_is_said_and_the_rest_is_there(self):
        self.file("solid nothing", "bad.stl")
        self.file("", "it.skp")
        names = ("gone.stl", "gone.stl", "bad.stl", "it.skp", "package://none/of.stl")
        meshes = [seen(tag("mesh", filename=it)) for it in names]
        model = self.read(link("a", seen(CUBE), *meshes, hit(tag("cone", radius=1)), hit(tag("cone", radius=1))))
        self.assertEqual(len(model.pieces), 1)
        gone, bad, other, cones = model.left_out
        self.assertEqual(gone, "gone.stl, package://none/of.stl are not there, which the file refers to")
        self.assertRegex(bad, "^bad.stl is left out: ")
        self.assertEqual(other, "it.skp is left out: no kind of mesh that is read ('.skp')")
        self.assertEqual(cones, "2 shapes of a type that is not read: cone")

    def test_a_copy_finds_every_mesh_whatever_the_file_calls_it(self):
        """As it is on a computer with ROS, where a package is in a folder that has its name or in one of ROS's own."""
        self.mesh("ws/src/arm/meshes/near.ply", (1, 1, 1), (*RED, 1))
        self.mesh("ws/src/arm/meshes/of its own & only.stl", (2, 1, 1))
        self.mesh("ws/src/hand/meshes/near.ply", (3, 1, 1), (*BLUE, 1))
        self.mesh("ros/share/tool/tool.stl", (4, 1, 1))
        self.mesh("old/tool2/tool.stl", (5, 1, 1))
        far = self.mesh("far/up & away.stl", (6, 1, 1))
        names = [
            "../meshes/near.ply",
            "..\\meshes\\near.ply",
            "package://arm/meshes/of its own &amp; only.stl",
            "package://hand/meshes/near.ply",
            "package://tool/tool.stl",
            "package://tool2/tool.stl",
            str(far).replace("&", "&amp;"),
            f"file://{far}".replace("&", "&amp;"),
            "package://arm_description/meshes/near.ply",  # as one calls it that has another name here
        ]
        text = self.whole(link("a", *(seen(tag("mesh", filename=it)) for it in names)))
        path = self.file(text, "ws/src/arm/urdf/it.urdf")
        ros = {"AMENT_PREFIX_PATH": str(self.tmp / "ros"), "ROS_PACKAGE_PATH": f"/none{os.pathsep}{self.tmp / 'old'}"}
        with unittest.mock.patch.dict(os.environ, ros):
            model = read(path)
            self.assertEqual(model.left_out, [])
            self.assertEqual([round(float(it.mesh.size[0])) for it in model.pieces], [1, 1, 2, 3, 4, 5, 6, 6, 1])
            files = self.assert_found_in_a_copy(path)
        self.assertEqual(len(files), 7, files)
        self.assertIn("urdf/it.urdf", files)
        self.assertIn("meshes/near.ply", files)

    def test_a_copy_has_the_folders_that_a_way_goes_through(self):
        self.mesh("robot/meshes/box.stl")
        text = self.whole(link("a", seen(tag("mesh", filename="../../robot/meshes/box.stl"))))
        files = self.assert_found_in_a_copy(self.file(text, "robot/urdf/it.urdf"))
        self.assertEqual(files, ["robot/meshes/box.stl", "robot/urdf/it.urdf"])

    def test_a_copy_takes_along_what_the_meshes_are_made_of(self):
        self.mesh("robot/meshes/box.obj")
        self.file(
            "mtllib box.mtl\nusemtl red\n" + (self.tmp / "robot/meshes/box.obj").read_text(), "robot/meshes/box.obj"
        )
        self.file("newmtl red\nKd 1 0 0\n", "robot/meshes/box.mtl")
        self.file("not of it", "robot/meshes/other.stl")
        path = self.file(self.whole(link("a", seen(tag("mesh", filename="meshes/box.obj")))), "robot/it.urdf")
        self.assertEqual(self.colors(read(path)), [RED])
        self.assertEqual(self.assert_found_in_a_copy(path), ["it.urdf", "meshes/box.mtl", "meshes/box.obj"])

    def test_a_copy_has_nothing_that_is_no_model(self):
        self.file("whoever calls it a mesh", "robot/notes.txt")
        path = self.file(self.whole(link("a", seen(CUBE), seen(tag("mesh", filename="notes.txt")))), "robot/it.urdf")
        copies.copy(path, read(path), self.tmp / "copy")
        self.assertEqual(os.listdir(self.tmp / "copy"), ["it.urdf"])


# -- MJCF --------------------------------------------------------------------------------------------------------------


def geom(kind: str, size: Any = None, **said: Any) -> str:
    return tag("geom", type=kind, size=size, **said)


def body(name: str, *inside: str, **said: Any) -> str:
    return tag("body", *inside, name=name, **said)


ONLY_SEEN = {"contype": 0, "conaffinity": 0}
HALF = (0.5, 0.5, 0.5)


class FromMjcf(FromXml):
    def whole(self, *inside: str) -> str:
        """Bodies and geoms in the world, and what is no such beside it."""
        of_the_world = ("<body", "<geom")
        world = [it for it in inside if it.startswith(of_the_world)]
        return tag("mujoco", *(it for it in inside if it not in world), tag("worldbody", *world), model="it")


class MjcfShapes(FromMjcf):
    def test_every_simple_shape_is_as_large_as_mujoco_has_it(self):
        model = self.read(
            geom("box", (1, 2, 3), pos=(1, 0, 0)),
            geom("sphere", 0.5, pos=(0, 5, 0)),
            geom("cylinder", (0.5, 2), euler=(90, 0, 0)),
            geom("capsule", 0.5, fromto=(0, 0, -2, 0, 0, 2)),
            geom("ellipsoid", (1, 2, 3), pos=(0, 0, 9)),
            geom("plane", (2, 3, 0.1), pos=(0, 0, -1), **ONLY_SEEN),
        )
        wanted = [
            around((1, 0, 0), (1, 2, 3)),
            around((0, 5, 0), 0.5),
            around((0, 0, 0), (0.5, 2, 0.5)),
            around((0, 0, 0), (0.5, 0.5, 2.5)),
            around((0, 0, 9), (1, 2, 3)),
            around((0, 0, -1), (2, 3, 0)),
        ]
        np.testing.assert_allclose(sorted(reach(model)), sorted(wanted), atol=5e-3)
        solids: list[Any] = [it.collides for it in model.pieces]
        kinds = [it and it.settled().kind for it in solids]
        self.assertEqual(kinds, ["box", "sphere", "cylinder", "capsule", "hull", None])
        np.testing.assert_allclose([it.settled().reach for it in solids[:5]], wanted[:5], atol=5e-3)

    def test_a_mesh_is_where_the_file_has_it_and_collides_as_its_hull(self):
        """MuJoCo has it about its middle and along its own axes, and moves the geom for that."""
        box = trimesh.creation.box((1, 2, 4))
        box.apply_translation((3, 0, 0))
        box.export(self.tmp / "box.stl")
        mesh = tag("asset", tag("mesh", name="it", file="box.stl", scale=(1, 1, -0.5)))
        model = self.read(mesh, geom("mesh", mesh="it", pos=(0, 0, 5)))
        self.assertEqual(reach(model), [around((3, 0, 5), (0.5, 1, 1))])
        [piece] = model.pieces
        self.assertEqual(piece.collides, "hull")
        self.assertAlmostEqual(volume(piece.mesh.verts, piece.mesh.faces), 4, places=5, msg="its faces are outwards")

    def test_what_is_left_out(self):
        flex = tag("flexcomp", type="grid", count=(3, 3, 1), spacing=(0.1, 0.1, 0.1), dim=2, name="cloth", radius=0.01)
        model = self.read(
            geom("box", HALF),
            geom("plane", (0, 0, 1)),
            geom("plane", (5, 5, 1), name="floor"),
            geom("plane", (5, 0, 1), name="sea", **ONLY_SEEN),
            geom("hfield", hfield="hills"),
            tag("asset", tag("hfield", name="hills", nrow=2, ncol=2, size=(1, 1, 1, 1))),
            body("rag", flex, geom("sphere", 1)),
        )
        self.assertEqual(len(model.pieces), 2)
        self.assertEqual(
            model.left_out,
            [
                "a plane, floor, sea are a ground without an end, and left out",
                "1 shape of a type that is not read: flex",
                "1 shape of a type that is not read: hfield",
            ],
        )

    def test_what_is_seen_is_what_mujoco_shows_at_first(self):
        """No geom of the groups 3 to 5, and none that is see-through; of two in the same place the one that does not
        collide, which has the colour."""
        found = self.read(
            geom("box", HALF, rgba=(1, 0, 0, 1), **ONLY_SEEN),
            geom("box", HALF),
            geom("box", (1, 1, 1)),
            geom("box", (2, 2, 2), group=3),
            geom("box", (3, 3, 3), rgba=(1, 0, 0, 0)),
            geom("box", (4, 4, 4), group=2, **ONLY_SEEN),
        ).pieces
        self.assertEqual([it.seen for it in found], [True, False, True, False, False, True])
        self.assertEqual([it.collides is not None for it in found], [False, True, True, True, True, False])
        hits = self.read(geom("box", HALF, group=3))
        self.assertEqual([it.seen for it in hits.pieces], [True], "better than nothing")
        without = tag("compiler", discardvisual="true", fusestatic="true")
        found = self.read(without, body("a", geom("box", HALF), body("b", geom("box", HALF, **ONLY_SEEN))))
        self.assertEqual(([it.seen for it in found.pieces], len(found.bodies)), ([True, True], 2), "for speed only")

    def test_the_colour_of_a_geom_is_its_own_or_of_its_material(self):
        looks = tag("asset", tag("material", name="sea", rgba=(0, 0, 1, 1)))
        by = {"material": "sea"}
        model = self.read(looks, geom("box", HALF), geom("box", HALF, **by), geom("box", HALF, rgba=(1, 0, 0, 1), **by))
        self.assertEqual(self.colors(model), [None, BLUE, RED])
        default = tag("default", tag("default", tag("geom", rgba=(0, 1, 0, 1)), class_="leaf"))
        self.assertEqual(self.colors(self.read(default, geom("box", HALF, class_="leaf"))), [GREEN])

    def test_the_picture_of_a_material(self):
        """On a mesh it is where that says; on a simple shape there is the mean of it."""
        picture = np.zeros((8, 8, 3), np.uint8)
        picture[:, :4], picture[:, 4:] = (255, 0, 0), (0, 0, 255)
        Image.fromarray(picture).save(self.tmp / "two.png")
        self.file(
            "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv 0.5 0.5 1\n"
            "vt 0.1 0.1\nvt 0.4 0.1\nvt 0.4 0.4\nvt 0.6 0.1\nvt 0.9 0.1\nvt 0.9 0.4\n"
            "f 1/1 2/2 5/3\nf 2/1 3/2 5/3\nf 3/4 4/5 5/6\nf 4/4 1/5 5/6\nf 1/1 3/2 2/3\nf 1/4 4/5 3/6\n",
            "tent.obj",
        )
        looks = tag(
            "asset",
            tag("texture", type="2d", name="two", file="two.png"),
            tag("material", name="painted", texture="two", rgba=(1, 1, 0.5, 1)),
            tag("mesh", name="tent", file="tent.obj"),
        )
        model = self.read(
            looks,
            geom("mesh", mesh="tent", material="painted", **ONLY_SEEN),
            geom("box", HALF, material="painted", pos=(5, 0, 0)),
        )
        tent, box = (it.mesh.face_rgb for it in model.pieces)
        np.testing.assert_allclose(sorted(tent.tolist()), sorted([[1, 0, 0]] * 3 + [[0, 0, 0.5]] * 3), atol=0.01)
        np.testing.assert_allclose(box, [[0.5, 0, 0.25]] * 12, atol=0.01)
        (self.tmp / "two.png").unlink()
        model = self.read(looks, geom("box", HALF, material="painted"))
        self.assertEqual(self.colors(model), [[1, 1, 0.5]], "without the picture there is the colour, and all else")

    def test_what_bodies_weigh(self):
        """Once the file says so of any, the others weigh what they hold, as MuJoCo has it."""

        def masses(*inside: str, a: str = "", **about: Any) -> list[float | None]:
            found = self.read(*inside, body("a", geom("box", HALF, **about), a), body("b", geom("box", HALF))).bodies
            return [it.mass and round(it.mass, 5) for it in found.values()]

        self.assertEqual(masses(), [None, None])
        self.assertEqual(masses(mass=3), [3, 1000])
        self.assertEqual(masses(density=20), [20, 1000])
        self.assertEqual(masses(a=tag("inertial", pos=(0, 0, 0), mass=4, diaginertia=(1, 1, 1))), [4, 1000])
        self.assertEqual(masses(tag("compiler", settotalmass=5)), [2.5, 2.5])


class MjcfJoints(FromMjcf):
    def one(self, *inside: str, **about: Any) -> Joint:
        """The joint of a door on a wall, which is 0.5 m from there."""
        door = body("door", tag("joint", name="it", **about), geom("box", HALF), pos=(0.5, 0, 0))
        [_, found] = self.read(*inside, body("wall", geom("box", HALF), door, pos=(0, 0, 1))).joints
        return found

    def test_a_hinge_and_a_slide(self):
        got = self.one(type="hinge", axis=(0, 0, 2), pos=(-0.45, 0, 0), range=(-90, 20))
        self.assertEqual((got.name, got.kind, got.parent, got.child), ("it", "hinge", "body 1", "body 2"))
        np.testing.assert_allclose([got.axis, got.at], [(0, 0, 1), (0.05, 0, 1)], atol=1e-7)
        np.testing.assert_allclose(got.range, (-90, 20))
        self.assertEqual((got.drawn, got.stiffness, got.damping, got.friction), (0, 0, 0, 0))
        said = {"stiffness": 2, "damping": 3, "frictionloss": 4}
        got = self.one(type="hinge", ref=10, springref=30, **said)
        np.testing.assert_allclose((got.drawn, got.stiffness, got.rest, got.damping, got.friction), (10, 2, 30, 3, 4))
        self.assertIsNone(got.range)
        got = self.one(tag("compiler", angle="radian"), type="hinge", range=(0, math.pi / 2))
        np.testing.assert_allclose(got.range, (0, 90))
        got = self.one(type="slide", axis=(1, 0, 0), range=(0, 0.4), ref=0.1, springref=0.2, **said)
        self.assertEqual(got.kind, "slide")
        np.testing.assert_allclose((*got.range, got.drawn, got.rest), (0, 0.4, 0.1, 0.2), atol=1e-9)
        self.assertIsNone(self.one(type="slide", range=(0, 1), limited="false").range)

    def test_several_joints_of_a_body_are_one_after_another(self):
        joints = [tag("joint", name=it, type="slide", axis=axis) for it, axis in (("x", (1, 0, 0)), ("y", (0, 1, 0)))]
        arm = body("arm", *joints, tag("joint", type="hinge", pos=(1, 0, 0)), geom("box", HALF))
        model = self.read(body("base", geom("box", HALF), arm))
        self.assertEqual(
            [(it.name, it.kind) for it in model.joints],
            [("", "fixed"), ("x", "slide"), ("y", "slide"), ("arm", "hinge")],
        )
        whole, lost = parts_of(model)
        self.assertEqual(([it.name for it in whole.tree()], lost), (["base", "x", "y", "arm"], []))

    def test_what_hangs_on_nothing_is_loose(self):
        cube = geom("box", HALF)
        model = self.read(
            geom("box", (2, 2, 0.1)),
            body("a", cube),
            body("b", tag("freejoint"), cube),
            body("c", tag("joint", type="free"), cube),
        )
        self.assertEqual([(it.kind, it.parent, it.child) for it in model.joints], [("fixed", "", "body 1")])
        whole, lost = parts_of(model)
        self.assertEqual((whole.parts, lost), ([], ["b, c are loose in the file, and here a part of a"]))

    def test_what_holds_two_bodies_together(self):
        a, b = (body(name, tag("site", name=f"s{name}"), tag("freejoint"), geom("box", HALF)) for name in "ab")
        for ends in ({"body1": "a", "body2": "b"}, {"site1": "sa", "site2": "sb"}):
            [held] = self.read(tag("equality", tag("weld", **ends)), a, b).joints
            self.assertEqual((held.kind, held.parent, held.child), ("fixed", "body 1", "body 2"))

    def test_what_is_not_kept_is_said(self):
        def told(*more: str, joints: Any = ("hinge", "hinge"), equal: str = "") -> tuple[list[str], list[str]]:
            a, b = (
                body(name, tag("joint", name=f"j{name}", type=kind), geom("box", HALF))
                for name, kind in zip("ab", joints)
            )
            model = self.read(*more, tag("equality", equal), a, b)
            return [it.kind for it in model.joints], model.left_out

        two = {"body1": "a", "body2": "b"}
        ends = {"joint1": "ja", "joint2": "jb"}
        alone = ": here each moves by itself"
        rope = tag("tendon", tag("fixed", *(tag("joint", joint=it, coef=1) for it in ("ja", "jb")), name="rope"))
        drives = tag("actuator", tag("motor", joint="ja", name="motor"), tag("position", joint="jb"))
        free = ["hinge", "hinge"]
        for got, wanted in (
            (told(), (free, [])),
            (told(joints=("ball", "hinge")), (["fixed", "hinge"], [f"ja is {STILL} a ball joint"])),
            (told(rope), (free, [f"rope couples joints (tendon){alone}"])),
            (told(drives), (free, ["motor, jb drive something in the file: here nothing does"])),
            (told(equal=tag("weld", **two)), ([*free, "fixed"], [])),
            (told(equal=tag("weld", active="false", **two)), (free, [])),
            (
                told(equal=tag("connect", anchor=(0, 0, 0), **two)),
                ([*free, "fixed"], [f"what connects a and b is {STILL} a ball joint"]),
            ),
            (told(equal=tag("joint", **ends)), (free, [f"ja couples joints (equality){alone}"])),
            (told(equal=tag("joint", name="gear", **ends)), (free, [f"gear couples joints (equality){alone}"])),
        ):
            self.assertEqual(got, wanted)


class MjcfFiles(FromMjcf):
    def test_a_copy_finds_what_the_file_includes_and_what_that_does(self):
        """A `meshdir` may come after what is included, and what it includes is found from its own folder too."""
        self.mesh("robot/own/shapes/a.stl", (1, 1, 1))
        self.mesh("robot/own/shapes/b & c.stl", (2, 1, 1))
        self.mesh("robot/scene/here.stl", (3, 1, 1))
        self.file(tag("mujocoinclude"), "robot/old/one.xml")
        Image.new("RGB", (4, 4), (0, 0, 255)).save(self.tmp / "robot/own/sea.png")
        shapes = tag("mesh", name="a", file="a.stl") + tag("mesh", name="b", file="b &amp; c.stl")
        looks = tag("texture", name="sea", type="2d", file="sea.png") + tag("material", name="sea", texture="sea")
        self.file(tag("mujocoinclude", tag("asset", shapes, looks)), "robot/kit/of/assets.xml")
        self.file(tag("mujocoinclude", tag("include", file="assets.xml")), "robot/kit/of/all.xml")
        path = self.file(
            self.whole(
                tag("include", file="../kit/of/all.xml"),
                tag("compiler", meshdir="../own/shapes", texturedir="../own"),
                "<!-- <include file='../old/one.xml'/> -->",
                geom("mesh", mesh="a", material="sea"),
                geom("mesh", mesh="b", pos=(5, 0, 0)),
            ),
            "robot/scene/it.xml",
        )
        try:
            model = read(path)
        except ValueError as e:  # only skip on genuinely old MuJoCo (< 3.3), never hide regressions on >= 3.3
            ver = tuple(int(p) for p in mujoco.__version__.split(".")[:2])
            if ver < (3, 3):
                self.skipTest(str(e))
            raise
        self.assertEqual(self.colors(model), [BLUE, None])
        kit, own = ["kit/of/all.xml", "kit/of/assets.xml"], ["own/sea.png", "own/shapes/a.stl", "own/shapes/b & c.stl"]
        self.assertEqual(self.assert_found_in_a_copy(path), [*kit, *own, "scene/it.xml"])

    def test_a_copy_finds_what_is_there_by_its_name_alone(self):
        """What a file says of folders does not count with `strippath`: they are those of another computer."""
        self.mesh("robot/a.stl")
        mesh = tag("asset", tag("mesh", name="a", file="/home/of/another/a.stl"))
        text = self.whole(tag("compiler", strippath="true"), mesh, geom("mesh", mesh="a"))
        self.assertEqual(self.assert_found_in_a_copy(self.file(text, "robot/it.xml")), ["a.stl", "it.xml"])

    def test_what_is_named_by_a_whole_path_stays_there_and_that_is_said(self):
        far = self.mesh("far/away.stl")
        mesh = tag("asset", tag("mesh", name="it", file=str(far)))
        path = self.file(self.whole(mesh, geom("mesh", mesh="it")), "robot/it.xml")
        model = read(path)
        why = "named by a whole path, and not copied: where that is not, the asset cannot be imported again"
        self.assertEqual((model.files, model.left_out), ([], [f"away.stl is {why}"]))

    def test_what_mujoco_refuses_is_said_in_its_words(self):
        missing = tag("asset", tag("mesh", name="it", file="gone.stl"))
        for inside, said in (
            ([missing, geom("mesh", mesh="it")], "gone.stl"),
            ([geom("sphere", 1, colour="red")], "colour"),
        ):
            with self.assertRaises(ValueError) as told:
                self.read(*inside)
            self.assertRegex(str(told.exception), f"^{self.tmp / 'it.xml'}: .*{said}")
            self.assertNotIn("\n", str(told.exception))

    def test_what_is_wrong_for_a_simulation_does_no_harm(self):
        turns, slides = (tag("joint", type=kind, axis=(1, 0, 0), stiffness=1) for kind in ("hinge", "slide"))
        cube = geom("box", HALF)
        no_inertia = tag("inertial", pos=(0, 0, 0), mass=1, diaginertia=(1, 1, 9))
        for why, inside in (
            ("two hinges on one axis: there is no one way that they turn", [body("a", turns, turns, cube)]),
            ("nothing can have that inertia", [body("a", turns, turns, no_inertia, cube)]),
            (
                "what moves weighs nothing",
                [body("a", turns, body("b", slides, geom("box", HALF, **ONLY_SEEN, mass=0)))],
            ),
            (
                "a pose for other joints",
                [tag("keyframe", tag("key", qpos=(1, 2, 3, 4))), body("a", turns, turns, cube)],
            ),
            ("a word that is no longer used", [tag("compiler", settotalmass=5), body("a", turns, turns, cube)]),
            (
                "a fall without an end",
                [tag("option", gravity=(0, 0, -1e12)), body("a", slides, slides, cube, euler=(0, 90, 0))],
            ),
        ):
            with self.subTest(why), warnings.catch_warnings():
                warnings.simplefilter("error")
                self.assertEqual(len(self.read(*inside).joints), 2)

    def test_nothing_is_left_where_it_runs(self):
        """MuJoCo puts what it warns of into a file in that folder, if nothing else is to be done with it."""
        path = self.file(self.whole(body("a", tag("freejoint"), geom("box", HALF))))
        falls = mujoco.MjModel.from_xml_path(str(path))

        def warns(*_: Any) -> None:
            state = mujoco.MjData(falls)
            state.qvel[:] = np.nan
            mujoco.mj_step(falls, state)

        warned: list[str] = []
        self.addCleanup(os.chdir, os.getcwd())
        self.addCleanup(mujoco.set_mju_user_warning, mujoco.get_mju_user_warning())
        os.chdir(self.tmp)
        mujoco.set_mju_user_warning(None)
        with unittest.mock.patch.object(mujoco, "mj_kinematics", warns):
            read(path)
        self.assertEqual(os.listdir(), ["it.xml"])
        mujoco.set_mju_user_warning(warned.append)
        read(path)
        warns()
        self.assertEqual(len(warned), 1, "afterwards it is as it was")


# -- both --------------------------------------------------------------------------------------------------------------


def urdf_cabinet(collides: bool) -> str:
    """That of test_usd_import.py."""
    t = 0.02

    def boards(*some: Any) -> str:
        each = [(tag("box", size=size), {"at": at}) for size, at in some]
        return "".join(how(what, **where) for what, where in each for how in ([seen, hit] if collides else [seen]))

    turn, slide = (tag("limit", lower=low, upper=0) for low in (math.radians(-110), -0.3))
    return tag(
        "robot",
        link("Frame", boards(*BOARDS["Frame"])),
        link("Door", boards(((0.56, t, 0.22), (0.28, 0, 0.11)))),
        link("Knob", boards(((0.04, 0.04, 0.04), (0, 0, 0)))),
        link("Drawer", boards(*BOARDS["Drawer"])),
        joint("revolute", "door_hinge", "Frame", "Door", tag("axis", xyz=(0, 0, 1)), turn, at=(-0.28, -0.19, 0.26)),
        joint("fixed", "knob_screw", "Door", "Knob", at=(0.48, -0.03, 0.11)),
        joint("prismatic", "rails", "Frame", "Drawer", tag("axis", xyz=(0, 1, 0)), slide, at=(0, 0, 0.04)),
    )


def mjcf_cabinet(collides: bool) -> str:
    t = 0.02
    how = {} if collides else ONLY_SEEN

    def boards(*some: Any) -> str:
        return "".join(geom("box", tuple(it / 2 for it in size), pos=at, **how) for size, at in some)

    door = body(
        "Door",
        tag("joint", type="hinge", axis=(0, 0, 1), range=(-110, 0)),
        boards(((0.56, t, 0.22), (0.28, 0, 0.11))),
        body("Knob", boards(((0.04, 0.04, 0.04), (0, 0, 0))), pos=(0.48, -0.03, 0.11)),
        pos=(-0.28, -0.19, 0.26),
    )
    rails = tag("joint", type="slide", axis=(0, 1, 0), range=(-0.3, 0))
    drawer = body("Drawer", rails, boards(*BOARDS["Drawer"]), pos=(0, 0, 0.04))
    return tag("mujoco", tag("worldbody", body("Frame", boards(*BOARDS["Frame"]), door, drawer)))


BOARDS = {
    "Frame": [
        ((0.6, 0.4, 0.02), (0, 0, 0.01)),
        ((0.6, 0.4, 0.02), (0, 0, 0.49)),
        ((0.02, 0.4, 0.5), (-0.29, 0, 0.25)),
        ((0.02, 0.4, 0.5), (0.29, 0, 0.25)),
        ((0.6, 0.02, 0.5), (0, 0.19, 0.25)),
    ],
    "Drawer": [
        ((0.56, 0.36, 0.02), (0, 0, 0.01)),
        ((0.56, 0.02, 0.2), (0, -0.17, 0.1)),
        ((0.56, 0.02, 0.2), (0, 0.17, 0.1)),
        ((0.02, 0.36, 0.2), (-0.27, 0, 0.1)),
        ((0.02, 0.36, 0.2), (0.27, 0, 0.1)),
    ],
}


class Import(FromXml):
    def setUp(self):
        super().setUp()
        for name in ("thumbnail", "side_views"):
            patch = unittest.mock.patch.object(importer.preview, name)
            patch.start()
            self.addCleanup(patch.stop)

    def add(self, path: Path, **options: Any) -> tuple[dict[str, Any], Path]:
        given = importer.ImportOptions(library_dir=self.tmp / "mine", asset_id="it", overwrite=True, **options)
        done = importer.import_asset(path, given)
        return done, Path(done["dir"])

    def made(self, folder: Path) -> dict[str, Any]:
        """What asset.yaml says of an asset and of each of its parts, but for where that is from."""
        files = sorted(folder.rglob("asset.yaml"))
        return {str(it.parent.relative_to(folder)): {**manifest.read_yaml(it), "import": None} for it in files}

    def test_a_cabinet_is_the_same_asset_whatever_it_is_written_as(self):
        head = '#usda 1.0\n(\n    upAxis = "Z"\n    metersPerUnit = 1\n)\n'
        for collides in (False, True):
            usd = self.file(head + "\n".join(cabinet(HITS if collides else "")), f"it{collides:d}.usda")
            done, folder = self.add(usd)
            wanted, moves = self.made(folder), done["moves"]
            self.assertEqual((len(wanted), len(moves), done["warnings"]), (4, 2, []))
            for name, text in (("it.urdf", urdf_cabinet(collides)), ("it.xml", mjcf_cabinet(collides))):
                done, folder = self.add(self.file(text, name))
                self.assertEqual((done["moves"], done["warnings"]), (moves, []), name)
                self.assertEqual(self.made(folder), wanted, name)
                again = importer.reimport(folder)
                self.assertEqual((again["moves"], self.made(folder)), (moves, wanted), name)

    def test_an_asset_that_somebody_made_of_one_gets_its_parts_by_an_upgrade(self):
        """As it is without the tools too: the file with what was beside it, and no word of what moves."""
        self.file("fw_asset_lib: 1\nname: lib\n", "lib/library.yaml")
        size = (0.04, 0.04, 0.04)
        for name, text, box, knob in (
            ("urdf", urdf_cabinet(True), tag("box", size=size), tag("mesh", filename="../meshes/knob.stl")),
            ("xml", mjcf_cabinet(True), geom("box", (0.02, 0.02, 0.02), pos=(0, 0, 0)), geom("mesh", mesh="knob")),
        ):
            asset = self.tmp / "lib/assets" / name
            self.mesh(f"lib/assets/{name}/meshes/knob.stl", size)
            meshes = tag("compiler", meshdir="../meshes") + tag("asset", tag("mesh", name="knob", file="knob.stl"))
            self.assertIn(box, text)
            text_of_it = text.replace(box, knob).replace("<mujoco>", f"<mujoco>{meshes}")
            self.file(text_of_it, f"lib/assets/{name}/robot/it.{name}")
            self.file(f"name: Cabinet\nmodel: robot/it.{name}\n", f"lib/assets/{name}/asset.yaml")
            [done] = importer.upgrade(self.tmp / "lib")["upgraded"]
            shutil.rmtree(asset / "robot")
            shutil.rmtree(asset / "meshes")
            for _ in range(2):
                self.assertEqual(
                    [(it["name"], it["type"]) for it in done["moves"]], [("door", "hinge"), ("drawer", "slide")]
                )
                files = {str(it.relative_to(asset / "src")) for it in (asset / "src").rglob("*.*")}
                self.assertEqual(files, {f"robot/it.{name}", "meshes/knob.stl"})
                [done] = [
                    it for it in importer.upgrade(self.tmp / "lib", overwrite=True)["upgraded"] if name in it["ref"]
                ]

    def test_an_end_that_is_nowhere_is_none(self):
        """A slide has to end somewhere for the simulators, or not at all: 1 km is as good as nowhere."""
        cube = geom("box", HALF)
        for low, high, wanted in (
            ("-inf", "inf", None),
            (-1e16, 1e16, None),
            (0, 1e16, (0, 1000)),
            (-0.5, 0.5, (-0.5, 0.5)),
        ):
            limit = tag("limit", lower=low, upper=high)
            texts = [
                tag("robot", link("a", seen(CUBE)), link("b", seen(CUBE)), joint("prismatic", "j", "a", "b", limit)),
            ]
            if low != "-inf":  # no word of an MJCF
                slide = tag("joint", type="slide", range=(low, high))
                texts.append(tag("mujoco", tag("worldbody", body("a", cube, body("b", slide, cube)))))
            for text in texts:
                whole, _ = parts_of(read(self.file(text)))
                self.assertEqual(getattr(whole.parts[0].joint, "range", ""), wanted, text)
        turns = tag("limit", lower=-1e9, upper=1e9)
        text = tag("robot", link("a", seen(CUBE)), link("b", seen(CUBE)), joint("revolute", "j", "a", "b", turns))
        done, _ = self.add(self.file(text))
        self.assertEqual(done["moves"], [{"name": "b", "type": "hinge"}], "it goes round")

    def test_a_joint_is_slowed_by_what_the_file_says(self):
        """Where that is nothing, by what the joint moves: here a cubic metre as heavy as water, which has 1000 / 6 kg m^2.
        Less than nothing is nothing."""

        def told(text: str) -> dict[str, Any]:
            _, folder = self.add(self.file(text))
            self.assertNotRegex((folder / "asset.yaml").read_text(), r"(damping|friction|stiffness): \d+\.0\n")
            got = manifest.read_yaml(folder / "asset.yaml")["object"]["group"]["b"]["joint"]
            return {key: it for key, it in got.items() if key not in ("type", "axis", "at")}

        small = hit(tag("box", size=(0.5, 0.5, 0.5)))
        for said, collides, wanted in (
            ({"damping": 3}, "", {"damping": 3}),
            ({"damping": 1e-6, "friction": 2}, "", {"damping": 1e-6, "friction": 2}),
            ({"damping": -1, "friction": 2}, "", {"damping": 0, "friction": 2}),
            ({"damping": 0, "friction": -1}, "", {"damping": 333}),
            ({}, "", {"damping": 333}),
            ({}, small, {"damping": 10.4}),  # it is as heavy as what it collides as
        ):
            wheel = joint("continuous", "j", "a", "b", tag("dynamics", **said))
            text = tag("robot", link("a", seen(CUBE)), link("b", seen(CUBE), collides), wheel)
            self.assertEqual(told(text), wanted, said)
        for spring, wanted in (({}, {}), ({"stiffness": -1}, {}), ({"stiffness": 1}, {"stiffness": 1})):
            swings = body("b", tag("joint", type="hinge", **spring), geom("box", HALF, **ONLY_SEEN))
            text = tag("mujoco", tag("worldbody", body("a", geom("box", HALF), swings)))
            self.assertEqual(told(text), {"damping": 333, **wanted}, f"{spring}, and it collides as nothing")

    def test_what_nothing_slows_in_the_file_soon_does_however_large_it_is(self):
        """It loses most of its speed in half a second, with all that hangs on it: the damping is twice what that weighs, as
        MuJoCo has it."""

        def block(size: float, half: tuple[float, ...], x: float, mass: float) -> str:
            return geom("box", tuple(it * size for it in half), pos=(x * size, 0, 0), mass=mass)

        for size, mass in ((2.0, 200.0), (0.1, 2e-6)):
            slides, swings = tag("joint", type="slide", axis=(1, 0, 0)), tag("joint", type="hinge", axis=(0, 1, 0))
            weight = body("weight", slides, block(size, (0.1, 0.1, 0.1), 0.7, mass))
            arm = body("arm", swings, block(size, (0.5, 0.05, 0.1), 0.5, mass), weight)
            text = tag("mujoco", tag("worldbody", body("base", geom("box", HALF), arm, pos=(0, 0, 3))))
            _, folder = self.add(self.file(text))
            joints = manifest.read_yaml(folder / "asset.yaml")["object"]["group"]["arm"]
            got = [it["joint"]["damping"] for it in (joints, joints["group"]["weight"])]
            np.testing.assert_allclose(got, 2 * mujoco.MjModel.from_xml_string(text).dof_M0, rtol=0.005)
            self.assertEqual(manifest.read_yaml(folder / "parts/arm/asset.yaml")["mass"], mass)

    def test_what_weighs_next_to_nothing_does(self):
        file = self.file(tag("robot", link("fly", seen(CUBE), mass=2e-6)))
        _, folder = self.add(file)
        self.assertEqual(
            (importer.inspect(file)["mass"], manifest.read_yaml(folder / "asset.yaml")["mass"]), (2e-6, 2e-6)
        )

    def test_what_is_nothing_but_a_joint_weighs_little(self):
        """A hundredth of what hangs on it, where the file says nothing: with 1 kg, as a thing without a shape weighs in a
        world, what is light would not move as in the file."""
        ways = [tag("joint", name=name, type="slide", axis=axis) for name, axis in (("x", (1, 0, 0)), ("y", (0, 1, 0)))]
        arm = body("arm", *ways, tag("joint", type="hinge"), geom("box", HALF, mass=2))
        text = tag("mujoco", tag("worldbody", body("base", geom("box", HALF), arm)))
        _, folder = self.add(self.file(text))
        x = manifest.read_yaml(folder / "asset.yaml")["object"]["group"]["x"]
        self.assertEqual((x["mass"], x["group"]["y"]["mass"]), (0.0202, 0.02))
        self.assertEqual([key for key in ("asset", "group") if key in x["group"]["y"]["group"]["arm"]], ["asset"])
        links = [link("base", seen(CUBE)), link("x", mass=0.3), link("y"), link("arm", hit(CUBE))]
        joints = [joint("prismatic", f"to_{b}", a, b) for a, b in (("base", "x"), ("x", "y"), ("y", "arm"))]
        _, folder = self.add(self.file(tag("robot", *links, *joints)))
        x = manifest.read_yaml(folder / "asset.yaml")["object"]["group"]["x"]
        self.assertEqual((x["mass"], x["group"]["y"]["mass"]), (0.3, 10), "of a cubic metre as heavy as water")


if __name__ == "__main__":
    unittest.main()
