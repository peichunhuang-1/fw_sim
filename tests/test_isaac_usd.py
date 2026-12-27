"""The USD stage of the Isaac backend (backends/isaac/usd.py), on the real USD library and without Isaac Sim."""

import math
import os
import random
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "world")]
from backend_contract import FLAP_USD, write_cube
from fw_world import kinematics as km
from fw_world import rayscene as rs
from fw_world.core.bodies import HERE, assemble, flatten_objects, joints, placed_parts, poses
from fw_world.world_schema import object_spec

try:
    from pxr import Sdf, Usd, UsdGeom, UsdPhysics

    from fw_world.backends.isaac import usd as stage_of
    from fw_world.core.usd_shapes import triangles
except ImportError:
    Usd = None

RATE = "physxScene:timeStepsPerSecond"

# A lamp as an exporter that thinks in centimetres and Y up writes it: 20 x 100 x 40 cm, the shade in its own colour
LAMP = """#usda 1.0
(
    defaultPrim = "lamp"
    metersPerUnit = 0.01
    upAxis = "Y"
)
def Xform "lamp"
{
    def Mesh "foot"
    {
        point3f[] points = [(-10, 0, -20), (10, 0, -20), (10, 0, 20), (-10, 0, 20), (0, 90, 0)]
        int[] faceVertexCounts = [4, 3, 3, 3, 3]
        int[] faceVertexIndices = [0, 1, 2, 3, 0, 4, 1, 1, 4, 2, 2, 4, 3, 3, 4, 0]
    }
    def Mesh "shade"
    {
        color3f[] primvars:displayColor = [(1, 1, 0)]
        point3f[] points = [(-5, 90, 0), (5, 90, 0), (0, 100, 0)]
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
    }
}
"""

TWO_LAMPS = """#usda 1.0
(
    defaultPrim = "lamps"
    metersPerUnit = 0.01
    upAxis = "Y"
)
def Xform "lamps"
{
    def Xform "a" (
        instanceable = true
        prepend references = @./lamp.usda@
    )
    {
    }
    def Xform "b" (
        instanceable = true
        prepend references = @./lamp.usda@
    )
    {
    }
}
"""
# With a box to collide as, and a hull in an instance, which is only there for that
BENCH = """#usda 1.0
(
    defaultPrim = "bench"
    metersPerUnit = 1
    upAxis = "Z"
)
def Xform "bench"
{
    def Mesh "look"
    {
        point3f[] points = [(-1, -1, 1), (1, -1, 1), (1, 1, 1), (-1, 1, 1)]
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
    }
    def Cube "seat" (
        prepend apiSchemas = ["PhysicsCollisionAPI"]
    )
    {
        uniform token purpose = "guide"
    }
    def Xform "legs" (
        instanceable = true
        prepend references = </bench/parts>
    )
    {
    }
    over "parts"
    {
        def Mesh "leg" (
            prepend apiSchemas = ["PhysicsCollisionAPI", "PhysicsMeshCollisionAPI"]
        )
        {
            uniform token physics:approximation = "convexHull"
            uniform token purpose = "guide"
            point3f[] points = [(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0), (0, 0, 1)]
            int[] faceVertexCounts = [3, 3, 3, 3]
            int[] faceVertexIndices = [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]
        }
    }
}
"""


@unittest.skipUnless(Usd, "usd-core is not installed (pip install -e '.[authoring]')")
class Stage(unittest.TestCase):
    def setUp(self):
        self.stage = Usd.Stage.CreateInMemory()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def build(self, name="o", **spec):
        return stage_of.build_object(self.stage, f"/{name}", object_spec(name, spec))

    def bounds(self, prim):
        """(middle, size) of the box along the world's axes that holds `prim`."""
        box = UsdGeom.BBoxCache(Usd.TimeCode.Default(), ["default"]).ComputeWorldBound(prim).ComputeAlignedRange()
        return np.array(box.GetMidpoint()), np.array(box.GetSize())

    def lamp(self):
        file = self.folder / "lamp.usda"
        file.write_text(LAMP)
        return str(file)


