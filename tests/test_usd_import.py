"""What an import makes of a USD file, by examples: the shapes, colours, colliders, masses and joints that are read of it
(authoring/usd_model.py), the parts that these make (mechanism.py), and what is written of them (importer.py). That each
part is where the file has it, for any mechanism, is in test_mechanisms.py."""

from __future__ import annotations

import json
import math
import os
import random
import re
import shutil
import sys
import tempfile
import textwrap
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

try:
    import numpy as np
    import trimesh  # noqa: F401
    from pxr import Usd, UsdGeom, UsdUtils

    from fw_world.authoring import importer, manifest, worldc
    from fw_world.authoring.mechanism import Part, parts_of
    from fw_world.authoring.model import Model, read
    from fw_world.authoring.solids import volume
    from fw_world.authoring.usd_model import copy_with_references
except ImportError as e:
    raise unittest.SkipTest(f"needs the authoring extra (pip install -e '.[authoring]'): {e}") from e

try:
    import mujoco
except ImportError:
    mujoco = None

HAS_WORLDC = (Path(worldc.__file__).parent / "worldc.cjs").exists() and shutil.which("node") is not None
BODY = "PhysicsRigidBodyAPI"
HITS = "PhysicsCollisionAPI"


def prim(what: str, *inside: str, apis: str = "", **about: str) -> str:
    """A prim, as `Xform "door"`, with its attributes and children, its applied schemas and other metadata."""
    if apis:
        about["prepend apiSchemas"] = "[" + ", ".join(f'"{it}"' for it in apis.split()) + "]"
    said = "".join(f"    {key} = {value}\n" for key, value in about.items())
    kind = "" if what.split()[0] in ("def", "over", "class") else "def "
    body = textwrap.indent("\n".join(inside), "    ")
    return f"{kind}{what}{f' ({chr(10)}{said})' if said else ''}\n{{\n{body}\n}}\n"


def place(at: Any = (0, 0, 0), scale: Any = None) -> str:
    ops = [f"double3 xformOp:translate = {tuple(at)}", *([f"float3 xformOp:scale = {tuple(scale)}"] if scale else [])]
    order = ", ".join(['"xformOp:translate"', *(['"xformOp:scale"'] if scale else [])])
    return "\n".join([*ops, f"uniform token[] xformOpOrder = [{order}]"])


def box(name: str, size: Any, at: Any = (0, 0, 0), *more: str, apis: str = "") -> str:
    return prim(f'Cube "{name}"', "double size = 1", place(at, size), *more, apis=apis)


def body(name: str, *inside: str, apis: str = "") -> str:
    return prim(f'Xform "{name}"', *inside, apis=f"{BODY} {apis}")


def joint(
    kind: str, name: str, first: str, second: str, *more: str, on: Any = None, to: Any = None, apis: str = ""
) -> str:
    """One between two bodies ("": the world), at a point of each."""
    ends = [f"rel physics:body{i} = <{path}>" for i, path in enumerate((first, second)) if path]
    ends += [f"point3f physics:localPos{i} = {tuple(at)}" for i, at in enumerate((on, to)) if at]
    return prim(f'Physics{kind}Joint "{name}"', *ends, *more, apis=apis)


def axis(letter: str, low: float | None = None, high: float | None = None) -> str:
    ends = [f"float physics:{name}Limit = {v}" for name, v in (("lower", low), ("upper", high)) if v is not None]
    return "\n".join([f'uniform token physics:axis = "{letter}"', *ends])


def drive(way: str, **said: Any) -> str:
    return "\n".join(f"float drive:{way}:physics:{name} = {value}" for name, value in said.items())


def material(name: str, color: Any) -> str:
    shader = [
        'uniform token info:id = "UsdPreviewSurface"',
        f"color3f inputs:diffuseColor = {color}",
        "token outputs:surface",
    ]
    out = f"token outputs:surface.connect = </looks/{name}/of.outputs:surface>"
    return prim(f'Material "{name}"', out, prim('Shader "of"', *shader))


RED, GREEN, BLUE = np.eye(3).tolist()
SQUARES = """point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (2, 0, 0), (2, 1, 0)]
int[] faceVertexCounts = [4, 4]
int[] faceVertexIndices = [0, 1, 2, 3, 1, 4, 5, 2]"""