class Objects(Stage):
    def test_a_shape_has_its_size_and_stands_where_it_was_put(self):
        for shape, size in (
            ({"box": [1, 2, 3]}, (1, 2, 3)),
            ({"cylinder": [0.25, 2]}, (0.5, 0.5, 2)),
            ({"sphere": 0.5}, (1, 1, 1)),
            ({"plane": [2, 3]}, (2, 3, stage_of.PLANE_THICKNESS)),
            ({"box": [1, 1, 1], "scale": [1, 2, 0.5]}, (1, 2, 0.5)),
            ({"box": [1, 2, 3], "yaw": 90}, (2, 1, 3)),
            ({"box": [1, 2, 3], "rotation": [90, 0, 0]}, (1, 3, 2)),
        ):
            with self.subTest(shape):
                middle, got = self.bounds(self.build(position=[1, -2, 0.5], **shape))
                np.testing.assert_allclose(got, size, atol=1e-6)
                np.testing.assert_allclose(middle, (1, -2, 0.5), atol=1e-6)

    def test_every_part_is_where_the_other_engines_have_it(self):
        """They flatten the groups (flatten_objects); USD nests them."""
        rng = random.Random(7)
        numbers = lambda low, high: [rng.uniform(low, high) for _ in range(3)]  # noqa: E731

        def anything(depth):
            turned = {"rotation": numbers(-180, 180)} if rng.random() < 0.5 else {"yaw": rng.uniform(-180, 180)}
            o = {"position": numbers(-2, 2), "scale": [rng.uniform(0.5, 2)] * 3, **turned}
            if depth and rng.random() < 0.7:
                return {**o, "group": {name: anything(depth - 1) for name in "ab"}}
            return {**o, "box": numbers(0.1, 1), "scale": numbers(0.5, 2)}

        objects = {f"o{i}": object_spec("o", anything(3)) for i in range(30)}
        for name, spec in objects.items():
            stage_of.build_object(self.stage, f"/{name}", spec)
        cache = UsdGeom.XformCache()
        leaves = flatten_objects(objects)
        self.assertGreater(len(leaves), 60)
        for name, leaf in leaves:
            p, q = stage_of.world_pose(cache, self.stage.GetPrimAtPath(f"/{name}"))
            np.testing.assert_allclose(p, leaf["position"], atol=1e-6, err_msg=name)
            self.assertAlmostEqual(abs(float(np.dot(q, leaf["quat"]))), 1.0, places=6, msg=name)

    def test_a_mechanism_is_where_the_other_engines_have_it_wherever_its_joints_are(self):
        """The frames of its joints, read back from the stage, say the same as bodies.poses."""
        leaf = {"box": [1, 0.1, 2], "position": [0.5, 0, 1], "yaw": 20}
        handle = {
            "sphere": 0.05,
            "position": [0.4, -0.1, 0],
            "joint": {"type": "hinge", "axis": [1, 2, 0], "start": 30},
        }
        door = {
            "position": [1, 2, 0],
            "rotation": [10, 20, 30],
            "group": {
                "frame": {"box": [0.1, 0.1, 2]},
                "leaf": {
                    "position": [0.1, 0, 0],
                    "joint": {"type": "hinge", "at": [0, 0.2, 0], "range": [-90, 100], "start": 10},
                    "group": {"panel": leaf, "handle": handle},
                },
                "bolt": {"box": [0.1, 0.1, 0.1], "joint": {"type": "slide", "axis": [0, -1, 1], "range": [0, 0.3]}},
            },
        }
        roots = assemble({"door": object_spec("door", door)})
        moving = stage_of.build_bodies(self.stage, "/door", roots)
        cache = UsdGeom.XformCache()

        def on_stage(path):
            return stage_of.world_pose(cache, self.stage.GetPrimAtPath(path)) if path else HERE

        for name, (p, q) in placed_parts(roots).items():
            path, on_body = moving.parts[name]
            got = km.compose(*on_stage(path), *on_body)
            np.testing.assert_allclose(got[0], p, atol=1e-6, err_msg=name)
            self.assertAlmostEqual(abs(float(np.dot(got[1], q))), 1.0, places=6, msg=name)
        for name, joint in joints(roots).items():
            frames = moving.joints[name]
            parent = on_stage(frames.parent)
            self.assertAlmostEqual(frames.position(parent, on_stage(frames.child)), joint.start, places=5, msg=name)
            self.assertEqual(frames.range is None, joint.range is None)
            for value in (0.2, 0.05):
                body = next(b for b in roots[0].tree() if b.name == name)
                others = {n: j.start for n, j in joints(roots).items()}
                p, q = frames.child_at(parent, value)
                np.testing.assert_allclose(p, poses(roots, {**others, name: value})[body.name][0], atol=1e-5)
                self.assertAlmostEqual(frames.position(parent, (p, q)), value, places=5, msg=name)

    def test_what_is_fixed_on_a_body_is_a_part_of_it_and_weighs_what_it_does(self):
        box = {"box": [1, 1, 1]}
        cart = {"static": False, "mass": 12, "position": [0, 0, 1], "group": {"bed": box, "rail": {"box": [1, 1, 2]}}}
        arm = {"box": [0.1, 0.1, 1], "position": [0, 0, 1], "joint": {"type": "hinge", "axis": [1, 0, 0], "start": 30}}
        lamp = {"parent": "cart", "position": [1, 0, 0], "yaw": 90, "mass": 2, "group": {"foot": box, "arm": arm}}
        bell = {"parent": "lamp/arm", "sphere": 0.1, "position": [0, 0, 0.5], "mass": 0.25}
        objects = {"cart": cart, "lamp": lamp, "bell": bell}
        roots = assemble({name: object_spec(name, spec) for name, spec in objects.items()})
        moving = stage_of.build_bodies(self.stage, "/cart", roots)
        stage_of.adopt_models(self.stage, moving)
        cache = UsdGeom.XformCache()
        bodies = stage_of.with_api(self.stage.GetPrimAtPath("/cart"), UsdPhysics.RigidBodyAPI)
        self.assertEqual(
            [path.rsplit("/", 1)[-1] for path in bodies], ["cart_0", "arm_2"], "the lamp is part of the cart"
        )
        for name, (p, q) in placed_parts(roots).items():
            path, on_body = moving.parts[name]
            got = km.compose(*stage_of.world_pose(cache, self.stage.GetPrimAtPath(path)), *on_body)
            np.testing.assert_allclose(got[0], p, atol=1e-6, err_msg=name)
            self.assertAlmostEqual(abs(float(np.dot(got[1], q))), 1.0, places=6, msg=name)
        weigh = {
            str(prim.GetPath()).rsplit("/", 1)[-1]: round(UsdPhysics.MassAPI(prim).GetMassAttr().Get(), 6)
            for prim in Usd.PrimRange(self.stage.GetPrimAtPath("/cart"))
            if prim.HasAPI(UsdPhysics.MassAPI)
        }
        self.assertEqual(
            weigh, {"bed_0": 4, "rail_1": 8, "foot_0": 2, "bell_0": 0.25}, "a group by what its parts hold"
        )
        self.assertEqual((moving.joints["lamp/arm"].parent, moving.joints["lamp/arm"].child), tuple(bodies))

    def test_a_prim_is_moved_in_the_world_whatever_it_is_under(self):
        self.build("shelf", position=[1, 0, 0], yaw=90, scale=[2, 2, 2], group={"box": {"box": [1, 2, 3], "yaw": 30}})
        prim = self.stage.GetPrimAtPath("/shelf/box")
        there = np.array([3.0, 4.0, 5.0]), np.array([0.5, 0.5, 0.5, 0.5])
        stage_of.move_prim(prim, there)
        p, q = stage_of.world_pose(UsdGeom.XformCache(), prim)
        np.testing.assert_allclose(p, there[0], atol=1e-6)
        self.assertAlmostEqual(abs(float(np.dot(q, there[1]))), 1.0, places=6)
        np.testing.assert_allclose(self.bounds(prim)[1], (6, 2, 4), atol=1e-5)  # x, y, z are now along y, z, x

    def test_a_moved_object_keeps_its_turn_and_its_size(self):
        prim = self.build(box=[1, 2, 3], position=[0, 0, 0], yaw=90)
        stage_of.place(prim, [5, 0, 1])
        middle, size = self.bounds(prim)
        np.testing.assert_allclose((middle, size), ((5, 0, 1), (2, 1, 3)), atol=1e-6)

    def test_a_model_in_centimetres_and_y_up_is_turned_and_scaled(self):
        middle, size = self.bounds(self.build(file=self.lamp(), position=[1, 0, 0], scale=[1, 1, 2]))
        np.testing.assert_allclose(size, (0.2, 0.4, 2.0), atol=1e-6)
        np.testing.assert_allclose(middle, (1, 0, 1), atol=1e-6)

    def test_a_model_file_that_is_not_there_is_refused(self):
        with self.assertRaisesRegex(ValueError, "no model file .*gone.usd"):
            self.build(file=str(self.folder / "gone.usd"))

    def test_a_colour_is_what_a_model_has_none_of_its_own(self):
        self.build("crate", box=[1, 1, 1], color=[1, 0, 0])
        self.build("lamp", file=self.lamp(), color=[0, 1, 0, 0.5])

        def colour(path):
            primvars = UsdGeom.PrimvarsAPI(self.stage.GetPrimAtPath(path))
            return tuple(primvars.FindPrimvarWithInheritance("displayColor").Get()[0])

        self.assertEqual(colour("/crate"), (1, 0, 0))
        self.assertEqual(colour("/lamp/model/foot"), (0, 1, 0))
        self.assertEqual(colour("/lamp/model/shade"), (1, 1, 0))


class Physics(Stage):
    def apis(self, prim):
        there = {"moves": UsdPhysics.RigidBodyAPI, "mass": UsdPhysics.MassAPI}
        said = {name for name, api in there.items() if prim.HasAPI(api)}
        return said | ({"collides"} if stage_of.collides(prim) else set())

    def test_what_collides_moves_and_weighs(self):
        box = {"box": [1, 1, 1]}
        self.assertEqual(self.apis(self.build("wall", **box)), {"collides"})
        self.assertEqual(self.apis(self.build("ghost", collision="none", **box)), set())
        self.assertEqual(self.apis(self.build("sign", collision=False, **box)), set())
        self.assertEqual(self.apis(self.build("ball", sphere=0.1, static=False)), {"collides", "moves"})
        crate = self.build("crate", static=False, mass=2.5, **box)
        self.assertEqual(self.apis(crate), {"collides", "moves", "mass"})
        self.assertEqual(UsdPhysics.MassAPI(crate).GetMassAttr().Get(), 2.5)
        self.assertEqual(self.apis(self.build("rock", mass=9, **box)), {"collides"}, "what stands still has no mass")

    def test_the_meshes_of_a_model_collide_as_its_collision_says(self):
        for i, (said, physx) in enumerate(
            ((None, "convexDecomposition"), ("trimesh", "none"), ("convex_hull", "convexHull"), ("box", "boundingCube"))
        ):
            prim = self.build(f"o{i}", file=self.lamp(), static=False, **({"collision": said} if said else {}))
            self.assertEqual(self.apis(prim), {"moves"}, "its meshes collide, not it")
            foot = self.stage.GetPrimAtPath(f"/o{i}/model/foot")
            self.assertEqual(self.apis(foot), {"collides"})
            self.assertEqual(UsdPhysics.MeshCollisionAPI(foot).GetApproximationAttr().Get(), physx)
        self.build("ghost", file=self.lamp(), collision="none")
        self.assertEqual(self.apis(self.stage.GetPrimAtPath("/ghost/model/foot")), set())

    def test_a_model_with_colliders_of_its_own_keeps_them(self):
        """Those that an import wrote, of whatever kind, beside the meshes that are only to be seen."""
        file = self.folder / "bench.usda"
        file.write_text(BENCH)
        for name, collision, there in (("bench", "box", {"seat", "leg"}), ("ghost", "none", set())):
            self.build(name, file=str(file), collision=collision, static=False)
            got = {str(prim.GetPath()).rsplit("/", 1)[-1] for prim, _ in stage_of.colliders(self.stage)}
            self.assertEqual(got, there)
            leg = self.stage.GetPrimAtPath(f"/{name}/model/legs/leg")
            self.assertEqual(UsdPhysics.MeshCollisionAPI(leg).GetApproximationAttr().Get(), "convexHull", "as it was")
            self.stage.RemovePrim(f"/{name}")

    def test_the_meshes_in_an_instance_collide_too(self):
        lamp = self.lamp()
        file = self.folder / "lamps.usda"
        file.write_text(TWO_LAMPS)
        self.build("lamps", file=str(file))
        got = sorted(str(prim.GetPath()) for prim, _ in stage_of.colliders(self.stage))
        self.assertEqual(got, [f"/lamps/model/{name}/{part}" for name in "ab" for part in ("foot", "shade")], lamp)

    def test_what_moves_and_collides_as_nothing_has_a_mass(self):
        """PhysX takes that of a body from its colliders. In MuJoCo it is the same (tests/test_mjcf.py)."""
        hinge = {"type": "hinge", "at": [-0.5, 0, 0]}
        panel = {"box": [1, 0.1, 1], "position": [0, 0, 1], "yaw": 30, "collision": "none"}
        door = {"joint": hinge, "position": [1, 2, 0], "yaw": 50, "group": {"panel": {**panel, "yaw": 0}}}
        for spec, mass, inertia, middle in (
            ({**panel, "joint": hinge}, 100, (8.416667, 16.666667, 8.416667), (0, 0, 0)),
            ({**panel, "joint": hinge, "mass": 3}, 3, (0.2525, 0.5, 0.2525), (0, 0, 0)),
            ({**door, "mass": 6}, 6, (0.505, 1.0, 0.505), (0, 0, 1)),
            ({"joint": hinge, "group": {"sign": {**panel, "joint": hinge}}}, 1, (1 / 600,) * 3, (0, 0, 0)),
        ):
            with self.subTest(spec):
                moving = stage_of.build_bodies(self.stage, "/o", assemble({"o": object_spec("o", spec)}))
                stage_of.adopt_models(self.stage, moving)
                body = UsdPhysics.MassAPI(self.stage.GetPrimAtPath(moving.bodies["o"]))
                self.assertAlmostEqual(body.GetMassAttr().Get(), mass, places=4)
                np.testing.assert_allclose(body.GetDiagonalInertiaAttr().Get(), inertia, rtol=1e-5)
                np.testing.assert_allclose(body.GetCenterOfMassAttr().Get(), middle, atol=1e-6)
                self.stage.RemovePrim("/o")

    def test_what_is_on_a_joint_of_what_stands_still_has_play(self):
        """PhysX is told how deep all else may be in it. In MuJoCo it is smaller by that (tests/test_mjcf.py)."""

        def play(spec):
            """Of the colliders that have some, by their object or link."""
            moving = stage_of.build_bodies(self.stage, "/o", assemble({"o": object_spec("o", spec)}))
            stage_of.adopt_models(self.stage, moving)
            told = {}
            for prim in Usd.PrimRange(self.stage.GetPrimAtPath("/o")):
                if rest := prim.GetAttribute("physxCollision:restOffset"):
                    self.assertTrue(stage_of.collides(prim), prim)
                    self.assertIn("PhysxCollisionAPI", prim.GetPrimTypeInfo().GetAppliedAPISchemas())
                    self.assertGreater(
                        prim.GetAttribute("physxCollision:contactOffset").Get(), 0, "else it is not heeded"
                    )
                    path = [part for part in str(prim.GetPath()).split("/") if part not in ("shape", "drawn")]
                    told[path[-1].rstrip("_0123456789")] = round(rest.Get(), 6)
            self.stage.RemovePrim("/o")
            return told

        def file(name, *changes):
            text = FLAP_USD
            for old, new in changes:
                self.assertEqual(text.count(old), 1, old)
                text = text.replace(old, new)
            (self.folder / f"{name}.usda").write_text(text)
            return str(self.folder / f"{name}.usda")

        shape = FLAP_USD[
            FLAP_USD.rindex('        def Cube "shape"') : FLAP_USD.index('    def PhysicsFixedJoint "to_world"')
        ]
        shape = shape[: shape.rindex("    }")]
        drawn = '        def Xform "drawn" (\n instanceable = true\n prepend references = </flap/parts>\n)\n{\n}\n'
        anchor = '    def PhysicsFixedJoint "to_world"\n    {\n        rel physics:body1 = </flap/post>\n    }\n'
        cap = 'def Xform "cap" (prepend apiSchemas = ["PhysicsRigidBodyAPI"]) {}\ndef PhysicsFixedJoint "on_post"\n{\n'
        cap += "rel physics:body0 = </flap/post>\nrel physics:body1 = </flap/cap>\n}\n"
        flap = file("flap")
        for name, path in {
            "fixed to the world by its file": flap,
            "by us": file("loose", (anchor, "")),
            "on what is fixed to that": file(
                "cap", ("body0 = </flap/post>", "body0 = </flap/cap>"), (anchor, anchor + cap)
            ),
            "in an instance": file("instance", (shape, drawn), (anchor, anchor + f'over "parts"\n{{\n{shape}}}\n')),
        }.items():
            with self.subTest(name):
                self.assertEqual(play({"file": path}), {"lid": -0.001})
                self.assertEqual(play({"file": path, "static": False}), {})

        sheet = {"box": [1, 0.002, 1], "yaw": 30}  # 2 mm thin
        leaf = {"joint": {"type": "hinge"}, "group": {"panel": {"box": [1, 0.1, 1]}, "sheet": sheet}}
        parts = {"frame": {"box": [1, 1, 1]}, "leaf": leaf, "flap": {"file": flap}}
        on_joints = {"panel": -0.001, "sheet": -0.0001, "lid": -0.001}
        self.assertEqual(play({"group": parts}), on_joints)
        whole = {**on_joints, "frame": -0.001, "post": -0.001}
        self.assertEqual(play({"group": parts, "joint": {"type": "slide"}}), whole)
        self.assertEqual(play({"group": parts, "static": False}), {}, "it gives way as a whole")

    def test_colliders_come_with_the_body_they_are_part_of(self):
        self.build("crate", box=[1, 1, 1], static=False)
        self.build("wall", box=[1, 1, 1])
        self.build("ghost", box=[1, 1, 1], collision="none")
        self.build("lamp", file=self.lamp(), static=False)
        off = self.build("off", box=[1, 1, 1])
        UsdPhysics.CollisionAPI(off).CreateCollisionEnabledAttr(False)
        got = {str(c.GetPath()): b and str(b.GetPath()) for c, b in stage_of.colliders(self.stage)}
        want = {"/crate": "/crate", "/wall": None, "/lamp/model/foot": "/lamp", "/lamp/model/shade": "/lamp"}
        self.assertEqual(got, want)

    def test_colliders_inside_an_instanced_model_are_found(self):
        cube = write_cube(str(self.folder))["isaac"]
        self.build("a", file=cube)
        before = len(stage_of.colliders(self.stage))
        robot = self.stage.DefinePrim("/robot", "Xform")
        robot.GetReferences().AddInternalReference("/a")
        robot.SetInstanceable(True)
        self.assertGreater(before, 0)
        self.assertEqual(len(stage_of.colliders(self.stage)), 2 * before)

    def test_a_body_has_its_colliders_in_their_size(self):
        """Its pose, which is all PhysX tells of it later, puts them where the stage has them."""
        crate = self.build(box=[0.4, 0.6, 0.8], position=[1, 2, 3], yaw=30, static=False)
        cache = UsdGeom.XformCache()
        in_world = rs.transform(triangles(crate)[0], stage_of.world_matrix(cache, crate))
        on_body = rs.transform(in_world, np.linalg.inv(stage_of.body_matrix(cache, crate)))
        np.testing.assert_allclose(np.abs(on_body).max(0), (0.2, 0.3, 0.4), atol=1e-6)
        p, q = stage_of.world_pose(cache, crate)
        np.testing.assert_allclose(p + [km.rotate(q, v) for v in on_body], in_world, atol=1e-6)

    def test_a_step_is_left_to_the_scene_only_if_it_takes_just_that(self):
        f = np.float32
        self.assertFalse(stage_of.scene_steps(self.stage, 0.002), "there is none")
        rate = self.stage.DefinePrim("/scene", "PhysicsScene").CreateAttribute(RATE, Sdf.ValueTypeNames.UInt)
        self.assertFalse(stage_of.scene_steps(self.stage, 0.002), "it does not say")
        for dt in [1 / hz for hz in range(1, 2001)] + [0.003, 0.007, 0.0015, 0.016667]:
            rate.Set(int(1 / dt))  # as Isaac's set_physics_dt does
            step, left, took = f(1) / f(int(1 / dt)), f(0), []
            for _ in range(3):  # as PhysXScene::computeSubstepping of omni.physx counts them
                steps = int((f(dt) + left) * (f(1) / step))
                left = (f(dt) + left) - step * f(steps)
                took.append(steps * step)
            self.assertEqual(stage_of.scene_steps(self.stage, dt), took == [f(dt)] * 3, dt)
        rate.Set(500)
        self.assertTrue(stage_of.scene_steps(self.stage, 0.002))
        self.assertFalse(stage_of.scene_steps(self.stage, 0.001))
        self.stage.DefinePrim("/robot/scene", "PhysicsScene").CreateAttribute(RATE, Sdf.ValueTypeNames.UInt).Set(60)
        self.assertFalse(stage_of.scene_steps(self.stage, 0.002), "a robot brought one of its own")

    def test_where_a_joint_starts(self):
        for name, attribute, value, want in (
            ("hinge", "state:angular:physics:position", 90.0, math.pi / 2),
            ("slide", "state:linear:physics:position", 0.25, 0.25),
            ("still", None, None, 0.0),
        ):
            joint = self.stage.DefinePrim(f"/{name}", "PhysicsRevoluteJoint")
            if attribute:
                joint.CreateAttribute(attribute, Sdf.ValueTypeNames.Float).Set(value)
            self.assertAlmostEqual(stage_of.joint_position(joint), want, places=6)