class FromUsd(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.files = 0

    def file(self, *prims: str, up: str = "Z", unit: float = 1.0, **about: Any) -> Path:
        """A stage; each in a file of its own, as USD remembers what was in one."""
        self.files += 1
        out = self.tmp / f"it{self.files}.usda"
        said = {"upAxis": f'"{up}"', "metersPerUnit": unit, **about}
        head = "".join(f"    {key} = {value}\n" for key, value in said.items())
        out.write_text(f"#usda 1.0\n(\n{head})\n" + "\n".join(prims))
        return out

    def read(self, *prims: str, **about: Any) -> Model:
        return read(self.file(*prims, **about))

    def parts(self, *prims: str, **about: Any) -> tuple[Part, list[str]]:
        """The part that the others hang on, and what is said to be lost."""
        model = self.read(*prims, **about)
        whole, lost = parts_of(model)
        return whole, [*model.left_out, *lost]


def reach(model: Model) -> list[tuple[Any, Any]]:
    return sorted((tuple(np.round(it.mesh.lo, 4) + 0.0), tuple(np.round(it.mesh.hi, 4) + 0.0)) for it in model.pieces)


def around(at: Any, half: Any) -> tuple[Any, Any]:
    return tuple(np.round(np.subtract(at, half), 4)), tuple(np.round(np.add(at, half), 4))


class Shapes(FromUsd):
    def test_what_is_in_instances_is_there_too(self):
        lamp = prim(
            'class Xform "lamp"',
            box("foot", (0.2, 0.2, 0.1)),
            prim('Sphere "bulb"', "double radius = 0.1", place((0, 0, 0.5))),
        )
        shown = {"instanceable": "true", "prepend references": "</lamp>"}
        model = self.read(
            lamp, prim('Xform "a"', place((1, 0, 0)), **shown), prim('Xform "b"', place((0, 2, 0), (2, 2, 2)), **shown)
        )
        wanted = [
            around((1, 0, 0), (0.1, 0.1, 0.05)),
            around((1, 0, 0.5), 0.1),
            around((0, 2, 0), (0.2, 0.2, 0.1)),
            around((0, 2, 1), 0.2),
        ]
        np.testing.assert_allclose(reach(model), sorted(wanted), atol=1e-3)

    def test_what_a_point_instancer_repeats(self):
        """Once, and none by itself, be it hidden or not."""
        many = prim(
            'PointInstancer "many"',
            place((0, 0, 1)),
            "int[] protoIndices = [0, 1, 0, 1]",
            "point3f[] positions = [(0, 0, 0), (1, 0, 0), (2, 0, 0), (3, 0, 0)]",
            "float3[] scales = [(1, 1, 1), (1, 1, 1), (2, 2, 2), (1, 1, 1)]",
            "int64[] invisibleIds = [3]",
            "rel prototypes = [</many/kinds/small>, </many/kinds/large>]",
            prim('over "kinds"', box("small", (0.1, 0.1, 0.1)), box("large", (0.4, 0.4, 0.4))),
        )
        wanted = [around((0, 0, 1), 0.05), around((1, 0, 1), 0.2), around((2, 0, 1), 0.1)]
        for text in (many, many.replace('over "kinds"', 'def Scope "kinds"')):
            self.assertEqual(reach(self.read(text)), wanted)

    def test_every_simple_shape_is_as_large_as_usd_says(self):
        round_ = "double radius = 0.1\ndouble height = 1"
        kinds = {"Cylinder": round_, "Capsule": round_, "Cone": round_, "Plane": "double width = 2\ndouble length = 3"}
        for kind, lines in {**kinds, "Sphere": "double radius = 0.3", "Cube": "double size = 0.3"}.items():
            for letter in "XYZ" if kind in kinds else "Z":
                file = self.file(prim(f'{kind} "it"', lines, f'uniform token axis = "{letter}"'))
                [piece] = read(file).pieces
                stage = Usd.Stage.Open(str(file))
                shape = UsdGeom.Gprim(stage.GetPrimAtPath("/it"))
                wanted = shape.ComputeExtentFromPlugins(shape, Usd.TimeCode.Default())
                np.testing.assert_allclose(
                    [piece.mesh.lo, piece.mesh.hi], wanted, atol=2e-3, err_msg=f"{kind} {letter}"
                )

    def test_only_what_is_to_be_seen_is_drawn(self):
        """What is there to collide, or hidden, is not of its looks; unless there is nothing else."""
        guide = box("hit", (1, 1, 1), (0, 0, 0), 'uniform token purpose = "guide"', apis=HITS)
        hidden = prim('Xform "off"', 'token visibility = "invisible"', box("inner", (3, 3, 3)))
        seen = box("look", (0.5, 0.5, 0.5))
        model = self.read(guide, hidden, seen)
        self.assertEqual([it.seen for it in model.pieces], [False, False, True])
        self.assertEqual([it.collides is not None for it in model.pieces], [True, False, False])
        np.testing.assert_allclose(model.mesh.size, 0.5)
        np.testing.assert_allclose(self.read(guide).mesh.size, 1)
        with self.assertRaisesRegex(ValueError, "no triangles in it"):
            self.read(prim('Xform "nothing"'))

    def test_what_is_said_of_a_whole_is_said_of_its_shapes(self):
        """That it collides, and how: as Isaac writes a URDF, in instances, of whose shapes nothing can be said."""
        off = "bool physics:collisionEnabled = 0"
        kinds = prim('class "kinds"', prim('Mesh "sheet"', SQUARES), box("cube", (1, 1, 1)))
        hull = 'uniform token physics:approximation = "convexHull"'
        shown = {"instanceable": "true", "prepend references": "</kinds>", "apis": f"{HITS} PhysicsMeshCollisionAPI"}
        cup = body("cup", box("in_it", (1, 1, 1)))
        for about, said in (("", ["hull", "box"]), (off, [None, None])):
            model = self.read(kinds, prim('Xform "hits"', hull, about, **shown), box("top", (1, 1, 1)))
            found = {it.body: [] for it in model.pieces} | {"top": model.pieces[-1].collides}
            for it in model.pieces[:-1]:
                found[it.body].append(getattr(it.collides, "kind", it.collides))
            self.assertEqual(found, {"": said, "top": None}, about)
        inner = prim('Xform "inner"', off, box("a", (1, 1, 1)), box("b", (1, 1, 1), apis=HITS), apis=HITS)
        model = self.read(prim('Xform "table"', inner, box("c", (1, 1, 1)), cup, apis=HITS))
        self.assertEqual(
            [it.collides is not None for it in model.pieces],
            [False, True, True, False],
            "the nearest that says it, but for what is a body of its own",
        )

    def test_a_box_or_a_sphere_around_a_mesh_is_one_where_the_mesh_is(self):
        """As large as it is there, however it is stretched, and turned as what is drawn in it is."""
        corners = [(x, y, z) for x in (-1, 1) for y in (-0.2, 0.2) for z in (-0.1, 0.1)]
        turn = np.array([[0.8, 0.6, 0], [-0.6, 0.8, 0], [0, 0, 1]])
        scale = np.array([2.0, 0.5, 1.0])
        # drawn so that it is a turned board once it is stretched, which it is not in its own frame
        drawn = [tuple(map(float, it)) for it in np.array(corners) @ turn / scale]
        mesh = f"""point3f[] points = {drawn}
            int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
            int[] faceVertexIndices = [0, 1, 3, 2, 4, 6, 7, 5, 0, 4, 5, 1, 2, 3, 7, 6, 0, 2, 6, 4, 1, 5, 7, 3]"""
        for how, kind, size in (("Cube", "box", (1, 0.2, 0.1)), ("Sphere", "sphere", (np.linalg.norm((1, 0.2, 0.1)),))):
            said = f'uniform token physics:approximation = "bounding{how}"'
            hits = {"apis": f"{HITS} PhysicsMeshCollisionAPI"}
            one = prim('Mesh "it"', mesh, said, place((0, 0, 0), tuple(map(float, scale))), **hits)
            [piece] = self.read(prim('Xform "at"', place((3, 0, 0)), one)).pieces
            got = piece.collides.settled()
            self.assertEqual(got.kind, kind)
            np.testing.assert_allclose(got.place[3, :3], (3, 0, 0), atol=1e-6)
            if kind == "box":
                np.testing.assert_allclose(sorted(got.size, reverse=True), size, atol=1e-6)
                np.testing.assert_allclose(got.volume, 8 * np.prod(size), rtol=1e-5)
                np.testing.assert_allclose(got.place[:3, :3], turn, atol=1e-6)
            else:
                self.assertGreaterEqual(got.size[0], size[0] - 1e-6)
                self.assertLessEqual(got.size[0], 1.3 * size[0])

    def test_the_faces_of_a_mesh_are_turned_outwards(self):
        """A file may count their corners the other way round, and so does what is mirrored."""
        cube = f"""point3f[] points = {[(x, y, z) for x in (0, 1) for y in (0, 1) for z in (0, 1)]}
            int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
            int[] faceVertexIndices = [0, 1, 3, 2, 4, 6, 7, 5, 0, 4, 5, 1, 2, 3, 7, 6, 0, 2, 6, 4, 1, 5, 7, 3]"""
        left = 'uniform token orientation = "leftHanded"'
        mirror = place((0, 0, 0), (-1, 2, 1))
        for lines, holds in (((cube,), 1), ((cube, left), -1), ((cube, mirror), 2), ((cube, left, mirror), -2)):
            mesh = self.read(prim('Mesh "it"', *lines)).mesh
            self.assertAlmostEqual(volume(mesh.verts, mesh.faces), holds, places=6, msg=lines[1:])

    def test_a_shape_that_is_not_read_is_named(self):
        curve = prim('BasisCurves "wire"', "int[] curveVertexCounts = [4]")
        model = self.read(box("a", (1, 1, 1)), curve, curve.replace("wire", "cable"), prim('Points "dust"'))
        self.assertEqual(
            model.left_out,
            ["2 shapes of a type that is not read: BasisCurves", "1 shape of a type that is not read: Points"],
        )

    def test_only_what_the_file_says_is_its_model(self):
        """That is what a reference to the file brings: its default prim, if it names one."""
        cube = box("it", (1, 1, 1))
        arm = body("arm", place((2, 0, 0)), cube)
        hinge = joint("Revolute", "hinge", "/stand", "/robot/arm", axis("Z"), on=(0, 1, 0), to=(0, 0, 0))
        stage = (
            prim('Xform "robot"', arm, hinge.replace("\n", "\n    ")),
            body("stand", place((2, -1, 0)), cube),
            body("ground", box("it", (50, 50, 0.1)), joint("Fixed", "weld", "", "/ground")),
            prim('Xform "lamp"', prim('Sphere "bulb"', "double radius = 1", 'token visibility = "invisible"')),
            prim('Scope "looks"', material("red", (1, 0, 0))),
        )
        model = self.read(*stage, defaultPrim='"robot"')
        self.assertEqual(reach(model), [around((2, 0, 0), (0.5,) * 3)])
        self.assertEqual((list(model.bodies), [it.name for it in model.joints]), (["/robot/arm"], ["hinge"]))
        [found] = model.joints
        self.assertEqual((found.parent, found.child, found.drawn), ("", "/robot/arm", 0))
        np.testing.assert_allclose(found.at, (2, 0, 0), err_msg="where it is on what is not here")
        self.assertEqual(
            model.left_out, ["stand, ground are outside of what the file says is its model (robot), and left out"]
        )
        self.assertEqual(len(self.read(*stage).pieces), 4)
        self.assertEqual(len(self.read(*stage, defaultPrim='"nothing"').pieces), 4, "it names one that is not there")
        only = self.read(prim('Xform "a"', cube), prim('Xform "b"', cube), defaultPrim='"a"')
        self.assertEqual(
            only.left_out, ["b is outside of what the file says is its model (a), and left out"], "and for one"
        )

    def test_no_stage(self):
        bad = self.tmp / "bad.usda"
        bad.write_text("#usda 1.0\ndef {")
        with self.assertRaisesRegex(ValueError, r"bad\.usda: not a USD stage$"):
            read(bad)


class Files(FromUsd):
    """What a file refers to goes with it into src/, from wherever that is."""

    def write(self, file: Path, *prims: str) -> Path:
        file.parent.mkdir(parents=True, exist_ok=True)
        head = '(\n    defaultPrim = "it"\n    metersPerUnit = 1\n    upAxis = "Z"\n)\n'
        file.write_text(f"#usda 1.0\n{head}" + prim('Xform "it"', *prims))
        return file

    def pictures(self, *files: str) -> str:
        lines = [f"asset inputs:file{i} = @{file}@" for i, file in enumerate(files)]
        return prim('Material "looks"', prim('Shader "of"', *lines))

    def some_files(self, rng: random.Random, root: Path) -> Path:
        """Files in folders, some of one name, that refer to others in every way that a path can be written. Each has a
        box of a size of its own, and a picture that says whose it is."""
        folders = ["home", "home/in", "home/0", "home/in/deep", "other", "other/0", "far/in"]
        some = [root / rng.choice(folders) / rng.choice(("a.usda", "b.usda")) for _ in range(rng.randint(1, 7))]
        files = list(dict.fromkeys([root / "home" / "it.usda", *some]))
        refer: dict[Path, list[Path]] = {file: [] for file in files}
        for i, file in enumerate(files[1:], 1):
            for other in {files[rng.randrange(i)] for _ in range(2)}:
                refer[other].append(file)
        for i, (file, others) in enumerate(refer.items()):
            inside = [box("box", (1 + i / 100,) * 3), self.pictures("./maps/grain.png")]
            for j, other in enumerate(others):
                way = os.path.relpath(other, file.parent)
                ways = [str(other), f"./{way}", *([] if way.startswith("..") else [way])]
                there = {"prepend references": f"@{rng.choice(ways)}@"}
                inside.append(prim(f'Xform "of{j}"', place((3 * (j + 1), 2 * i, 0)), **there))
            self.write(file, *inside)
            (file.parent / "maps").mkdir(exist_ok=True)
            (file.parent / "maps" / "grain.png").write_text(str(file.parent))
        return files[0]

    def test_a_copy_finds_what_the_file_does(self):
        for seed in range(60):
            root = self.tmp / f"tree{seed}"
            file = self.some_files(random.Random(seed), root)
            before = reach(read(file))
            of = {str(it.parent) for it in root.rglob("*.usda")}
            copy = self.tmp / f"src{seed}"
            copy.mkdir()
            copy_with_references(file, copy)
            shutil.rmtree(root)
            model = read(copy / "it.usda")
            self.assertEqual((reach(model), model.left_out), (before, []), seed)
            _, pictures, _ = UsdUtils.ComputeAllDependencies(str(copy / "it.usda"))
            self.assertEqual(sorted(Path(it).read_text() for it in pictures), sorted(of), "each has its own")

    def test_what_was_side_by_side_stays_so(self):
        """Also in a folder that is linked."""
        really = self.tmp / "really"
        self.write(really / "parts" / "leg.usda", box("leg", (1, 1, 2)), self.pictures("./maps/grain.png"))
        refers = {"prepend references": "@../parts/leg.usda@"}
        for file in ("parts/maps/grain.png", "it/0/knob.png"):
            (really / file).parent.mkdir(parents=True, exist_ok=True)
            (really / file).write_text("a picture")
        self.write(really / "it" / "it.usda", self.pictures("./0/knob.png"), prim('Xform "a"', **refers))
        (self.tmp / "link").symlink_to(really)
        src = self.tmp / "src"
        src.mkdir()
        copy_with_references(self.tmp / "link" / "it" / "it.usda", src)
        self.assertEqual(
            sorted(it.relative_to(src).as_posix() for it in src.rglob("*.*")),
            ["0/knob.png", "1/leg.usda", "1/maps/grain.png", "it.usda"],
        )

    def test_what_is_not_there_is_said_if_it_has_shapes(self):
        """A picture or a material that is missing, as those of Omniverse are nearly everywhere, changes nothing."""
        legs = self.write(self.tmp / "parts" / "leg.usda", box("leg", (1, 1, 2)))
        refers = {"prepend references": "@./parts/leg.usda@"}
        (self.tmp / "grain.png").write_bytes(b"a picture")
        looks = self.pictures("OmniPBR.mdl", "./gone.png", "grain.png")
        table = self.write(self.tmp / "table.usda", looks, prim('Xform "legs"', **refers), box("top", (1, 1, 1)))
        with table.open("a") as f:
            f.write("# a word of whoever made it\n")
        done = importer.import_asset(table, importer.ImportOptions(library_dir=self.tmp / "lib"))
        self.assertEqual((done["bbox"], done["warnings"]), ([1, 1, 2], []))
        copied = Path(done["dir"], "src", "table.usda")
        self.assertEqual(copied.read_bytes(), table.read_bytes(), "nothing had to be written anew")
        other = self.tmp / "other" / "table.usda"
        other.parent.mkdir()
        other.write_text(table.read_text().replace("@./parts/", "@../parts/"))
        (self.tmp / "src").mkdir()
        copy_with_references(other, self.tmp / "src")
        said = re.findall("@.*?@", (self.tmp / "src" / "table.usda").read_text())
        self.assertEqual(sorted(said), ["@./0/leg.usda@", "@./gone.png@", "@OmniPBR.mdl@", "@grain.png@"])
        shutil.rmtree(legs.parent)
        again = importer.reimport(done["dir"])
        self.assertEqual((again["bbox"], again["warnings"]), ([1, 1, 2], []), "all that it needs is in src/")
        [said] = importer.inspect(table)["warnings"]
        self.assertEqual(said, "parts/leg.usda is not there, which the file refers to")
        all_ = [prim(f'Xform "x{i}"', **{"prepend references": f"@./parts/{i}.usda@"}) for i in range(7)]
        why = "table.usda: no triangles in it; parts/0.usda, .*, parts/4.usda and 2 more are not there, which the file"
        with self.assertRaisesRegex(ValueError, why):
            importer.inspect(self.write(self.tmp / "table.usda", *all_))

    def test_a_package_is_copied_as_it_is(self):
        self.write(self.tmp / "in" / "foot.usda", box("foot", (0.3, 0.3, 0.1)))
        foot = prim('Xform "foot"', **{"prepend references": "@./foot.usda@"})
        self.write(self.tmp / "in" / "leg.usda", box("leg", (1, 1, 2)), foot)
        pack = self.tmp / "in" / "leg.usdz"
        self.assertTrue(UsdUtils.CreateNewUsdzPackage(str(self.tmp / "in" / "leg.usda"), str(pack)))
        tables = [
            self.write(self.tmp / "of" / f"{name}.usda", prim('Xform "a"', **{"prepend references": f"@{ref}@"}))
            for name, ref in (("whole", pack), ("inside", f"{pack}[foot.usda]"))
        ]
        for file in (*tables, pack):
            copy = self.tmp / f"src_{file.stem}"
            copy.mkdir()
            packed = pack.read_bytes()
            copy_with_references(file, copy)
            [copied] = copy.rglob("*.usdz")
            self.assertEqual((copied.read_bytes(), reach(read(copy / file.name))), (packed, reach(read(file))))

    def test_what_could_not_be_copied_is_no_import(self):
        self.write(self.tmp / "parts" / "leg.usda", box("leg", (1, 1, 2)))
        table = self.write(
            self.tmp / "it" / "it.usda", prim('Xform "a"', **{"prepend references": "@../parts/leg.usda@"})
        )
        with (
            unittest.mock.patch.object(UsdUtils, "ModifyAssetPaths"),
            self.assertRaisesRegex(ValueError, r"it\.usda: what it refers to could not be copied"),
        ):
            copy_with_references(table, self.tmp / "parts")


class Colors(FromUsd):
    def colors(self, *lines: str, looks: str = "", more: str = "", **about: str) -> list[Any]:
        """Of the four triangles of two squares; None: the file says none."""
        apis = "MaterialBindingAPI" if "material:binding" in "".join(lines) else ""
        model = self.read(prim('Scope "looks"', looks), prim('Mesh "it"', SQUARES, *lines, apis=apis, **about), more)
        [mesh] = [it.mesh for it in model.pieces]
        return [None if plain else rgb for plain, rgb in zip(mesh.plain, np.round(mesh.face_rgb, 3).tolist())]

    def test_by_displayColor(self):
        def said(how: str, *values: Any) -> str:
            text = ", ".join(str(tuple(it)) for it in values)
            return f'color3f[] primvars:displayColor = [{text}] (\n    interpolation = "{how}"\n)'

        self.assertEqual(self.colors(), [None] * 4)
        self.assertEqual(self.colors(said("constant", RED)), [RED] * 4)
        self.assertEqual(self.colors(said("uniform", RED, BLUE)), [RED, RED, BLUE, BLUE])
        corners = said("vertex", RED, BLUE, BLUE, RED, BLUE, BLUE)
        self.assertEqual(self.colors(corners)[2:], [BLUE, BLUE])
        self.assertEqual(self.colors(said("faceVarying", *[GREEN] * 4, *[RED] * 4)), [GREEN, GREEN, RED, RED])
        by_number = said("uniform", RED, BLUE) + "\nint[] primvars:displayColor:indices = [1, 0]"
        self.assertEqual(self.colors(by_number), [BLUE, BLUE, RED, RED])
        self.assertEqual(self.colors(said("vertex", RED)), [None] * 4, "too few: it says nothing")
        half = self.colors(said("constant", (0.5, 0.5, 0.5)))[0]
        self.assertEqual(half, [0.735] * 3, "a file has them linear")

    def test_by_material(self):
        looks = material("red", (1, 0, 0)) + material("blue", (0, 0, 1))
        to_red = "rel material:binding = </looks/red>"
        self.assertEqual(self.colors(to_red, looks=looks), [RED] * 4)
        part = prim(
            'GeomSubset "second"',
            'uniform token elementType = "face"',
            'uniform token familyName = "materialBind"',
            "int[] indices = [1]",
            "rel material:binding = </looks/blue>",
            apis="MaterialBindingAPI",
        )
        self.assertEqual(self.colors(to_red, part, looks=looks), [RED, RED, BLUE, BLUE])
        color = "color3f[] primvars:displayColor = [(0, 1, 0)]"
        self.assertEqual(self.colors(color, to_red, looks=looks), [RED] * 4, "a material comes first")
        self.assertEqual(self.colors(color, part, looks=looks), [GREEN, GREEN, BLUE, BLUE])
        picture = prim(
            'Material "red"',
            prim('Shader "of"', "color3f inputs:diffuseColor.connect = </looks/red/map.outputs:rgb>"),
            prim('Shader "map"', "color3f outputs:rgb"),
        )
        self.assertEqual(self.colors(color, to_red, looks=picture), [GREEN] * 4, "of a picture it knows no colour")
        by_name = prim(
            'Material "red"',
            "color3f inputs:tint = (0, 0, 1)",
            prim('Shader "of"', "color3f inputs:diffuse_color_constant.connect = </looks/red.inputs:tint>"),
        )
        self.assertEqual(self.colors(to_red, looks=by_name), [BLUE] * 4, "one that the material hands to its shader")


class Weights(FromUsd):
    def masses(self, *prims: str, **about: Any) -> dict[str, float | None]:
        return {it.name: it.mass and round(it.mass, 5) for it in self.read(*prims, **about).bodies.values()}

    def test_what_the_file_says_a_body_weighs_or_what_it_is_made_of(self):
        """Once it says so of any the others weigh what they hold, as its simulator would have it."""
        cube = box("hit", (0.5, 0.5, 0.4), apis=HITS)
        by = "PhysicsMassAPI"
        self.assertEqual(self.masses(body("a", cube), body("b", cube)), {"a": None, "b": None})
        said = body("a", "float physics:mass = 3", cube, apis=by)
        self.assertEqual(self.masses(said, body("b", cube)), {"a": 3, "b": 100})
        dense = body("a", "float physics:density = 20", cube, apis=by)
        self.assertEqual(self.masses(dense), {"a": 2})
        in_it = body("a", box("hit", (0.5, 0.5, 0.4), (0, 0, 0), "float physics:mass = 7", apis=f"{HITS} {by}"))
        self.assertEqual(self.masses(in_it), {"a": 7})
        wood = prim('Material "wood"', "float physics:density = 500", apis="PhysicsMaterialAPI PhysicsMassAPI")
        bound = body("a", "rel material:binding:physics = </wood>", cube, apis="MaterialBindingAPI")
        self.assertEqual(self.masses(wood, bound), {"a": 50})
        self.assertEqual(self.masses(said, kilogramsPerUnit=0.001), {"a": 0.003})
        both = prim('Xform "hits"', box("one", (0.5, 0.5, 0.4)), box("two", (0.5, 0.5, 0.2), (1, 0, 0)), apis=HITS)
        self.assertEqual(self.masses(body("a", "float physics:density = 20", both, apis=by)), {"a": 3})
        size = "double radius = 0.5\ndouble height = 2"
        corner = """point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 2)]
            int[] faceVertexCounts = [3, 3, 3, 3]
            int[] faceVertexIndices = [0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]
            uniform token physics:approximation = "boundingCube\""""
        for what, about, holds in (
            ("Sphere", size, math.pi / 6),
            ("Cylinder", size, math.pi / 2),
            ("Capsule", size, math.pi * 2 / 3),
            ("Mesh", corner, 2),
        ):
            one = prim(f'{what} "it"', about, apis=f"{HITS} PhysicsMeshCollisionAPI")
            [mass] = self.masses(body("a", "float physics:density = 20", one, apis=by)).values()
            self.assertAlmostEqual(mass, 20 * holds, places=3, msg=what)
        large = body("a", "float physics:density = 0.02", place((0, 0, 0), (100, 100, 100)), cube, apis=by)
        self.assertEqual(self.masses(large, unit=0.01, kilogramsPerUnit=0.001), {"a": 2}, "20 kg/m3 as g/cm3")


class Joints(FromUsd):
    TWO = (body("wall", box("it", (0.1, 1, 1))), body("door", place((0.5, 0, 0)), box("it", (0.8, 0.1, 1))))

    def joint(self, text: str, **about: Any) -> Any:
        [found] = self.read(*self.TWO, text, **about).joints
        return found

    def test_a_hinge_and_a_slide(self):
        hinge = joint("Revolute", "hinge", "/wall", "/door", axis("Z", -90, 20), on=(0.05, 0, 0), to=(-0.45, 0, 0))
        got = self.joint(hinge)
        self.assertEqual(
            (got.name, got.kind, got.parent, got.child, got.range), ("hinge", "hinge", "/wall", "/door", (-90, 20))
        )
        np.testing.assert_allclose([got.axis, got.at], [(0, 0, 1), (0.05, 0, 0)], atol=1e-7)
        self.assertEqual((got.drawn, got.stiffness, got.damping, got.friction), (0, 0, 0, 0))
        got = self.joint(joint("Prismatic", "slide", "/wall", "/door", axis("X", 0, 0.4), on=(0.3, 0, 0)))
        self.assertEqual(got.kind, "slide")
        np.testing.assert_allclose((*got.range, got.drawn), (0, 0.4, 0.2), atol=1e-6)
        self.assertIsNone(self.joint(joint("Revolute", "hinge", "/wall", "/door", axis("Z"))).range, "it has no end")

    def test_what_it_is_on_may_be_the_world_or_what_stands_in_it(self):
        """A joint is on the bodies: what is none is the world, wherever a file has it."""
        post = prim('Xform "post"', place((0, 0, 1)), box("it", (0.1, 0.1, 2)))
        for first in ("", "/post", "/nowhere"):
            at = (0.1, 0, 1) if first != "/post" else (0.1, 0, 0)
            hinge = joint("Revolute", "hinge", first, "/door", axis("Z"), on=at, to=(-0.4, 0, 1))
            [got] = self.read(*self.TWO, post, hinge).joints
            self.assertEqual((got.parent, got.child), ("", "/door"), first)
            np.testing.assert_allclose(got.at, (0.1, 0, 1), atol=1e-6)

    def test_a_drive_is_a_spring_and_a_damper(self):
        """In the units of the file, those of a hinge by the degree."""
        about = drive("angular", stiffness=2, damping=0.5, targetPosition=30)
        hinge = joint("Revolute", "hinge", "/wall", "/door", axis("Z"), about, apis="PhysicsDriveAPI:angular")
        got = self.joint(hinge)
        np.testing.assert_allclose(
            (got.stiffness, got.damping, got.rest), (math.degrees(2), math.degrees(0.5), 30), rtol=1e-6
        )
        got = self.joint(hinge, unit=0.01, kilogramsPerUnit=0.5)
        np.testing.assert_allclose(got.stiffness, math.degrees(2) * 0.01**2 * 0.5, rtol=1e-6)
        slide = joint(
            "Prismatic",
            "s",
            "/wall",
            "/door",
            axis("X"),
            drive("linear", stiffness=2, damping=1, targetPosition=3),
            apis="PhysicsDriveAPI:linear",
        )
        got = self.joint(slide, unit=0.01, kilogramsPerUnit=0.5)
        np.testing.assert_allclose((got.stiffness, got.damping, got.rest), (1, 0.5, 3), rtol=1e-6)
        off = hinge.replace("targetPosition = 30", "targetPosition = 30\nfloat drive:angular:physics:maxForce = 0")
        self.assertEqual((self.joint(off).stiffness, self.joint(off).damping), (0, 0), "it cannot do anything")

    def test_a_drive_that_says_how_much_faster_it_makes_what_it_moves(self):
        door = body(
            "door", "float physics:mass = 6", box("hit", (1, 0.2, 2), (0.5, 0, 0), apis=HITS), apis="PhysicsMassAPI"
        )
        kind = 'uniform token drive:{0}:physics:type = "acceleration"'
        hinge = joint(
            "Revolute",
            "hinge",
            "",
            "/door",
            axis("Z"),
            kind.format("angular"),
            drive("angular", stiffness=1, damping=0),
            apis="PhysicsDriveAPI:angular",
        )
        [got] = self.read(door, hinge).joints
        about_the_edge = 6 / 12 * (1 + 0.2**2) + 6 * 0.5**2
        np.testing.assert_allclose(got.stiffness, math.degrees(about_the_edge), rtol=1e-5)
        slide = joint(
            "Prismatic",
            "s",
            "",
            "/door",
            axis("Z"),
            kind.format("linear"),
            drive("linear", stiffness=2, damping=1),
            apis="PhysicsDriveAPI:linear",
        )
        [got] = self.read(door, slide).joints
        np.testing.assert_allclose((got.stiffness, got.damping), (12, 6), rtol=1e-5)

    def test_what_is_not_kept_is_said(self):
        two = ("/wall", "/door")
        motor = drive("angular", targetVelocity=90, damping=1)
        ways = "PhysicsLimitAPI:transX PhysicsLimitAPI:transY PhysicsLimitAPI:transZ"
        locked = [f"float limit:trans{it}:physics:{end} = {v}" for it in "XYZ" for end, v in (("low", 1), ("high", -1))]
        still = "is of a kind that does not move here:"
        for text, kind, said in (
            (joint("Spherical", "ball", *two), "fixed", f"ball {still} a ball joint"),
            (joint("Distance", "rope", *two), "fixed", f"rope {still} a rope or a rod"),
            (
                joint("", "arm", *two, *locked, apis=ways),
                "fixed",
                f"arm {still} a joint that lets several things move",
            ),
            (joint("Revolute", "hinge", "", "", axis("Z")), "fixed", "hinge joins no bodies: nothing moves on it"),
            (
                joint("Revolute", "fan", *two, motor, apis="PhysicsDriveAPI:angular"),
                "hinge",
                "fan has a motor that keeps it going: here nothing drives it",
            ),
        ):
            model = self.read(*self.TWO, text)
            self.assertEqual(([it.kind for it in model.joints], model.left_out), ([kind], [said]))
        gear = prim('PhysxPhysicsGearJoint "gear"')
        self.assertEqual(
            self.read(*self.TWO, gear).left_out,
            ["gear couples joints (PhysxPhysicsGearJoint): here each moves by itself"],
        )
        many = [joint("Revolute", f"j{i}", *two, axis("Z"), apis="PhysxMimicJointAPI:rotZ") for i in range(7)]
        self.assertEqual(
            self.read(*self.TWO, *many).left_out,
            ["j0, j1, j2, j3, j4 and 2 more couple joints (PhysxMimicJointAPI): here each moves by itself"],
        )
        ground = prim('Plane "ground"', apis=HITS)
        self.assertEqual(
            self.read(*self.TWO, ground).left_out, ["ground is a ground without an end: it does not collide"]
        )

    def test_what_is_switched_off_is_not_there(self):
        hinge = joint("Revolute", "hinge", "/wall", "/door", axis("Z"), "bool physics:jointEnabled = 0")
        self.assertEqual(self.read(*self.TWO, hinge).joints, [])
        # one that says for no axis that it holds that: as a robot of Isaac's has it on its base
        for ends in (("/wall", ""), ("/wall", "/door")):
            model = self.read(*self.TWO, joint("", "root", *ends))
            self.assertEqual((model.joints, model.left_out), ([], []))
        by_springs = joint("", "root", "/wall", "/door", drive("transX", stiffness=5), apis="PhysicsDriveAPI:transX")
        self.assertEqual([it.kind for it in self.read(*self.TWO, by_springs).joints], ["fixed"])
        off = body("lamp", "bool physics:rigidBodyEnabled = 0", box("it", (1, 1, 1)))
        stands = body("post", "bool physics:kinematicEnabled = 1", box("it", (1, 1, 1)))
        model = self.read(off, stands)
        self.assertEqual({path: it.still for path, it in model.bodies.items()}, {"/post": True})
        self.assertEqual([it.body for it in model.pieces], ["", "/post"])


class Parts(FromUsd):
    """What the bodies and the joints of a file make."""

    def shape(self, part: Part) -> Any:
        """The names of the parts, each with what hangs on it."""
        return {it.name: self.shape(it) for it in part.parts}

    def cubes(self, *names: str, size: float = 0.1) -> list[str]:
        return [body(name, place((i, 0, 0)), box("it", (size, size, size))) for i, name in enumerate(names)]

    def test_two_hinges_of_a_door_are_one(self):
        """With what both let it do, and what both do to it."""
        two = [
            joint(
                "Revolute",
                f"at_{z}",
                "/a",
                "/b",
                axis("Z", *ends),
                about,
                on=(0.5, 0, z),
                to=(-0.5, 0, z),
                apis="PhysicsDriveAPI:angular",
            )
            for z, ends, about in (
                (0, (-90, 30), drive("angular", stiffness=1, damping=1, targetPosition=0)),
                (1, (-60, 60), drive("angular", stiffness=3, damping=2, targetPosition=20)),
            )
        ]
        whole, lost = self.parts(*self.cubes("a", "b"), *two)
        self.assertEqual((whole.name, self.shape(whole), lost), ("a", {"b": {}}, []))
        got = whole.parts[0].joint
        self.assertEqual(got.range, (-60, 30))
        np.testing.assert_allclose(
            (got.stiffness, got.damping, got.rest), (math.degrees(4), math.degrees(3), 15), rtol=1e-6
        )

    def test_two_joints_that_are_not_one_let_nothing_move(self):
        def twice(second: str) -> str:
            first = joint("Revolute", "first", "/a", "/b", axis("Z"), on=(0.5, 0, 0), to=(-0.5, 0, 0))
            whole, [said] = self.parts(*self.cubes("a", "b"), first, second)
            self.assertEqual(self.shape(whole), {})
            return said

        beside = joint("Revolute", "second", "/a", "/b", axis("Z"), on=(0.5, 0.1, 0), to=(-0.5, 0.1, 0))
        self.assertEqual(twice(beside), "first, second go round in a loop: what they hold does not move")
        across = joint("Revolute", "second", "/a", "/b", axis("X"), on=(0.5, 0, 0), to=(-0.5, 0, 0))
        self.assertRegex(twice(across), "^first, second go round in a loop")
        slide = joint("Prismatic", "second", "/a", "/b", axis("Z"), on=(0.5, 0, 0), to=(-0.5, 0, 0))
        self.assertRegex(twice(slide), "^first, second go round in a loop")

    def test_a_loop_is_one_part_and_what_hangs_on_it_still_moves(self):
        hinges = [joint("Revolute", f"{a}{b}", f"/{a}", f"/{b}", axis("Z")) for a, b in ("ab", "bc", "ca", "cd", "xa")]
        whole, lost = self.parts(*self.cubes(*"abcdx"), *hinges)
        self.assertEqual(self.shape(whole), {"a": {"d": {}}})
        self.assertEqual(len(whole.parts[0].pieces), 3)
        self.assertEqual(lost, ["ab, bc, ca go round in a loop: what they hold does not move"])

    def test_what_the_others_hang_on(self):
        ab = joint("Revolute", "ab", "/a", "/b", axis("Z"))
        whole, _ = self.parts(*self.cubes("a", "b"), ab)
        self.assertEqual((whole.name, self.shape(whole)), ("a", {"b": {}}), "what is on none")
        to_world = joint("Fixed", "root", "", "/b")
        whole, _ = self.parts(*self.cubes("a", "b"), ab, to_world)
        self.assertEqual((whole.name, self.shape(whole)), ("b", {"a": {}}), "what stands still")
        cb = joint("Revolute", "cb", "/c", "/b", axis("Z"))
        large = body("c", place((0, 3, 0)), box("it", (1, 1, 1)))
        whole, _ = self.parts(large, *self.cubes("a", "b"), ab, cb)
        self.assertEqual(
            (whole.name, self.shape(whole)), ("c", {"b": {"a": {}}}), "of several that are on none the largest"
        )
        held = joint("Revolute", "held", "", "/a", axis("Z"))
        whole, _ = self.parts(*self.cubes("a", "b"), ab, held)
        self.assertEqual((whole.name, whole.pieces, self.shape(whole)), ("base", [], {"a": {"b": {}}}), "the world")

    def test_what_is_loose_is_of_the_whole(self):
        ab = joint("Revolute", "ab", "/a", "/b", axis("Z"))
        nothing = body("nothing")
        whole, lost = self.parts(*self.cubes("a", "b", "cup", "spoon"), nothing, box("floor", (9, 9, 0.1)), ab)
        self.assertEqual((self.shape(whole), len(whole.pieces)), ({"b": {}}, 4))
        self.assertEqual(lost, ["cup, spoon are loose in the file, and here a part of a"])
        whole, lost = self.parts(*self.cubes("a"))
        self.assertEqual((whole.parts, lost), ([], []), "a body by itself is only a model")

    def test_what_has_no_shape_is_left_out_unless_others_hang_on_it(self):
        bare = [body(name) for name in ("frame", "tip")]
        hinges = [
            joint("Revolute", f"j{i}", *ends, axis("Z"))
            for i, ends in enumerate((("/a", "/frame"), ("/frame", "/b"), ("/b", "/tip")))
        ]
        whole, lost = self.parts(*self.cubes("a", "b"), *bare, *hinges)
        self.assertEqual(
            (self.shape(whole), lost), ({"frame": {"b": {}}}, ["tip has no shape: nothing is there to move"])
        )
        whole, lost = self.parts(
            *self.cubes("a"), *bare, hinges[0], joint("Revolute", "j1", "/frame", "/tip", axis("Z"))
        )
        self.assertEqual((self.shape(whole), lost), ({}, ["tip, frame have no shape: nothing is there to move"]))

    def test_the_names_are_those_of_the_file_as_a_world_can_have_them(self):
        ways = {"Door_Left": "door_left", "_2nd": "part_2nd", "BODY": "body_2", "door_left": "door_left_2"}
        hinges = [joint("Revolute", f"j{i}", "/base_", f"/{name}", axis("Z")) for i, name in enumerate(ways)]
        whole, _ = self.parts(*self.cubes("base_", *ways), *hinges)
        self.assertEqual((whole.name, list(self.shape(whole))), ("base", list(ways.values())))


def cabinet(apis: str = "") -> list[str]:
    """Of boards, 0.6 m wide, 0.4 deep and 0.5 high, its front to -Y: a door, hinged at its left edge, with a knob on it,
    above a drawer. All closed. `apis`: of each board."""
    t = 0.02

    def boards(*some: tuple[str, Any, Any]) -> str:
        return "".join(box(name, size, at, apis=apis) for name, size, at in some)

    frame = boards(
        ("bottom", (0.6, 0.4, t), (0, 0, t / 2)),
        ("top", (0.6, 0.4, t), (0, 0, 0.5 - t / 2)),
        ("left", (t, 0.4, 0.5), (-0.29, 0, 0.25)),
        ("right", (t, 0.4, 0.5), (0.29, 0, 0.25)),
        ("back", (0.6, t, 0.5), (0, 0.19, 0.25)),
    )
    tray = boards(
        ("under", (0.56, 0.36, t), (0, 0, t / 2)),
        ("front", (0.56, t, 0.2), (0, -0.17, 0.1)),
        ("rear", (0.56, t, 0.2), (0, 0.17, 0.1)),
        ("one_side", (t, 0.36, 0.2), (-0.27, 0, 0.1)),
        ("other_side", (t, 0.36, 0.2), (0.27, 0, 0.1)),
    )
    return [
        body("Frame", frame),
        body("Door", place((-0.28, -0.19, 0.26)), boards(("leaf", (0.56, t, 0.22), (0.28, 0, 0.11)))),
        body("Knob", place((0.2, -0.22, 0.37)), boards(("it", (0.04, 0.04, 0.04), (0, 0, 0)))),
        body("Drawer", place((0, 0, 0.04)), tray),
        joint("Revolute", "door_hinge", "/Frame", "/Door", axis("Z", -110, 0), on=(-0.28, -0.19, 0.26)),
        joint("Fixed", "knob_screw", "/Door", "/Knob", on=(0.48, -0.03, 0.11)),
        joint("Prismatic", "rails", "/Frame", "/Drawer", axis("Y", -0.3, 0), on=(0, 0, 0.04)),
    ]


class Import(FromUsd):
    def setUp(self):
        super().setUp()
        self.lib = self.tmp / "libraries" / "mine"
        for name in ("thumbnail", "side_views"):
            patch = unittest.mock.patch.object(importer.preview, name)
            patch.start()
            self.addCleanup(patch.stop)

    def add(self, *prims: str, about: dict[str, Any] | None = None, **options: Any) -> tuple[dict[str, Any], Path]:
        """Imports a file as "it"; returns what is said of that, and the folder."""
        given = importer.ImportOptions(library_dir=self.lib, asset_id="it", overwrite=True, **options)
        done = importer.import_asset(self.file(*prims, **(about or {})), given)
        return done, Path(done["dir"])

    def yaml(self, folder: Path, part: str = "") -> dict[str, Any]:
        return manifest.read_yaml(folder / (f"parts/{part}" if part else "") / "asset.yaml")

    def solids(self, folder: Path, part: str = "") -> int:
        """How many shapes a part, or all of it, collides as: as many in every simulator."""
        models = folder / (f"parts/{part}" if part else "")
        in_mjcf = (models / "mujoco" / "model.xml").read_text().count('name="collision_') - len(
            list((models / "mujoco").glob("collision_*"))
        )
        stage = Usd.Stage.Open(str(models / "model.usdc"))
        hits = [it for it in stage.Traverse() if it.HasAPI("PhysicsCollisionAPI")]
        self.assertEqual({UsdGeom.Imageable(it).ComputePurpose() for it in hits} - {"guide"}, set())
        self.assertEqual(len(hits), in_mjcf)
        self.assertEqual(len(self.yaml(folder, part).get("collision_boxes", [0] if in_mjcf else [])), in_mjcf)
        return in_mjcf

    def test_a_cabinet_is_made_of_what_moves_in_it(self):
        done, folder = self.add(*cabinet())
        self.assertEqual((done["bbox"], done["warnings"]), ([0.6, 0.44, 0.5], []))
        self.assertEqual(
            done["moves"],
            [
                {"name": "door", "type": "hinge", "range": [-110, 0]},
                {"name": "drawer", "type": "slide", "range": [-0.3, 0]},
            ],
        )
        whole = self.yaml(folder)
        # nothing slows them in the file: the door has 0.266 kg m^2 about its hinge, and the drawer weighs 11.4 kg
        hinge = {"type": "hinge", "at": [-0.28, 0.02, 0], "range": [-110, 0], "damping": 0.532}
        rails = {"type": "slide", "axis": [0, 1, 0], "range": [-0.3, 0], "damping": 22.8}
        self.assertEqual(
            whole["object"],
            {
                "group": {
                    "frame": {"asset": "./parts/frame", "position": [0, 0.02, 0]},
                    "door": {"asset": "./parts/door", "position": [0, -0.19, 0.26], "joint": hinge},
                    "drawer": {"asset": "./parts/drawer", "position": [0, 0.02, 0.04], "joint": rails},
                }
            },
        )
        self.assertEqual([key for key in ("model", "collision", "static", "mass") if key in whole], [])
        self.assertEqual((whole["bbox"], whole["import"]["collision"]), ([0.6, 0.44, 0.5], "pieces"))
        door = self.yaml(folder, "door")
        self.assertEqual((door["name"], door["bbox"], door["collision"]), ("Door", [0.56, 0.06, 0.22], "pieces"))
        self.assertEqual(
            sorted(door["collision_boxes"]), [[-0.28, 0.01, 0, 0.28, 0.03, 0.22], [0.18, -0.03, 0.09, 0.22, 0.01, 0.13]]
        )
        self.assertEqual([self.solids(folder, part) for part in ("frame", "door", "drawer")], [5, 2, 5])
        for part in ("", "frame", "door", "drawer"):
            self.assertEqual(manifest.check_asset(self.yaml(folder, part), part), [])

    def test_the_schema_takes_what_is_written(self):
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema comes with mcp")
        check = jsonschema.Draft202012Validator(json.loads((ROOT / "spec" / "asset.schema.json").read_text()))
        _, folder = self.add(
            *cabinet(HITS), mass=20, static=False, surface_height="auto", layer=2, scale=1.5, license="CC0"
        )
        for file in sorted(folder.rglob("asset.yaml")):
            self.assertEqual([it.message for it in check.iter_errors(manifest.read_yaml(file))], [], file)

    @unittest.skipUnless(HAS_WORLDC, "needs node and worldc.cjs (npm run build)")
    def test_in_a_world_it_opens_and_holds_things(self):
        """As the extension reads it: with a joint for each, nothing to warn about, and in a simulator."""
        self.add(*cabinet())
        ball = "{ sphere: { radius: 0.03 }, position: [1, -0.25, 0.09], static: false, mass: 0.1 }"
        cup = "{ box: [0.1, 0.1, 0.1], position: [0, 0, 0.4], static: false, mass: 0.1 }"
        world = self.tmp / "world.yaml"
        world.write_text(
            "fw_world: 1\nobjects:\n"
            "  it: { asset: mine/it, position: [1, 0], parts: { drawer: { joint: { start: -0.3 } } } }\n"
            f"  ball: {ball}\n  shelf: {{ box: [2, 1, 0.35], position: [0, 3, 0.175] }}\n"
            f"  cup: {cup.replace('[0, 0, 0.4]', '[0, 3, 0.4]')}\n"
        )
        found = worldc.run("check", str(world))
        self.assertEqual((found["errors"], found["warnings"]), ([], []))
        ir = worldc.run("wire", str(world), backend="mujoco")
        self.assertEqual(sorted(ir["objects"]["it"]["group"]), ["door", "drawer", "frame"])
        self.assertEqual(ir["objects"]["it"]["group"]["drawer"]["joint"]["start"], -0.3)
        if mujoco is None:
            self.skipTest("mujoco is not installed")
        from fw_world.authoring import loadtest

        done = loadtest.run_ir(ir, backend="mujoco", steps=500, render=None)
        self.assertEqual((done["ok"], done["moved"]), (True, []), "the ball lies in the drawer")

    def test_a_file_that_says_what_collides_is_believed(self):
        hit = 'uniform token purpose = "guide"'
        frame, door, knob, drawer, *joints = cabinet()
        frame = (
            frame[: frame.rindex("}")]
            + textwrap.indent(box("hit", (0.6, 0.4, 0.5), (0, 0, 0.25), hit, apis=HITS), "    ")
            + "}\n"
        )
        self.assertEqual(importer.inspect(self.file(frame, door, knob, drawer, *joints))["colliders"], 1)
        _, folder = self.add(frame, door, knob, drawer, *joints)
        self.assertEqual([self.solids(folder, part) for part in ("frame", "door", "drawer")], [1, 0, 0])
        self.assertEqual([self.yaml(folder, part)["collision"] for part in ("frame", "door")], ["pieces", "none"])
        _, folder = self.add(frame, door, knob, drawer, *joints, collision="convex_hull")
        self.assertEqual(
            [self.solids(folder, part) for part in ("frame", "door", "drawer")], [1, 1, 1], "or what is asked for"
        )
        _, folder = self.add(*cabinet(), collision="none")
        self.assertEqual([self.solids(folder, part) for part in ("frame", "door", "drawer")], [0, 0, 0])

    def test_what_does_not_move_may_say_it_too(self):
        """A bin is hollow if its file says so, and else a box."""
        _, folder = self.add(cabinet()[0])
        self.assertEqual((self.yaml(folder)["collision"], self.solids(folder)), ("box", 1))
        hollow = cabinet(HITS)[0]
        said = importer.inspect(self.file(hollow))
        done, folder = self.add(hollow)
        self.assertEqual((said["colliders"], done["collision"], self.solids(folder)), (5, "pieces", 5))
        before = self.yaml(folder)
        importer.reimport(folder)
        self.assertEqual(self.yaml(folder), before, "nobody has asked for that")
        self.assertEqual(self.solids(self.add(hollow, placement="ground")[1]), 0)
        _, folder = self.add(hollow, collision="box")
        self.assertEqual((importer.reimport(folder)["collision"], self.solids(folder)), ("box", 1), "as asked for")

    def test_it_may_be_one_thing_that_does_not_move(self):
        done, folder = self.add(*cabinet(), joints=False)
        whole = self.yaml(folder)
        self.assertEqual((done["moves"], "object" in whole, (folder / "parts").exists()), ([], False, False))
        self.assertEqual((whole["collision"], whole["import"]["joints"], self.solids(folder)), ("box", False, 1))
        self.assertEqual(importer.reimport(folder)["moves"], [], "as it was said")
        self.assertEqual(len(importer.reimport(folder, joints=True)["moves"]), 2)
        self.assertTrue((folder / "parts" / "door").is_dir() and not (folder / "model.usdc").exists())
        again = importer.reimport(folder, joints=False)
        self.assertEqual((again["models"]["isaac"], (folder / "parts").exists()), ("model.usdc", False))

    def test_what_all_of_it_weighs_is_shared_out(self):
        self.assertEqual(
            [it.get("mass") for it in map(self.yaml, [self.add(*cabinet())[1]] * 3, ("frame", "door", "drawer"))],
            [None] * 3,
        )
        _, folder = self.add(*cabinet(), mass=10)
        holds = {
            "frame": 0.02 * (2 * 0.6 * 0.4 + 2 * 0.4 * 0.5 + 0.6 * 0.5),
            "door": 0.56 * 0.02 * 0.22 + 0.04**3,
            "drawer": 0.02 * (0.56 * 0.36 + 2 * 0.56 * 0.2 + 2 * 0.36 * 0.2),
        }
        for part, much in holds.items():
            self.assertAlmostEqual(self.yaml(folder, part)["mass"], 10 * much / sum(holds.values()), places=3)
        says = [
            it.replace(BODY, f'{BODY}", "PhysicsMassAPI').replace("{\n", "{\n    float physics:mass = 3\n", 1)
            for it in cabinet()[:3]
        ]
        done, folder = self.add(*says, *cabinet()[3:])
        said = {part: self.yaml(folder, part).get("mass") for part in holds}
        self.assertEqual(
            {k: said[k] for k in ("frame", "door")}, {"frame": 3, "door": 6}, "what is fixed together together"
        )
        self.assertEqual(
            importer.inspect(folder / "src" / self.yaml(folder)["import"]["file"][4:])["mass"],
            round(sum(filter(None, said.values())), 4),
        )
        _, folder = self.add(*says, *cabinet()[3:], mass=1)
        self.assertAlmostEqual(self.yaml(folder, "door")["mass"], 6 / sum(filter(None, said.values())), places=3)
        self.assertEqual(done["warnings"], [])

    def test_its_size_and_what_stands_on_it(self):
        _, folder = self.add(*cabinet(), scale=2, surface_height=1.0, layer=3, static=False)
        whole, frame = self.yaml(folder), self.yaml(folder, "frame")
        self.assertEqual((whole["bbox"], whole["object"]["static"]), ([1.2, 0.88, 1.0], False))
        door, drawer = (whole["object"]["group"][it]["joint"] for it in ("door", "drawer"))
        self.assertEqual((door["at"], door["range"], drawer["range"]), ([-0.56, 0.04, 0], [-110, 0], [-0.6, 0]))
        self.assertEqual(
            (frame["surface_height"], frame["layer"], "layer" in self.yaml(folder, "door")), (1.0, 3, False)
        )
        front_to_x = importer.reimport(folder, front="+X")
        self.assertEqual(front_to_x["bbox"], [0.88, 1.2, 1.0])
        self.assertEqual(self.yaml(folder)["object"]["group"]["drawer"]["joint"]["axis"], [1, 0, 0])
        self.assertEqual(self.yaml(folder, "frame")["layer"], 3, "what was asked for is kept")

    def test_again_it_is_the_same_unless_a_hand_has_changed_it(self):
        _, folder = self.add(*cabinet(), collision="convex_hull", mass=12)

        def files() -> dict[str, bytes]:
            return {str(it.relative_to(folder)): it.read_bytes() for it in sorted(folder.rglob("*")) if it.is_file()}

        before = files()
        importer.reimport(folder)
        self.assertEqual(files(), before)
        for part, old, new in (("", "- -110", "- -90"), ("", "-110", "-90"), ("parts/door", "mass: ", "mass: 1")):
            text = (folder / part / "asset.yaml").read_text()
            if old not in text:
                continue
            (folder / part / "asset.yaml").write_text(text.replace(old, new))
            with self.assertRaisesRegex(ValueError, "was changed since it was imported: import .* --overwrite"):
                importer.reimport(folder)
            done = importer.upgrade(self.lib, overwrite=True)
            self.assertEqual((done["upgraded"], [it["asset"] for it in done["skipped"]]), ([], ["it"]))
            self.assertIn("was changed since it was imported", done["skipped"][0]["why"])
            (folder / part / "asset.yaml").write_text(text)
        (folder / "asset.yaml").write_text(
            (folder / "asset.yaml").read_text().replace("category: general", "category: kitchen")
        )
        self.assertEqual([it["ref"] for it in importer.upgrade(self.lib, overwrite=True)["upgraded"]], ["mine/it"])
        self.assertEqual(self.yaml(folder)["category"], "kitchen", "what it is said to be is no part of it")

    def test_one_from_before_there_were_parts_gets_them_with_an_upgrade(self):
        for collision, after, many in (("box", "pieces", 5), ("convex_hull", "convex_hull", 1)):
            _, folder = self.add(*cabinet(), joints=False, collision=collision)
            file = folder / "asset.yaml"
            file.write_text(re.sub(r"  (joints|collision): \w+\n", "", file.read_text()))
            [done] = importer.upgrade(self.lib, overwrite=True)["upgraded"]
            self.assertEqual([it["name"] for it in done["moves"]], ["door", "drawer"])
            self.assertEqual((self.yaml(folder, "frame")["collision"], self.solids(folder, "frame")), (after, many))

    def test_what_is_hollow_and_cannot_be_cut_is_said(self):
        """A file may leave its colliders to be cut into convex ones, for which CoACD has to be there."""
        points = [(x, y, z) for x, y, z in ((0, 0, 0), (3, 0, 0), (3, 1, 0), (1, 1, 0), (1, 3, 0), (0, 3, 0))]
        points += [(x, y, 1) for x, y, _ in points]
        faces = [[0, 3, 2, 1], [0, 5, 4, 3], [6, 7, 8, 9], [6, 9, 10, 11]] + [
            [i, (i + 1) % 6, 6 + (i + 1) % 6, 6 + i] for i in range(6)
        ]
        corner = prim(
            'Mesh "corner"',
            f"point3f[] points = {points}",
            f"int[] faceVertexCounts = {[len(it) for it in faces]}",
            f"int[] faceVertexIndices = {[i for it in faces for i in it]}",
            apis=HITS,
        )
        with unittest.mock.patch.dict(sys.modules, coacd=None):
            done, folder = self.add(corner, collision="pieces")
        self.assertEqual(
            done["warnings"],
            ["what is hollow collides as if it were filled: CoACD is not installed (pip install coacd)"],
        )
        self.assertEqual(self.solids(folder), 1)


if __name__ == "__main__":
    unittest.main()