class Triangles(Stage):
    """What the lidar's rays hit: every type of collider as triangles that fill the bounds USD gives it."""

    def test_the_basic_shapes(self):
        for schema, fields in (
            (UsdGeom.Cube, {"Size": 0.5}),
            (UsdGeom.Sphere, {"Radius": 0.75}),
            *((UsdGeom.Cylinder, {"Radius": 0.25, "Height": 2.0, "Axis": a}) for a in "XYZ"),
            *((UsdGeom.Capsule, {"Radius": 0.25, "Height": 1.0, "Axis": a}) for a in "XZ"),
            (UsdGeom.Cone, {"Radius": 0.5, "Height": 1.5, "Axis": "Z"}),
        ):
            with self.subTest(schema.__name__, **fields):
                gprim = schema.Define(self.stage, "/shape")
                for name, value in fields.items():
                    getattr(gprim, f"Create{name}Attr")(value)
                extent = gprim.ComputeExtentFromPlugins(gprim, Usd.TimeCode.Default())
                v, t = triangles(gprim.GetPrim())
                self.assertEqual(t.max(), len(v) - 1)
                np.testing.assert_allclose((v.min(0), v.max(0)), np.array(extent), atol=0.01)
                self.stage.RemovePrim("/shape")

    def test_a_shape_that_says_nothing_has_usds_own_defaults(self):
        for schema in (UsdGeom.Cube, UsdGeom.Sphere, UsdGeom.Cylinder, UsdGeom.Capsule, UsdGeom.Cone):
            gprim = schema.Define(self.stage, "/shape")
            extent = np.array(gprim.ComputeExtentFromPlugins(gprim, Usd.TimeCode.Default()))
            v, _ = triangles(gprim.GetPrim())
            np.testing.assert_allclose((v.min(0), v.max(0)), extent, atol=0.05, err_msg=schema.__name__)
            self.stage.RemovePrim("/shape")

    def test_a_mesh_and_what_has_no_triangles(self):
        self.build("lamp", file=self.lamp())
        v, t = triangles(self.stage.GetPrimAtPath("/lamp/model/foot"))
        self.assertEqual((len(v), len(t)), (5, 6), "a square is two triangles")
        self.assertIsNone(triangles(self.stage.DefinePrim("/empty", "Mesh")))
        self.assertIsNone(triangles(self.stage.DefinePrim("/cloud", "Points")))


if __name__ == "__main__":
    unittest.main()
