"""Any mechanism of a USD file is the same one after an import (authoring/usd_model.py, mechanism.py, importer.py): at
every position of its joints each body is where the file would have it. Hypothesis draws them: bodies on hinges and slides,
on the world, on one another or loose, by joints that are written from either side, in any units, with either axis up."""

from __future__ import annotations

import json
import math
import re
import shutil
import sys
import tempfile
import unittest
import unittest.mock
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

try:
    import numpy as np
    from hypothesis import given, settings
    from hypothesis import strategies as st
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdPhysics
    from scipy.spatial.transform import Rotation

    from fw_world import kinematics as km
    from fw_world.authoring import importer, manifest
    from fw_world.authoring.mesh import srgb_to_linear
    from fw_world.authoring.model import read
    from fw_world.core import bodies as put_together
    from fw_world.world_schema import object_spec
except ImportError as e:
    raise unittest.SkipTest(f"needs hypothesis and the authoring extra (pip install -e '.[dev,authoring]'): {e}") from e

NEAR = 1e-4  # m
AXES = np.eye(3)


def pose(turn: Any = (0, 0, 0), at: Any = (0, 0, 0), scale: float = 1.0) -> np.ndarray:
    """What scales, then turns (a rotation vector, rad), then shifts: of row vectors, as USD has its matrices."""
    m = np.eye(4)
    m[:3, :3] = scale * Rotation.from_rotvec(np.asarray(turn, dtype=float)).as_matrix().T
    m[3, :3] = at
    return m


def through(points: np.ndarray, m: np.ndarray) -> np.ndarray:
    return points @ m[:3, :3] + m[3, :3]


def corners(half: Any) -> np.ndarray:
    return np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]) * half


BOX = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]]


@dataclass
class Held:
    """A body, in metres: a box, and the joint that holds it on one that is before it."""

    half: tuple[float, ...]
    shape: np.ndarray  # where the box is on the body
    scale: float  # of the prim
    under: np.ndarray  # the prim that it is a child of
    on: int  # -1: on the world; -2: on nothing
    kind: str  # hinge | slide | fixed
    axis: int
    here: np.ndarray  # the joint, on what holds the body
    there: np.ndarray  # and on the body
    swapped: bool  # the file has the body as the first of the two
    each_way: bool  # and the joint as one that says for each axis what it lets move
    drawn: float  # degrees or m
    range: tuple[float, float] | None

    def at(self, value: float) -> np.ndarray:
        """The body on what holds it."""
        by = pose(turn=AXES[self.axis] * math.radians(value)) if self.kind == "hinge" else np.eye(4)
        if self.kind == "slide":
            by = pose(at=AXES[self.axis] * value)
        return np.linalg.inv(self.there) @ (np.linalg.inv(by) if self.swapped else by) @ self.here


@dataclass
class Machine:
    bodies: list[Held]
    up: str
    unit: float  # m
    to: list[float]  # for each body where its joint is then, 0 to 1 of the range

    def places(self, values: list[float]) -> list[np.ndarray]:
        out: list[np.ndarray] = []
        for held, value in zip(self.bodies, values):
            out.append(held.at(value) @ (out[held.on] if held.on >= 0 else np.eye(4)))
        return out

    def drawn(self) -> list[float]:
        return [it.drawn for it in self.bodies]

    def moved(self) -> list[float]:
        out = []
        for held, part in zip(self.bodies, self.to):
            low, high = held.range or ((-180, 180) if held.kind == "hinge" else (-1, 1))
            out.append(low + part * (high - low))
        return out

    def tree(self, body: int) -> int:
        """The first body of all that hang together with one; -1: they hang on the world."""
        while (on := self.bodies[body].on) >= 0:
            body = on
        return -1 if on == -1 else body

    def write(self, path: Path) -> None:
        stage = Usd.Stage.CreateNew(str(path))
        UsdGeom.SetStageUpAxis(stage, self.up)
        UsdGeom.SetStageMetersPerUnit(stage, self.unit)
        units = 1 / self.unit

        def lengths(m: np.ndarray) -> np.ndarray:
            return np.vstack([m[:3], [*(m[3, :3] * units), 1]])

        for i, (held, place) in enumerate(zip(self.bodies, self.places(self.drawn()))):
            around = lengths(held.under)
            UsdGeom.Xform.Define(stage, f"/in{i}").AddTransformOp().Set(Gf.Matrix4d(around))
            body = UsdGeom.Xform.Define(stage, f"/in{i}/b{i}")
            scale = np.diag([held.scale] * 3 + [1])
            body.AddTransformOp().Set(Gf.Matrix4d(scale @ lengths(place) @ np.linalg.inv(around)))
            UsdPhysics.RigidBodyAPI.Apply(body.GetPrim())
            box = UsdGeom.Mesh.Define(stage, f"/in{i}/b{i}/box")
            box.AddTransformOp().Set(Gf.Matrix4d(lengths(held.shape) @ np.linalg.inv(scale)))
            box.CreatePointsAttr(corners(held.half) * units)
            box.CreateFaceVertexCountsAttr([4] * 6)
            box.CreateFaceVertexIndicesAttr([i for face in BOX for i in face])
            box.CreateDisplayColorAttr([Gf.Vec3f(*srgb_to_linear(color(i)).tolist())])
        for i, held in enumerate(self.bodies):
            if held.on == -2:
                continue
            ends = [(held.on, held.here), (i, held.there)]
            self.write_joint(stage, i, held, ends[::-1] if held.swapped else ends)
        stage.Save()

    def write_joint(self, stage: Any, i: int, held: Held, ends: list[tuple[int, np.ndarray]]) -> None:
        kinds = {"hinge": UsdPhysics.RevoluteJoint, "slide": UsdPhysics.PrismaticJoint, "fixed": UsdPhysics.FixedJoint}
        joint = (UsdPhysics.Joint if held.each_way else kinds[held.kind]).Define(stage, f"/j{i}")
        for side, (body, on) in enumerate(ends):
            scale = 1.0
            if body >= 0:
                getattr(joint, f"CreateBody{side}Rel")().SetTargets([Sdf.Path(f"/in{body}/b{body}")])
                scale = self.bodies[body].scale
            x, y, z, w = Rotation.from_matrix(on[:3, :3].T).as_quat()
            getattr(joint, f"CreateLocalPos{side}Attr")(Gf.Vec3f(*(on[3, :3] / self.unit / scale).tolist()))
            getattr(joint, f"CreateLocalRot{side}Attr")(Gf.Quatf(float(w), float(x), float(y), float(z)))
        per = 1.0 if held.kind == "hinge" else 1 / self.unit
        span = [end * per for end in held.range or ()]
        letter = "XYZ"[held.axis]
        if held.each_way:
            free = {"hinge": f"rot{letter}", "slide": f"trans{letter}"}.get(held.kind)
            for way in (f"{what}{axis}" for what in ("rot", "trans") for axis in "XYZ"):
                if way != free or span:
                    limit = UsdPhysics.LimitAPI.Apply(joint.GetPrim(), way)
                    limit.CreateLowAttr(span[0] if way == free else 1.0)
                    limit.CreateHighAttr(span[1] if way == free else -1.0)
        elif held.kind != "fixed":
            joint.CreateAxisAttr(letter)
            if span:
                joint.CreateLowerLimitAttr(span[0])
                joint.CreateUpperLimitAttr(span[1])


def color(i: int) -> np.ndarray:
    """Of body i: one of those that a model may have as they are."""
    return np.array([4 * i + 4, 16, 28 - 4 * i]) / 32


lengths = st.floats(-1, 1, allow_nan=False).map(lambda v: round(v, 3))
vectors = st.tuples(lengths, lengths, lengths)
turns = st.one_of(
    st.just((0, 0, 0)),
    st.sampled_from([tuple(angle * axis) for axis in AXES for angle in (math.pi / 2, math.pi, -math.pi / 2)]),
    st.tuples(*[st.floats(-math.pi, math.pi).map(lambda v: round(v, 2))] * 3),
)
poses = st.builds(pose, turns, vectors)


@st.composite
def held(draw: Any, i: int) -> Held:
    kind = draw(st.sampled_from(["hinge", "slide", "hinge", "slide", "hinge", "slide", "fixed"]))
    most = {"hinge": 300, "slide": 1, "fixed": 0}[kind]
    drawn = draw(st.floats(-1, 1)) * most
    below, above = draw(st.tuples(st.floats(0.01, 0.7), st.floats(0.01, 0.7)))
    wide = drawn - below * most, drawn + above * most
    span = draw(st.sampled_from([None, wide, None, wide, wide, (drawn, drawn)]))
    return Held(
        half=draw(st.tuples(*[st.floats(0.02, 0.5).map(lambda v: round(v, 3))] * 3)),
        shape=draw(poses),
        scale=draw(st.sampled_from([1.0, 0.1, 2.5])),
        under=draw(st.builds(pose, turns, vectors, st.sampled_from([1.0, 0.01, 3.0]))),
        on=draw(st.sampled_from([-1, *range(i), *range(i), -2])),
        kind=kind,
        axis=draw(st.integers(0, 2)),
        here=draw(poses),
        there=draw(poses),
        swapped=draw(st.booleans()),
        each_way=draw(st.booleans()),
        drawn=drawn,
        range=span if kind != "fixed" else None,
    )


machines = st.builds(
    Machine,
    st.sampled_from([1, 2, 3, 4, 5, 4, 3, 5]).flatmap(lambda n: st.tuples(*(held(i) for i in range(n)))).map(list),
    st.sampled_from(["Y", "Z"]),
    st.sampled_from([1.0, 0.01, 0.001, 0.3048]),
    st.lists(st.floats(0, 1), min_size=5, max_size=5),
)


def upright(up: str) -> np.ndarray:
    return np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]]) if up == "Y" else np.eye(3)


class Imported:
    """What an import wrote, as a world has it."""

    def __init__(self, asset: Path) -> None:
        self.asset = asset
        self.raw = manifest.read_yaml(asset / "asset.yaml")
        self.parts = sorted(asset.glob("parts/*"))
        if "object" not in self.raw:
            self.whole = object_spec("it", {"file": str(asset / "model.usdc"), "position": [0, 0, 0]})
        else:
            files = re.sub(r'"asset": "\./(\S+)"', rf'"file": "{asset}/\1/model.usdc"', json.dumps(self.raw["object"]))
            self.whole = object_spec("it", {**json.loads(files), "position": [0, 0, 0]})
        self.roots = put_together.assemble({"it": self.whole})
        self.joints = {path.rsplit("/", 1)[-1]: (path, how) for path, how in put_together.joints(self.roots).items()}

    def points(self, at: dict[str, float]) -> dict[int, np.ndarray]:
        """The corners of each body, by its colour, with the joints at these values (rad or m)."""
        where = put_together.placed_parts(self.roots, at)
        out: dict[int, np.ndarray] = {}
        for name, spec in ((p.name, p.spec) for root in self.roots for b in root.tree() for p in b.parts):
            mesh = read(spec["file"]).mesh
            place, turn = where[name]
            for r in {float(it[0]) for it in mesh.face_rgb}:
                own = mesh.verts[np.unique(mesh.faces[mesh.face_rgb[:, 0] == r])]
                out[round(r * 32) // 4 - 1] = np.array([place + km.rotate(turn, v) for v in own])
        return out

    def still(self) -> set[int]:
        """The bodies on no joint."""
        models = [p.spec["file"] for root in self.roots if not root.moves for p in root.parts]
        return {round(float(r) * 32) // 4 - 1 for file in models for r in read(file).mesh.face_rgb[:, 0]}

    def joint_of(self, machine: Machine, body: int) -> tuple[str, Any] | None:
        """That which holds a body on another in the file: here it may be the other that is on it."""
        ends = [f"b{it}" for it in (body, machine.bodies[body].on) if f"b{it}" in self.joints]
        return max((self.joints[it] for it in ends), key=lambda it: it[0].count("/"), default=None)


class AnyMechanism(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        for name in ("thumbnail", "side_views"):
            patch = unittest.mock.patch.object(importer.preview, name)
            patch.start()
            self.addCleanup(patch.stop)

    def assert_there(self, got: np.ndarray, want: np.ndarray, message: str) -> None:
        away = np.linalg.norm(got[:, None] - want[None], axis=2)
        self.assertLess(max(away.min(axis=0).max(), away.min(axis=1).max()), NEAR, message)

    @settings(max_examples=100, deadline=None)
    @given(machines)
    def test_each_body_is_where_the_file_would_have_it(self, machine):
        file = self.tmp / "it.usda"
        file.unlink(missing_ok=True)
        layer = Sdf.Layer.Find(str(file))
        if layer:
            layer.Clear()
        machine.write(file)
        options = importer.ImportOptions(library_dir=self.tmp / "lib", overwrite=True)
        done = importer.import_asset(file, options)
        it = Imported(Path(done["dir"]))

        turn = upright(machine.up)
        shown = [
            through(corners(b.half), b.shape @ at) for b, at in zip(machine.bodies, machine.places(machine.drawn()))
        ]
        all_of_it = np.vstack(shown) @ turn
        low, high = all_of_it.min(axis=0), all_of_it.max(axis=0)
        middle = np.array([(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]])
        np.testing.assert_allclose(done["bbox"], high - low, atol=1e-3)
        got = it.points({})
        self.assertEqual(sorted(got), list(range(len(shown))))
        for i, want in enumerate(shown):
            self.assert_there(got[i], want @ turn - middle, f"b{i} as the file is drawn")

        values, at = machine.moved(), {}
        for i, body in enumerate(machine.bodies):
            found = it.joint_of(machine, i) if body.on != -2 else None
            wide = body.range and body.range[1] - body.range[0]
            if body.kind == "fixed" or body.on == -2 or wide == 0:
                values[i] = body.drawn
                continue
            self.assertIsNotNone(found, f"the joint of b{i}")
            path, joint = found
            unit = math.radians(1) if body.kind == "hinge" else 1.0
            self.assertEqual(joint.kind, body.kind)
            shift = 0.0
            if joint.range:
                low, high = (end / unit for end in joint.range)
                self.assertAlmostEqual(high - low, wide, places=3)
                shift = body.range[0] - low
                self.assertAlmostEqual(joint.start / unit, body.drawn - shift, places=3)
            elif body.range:
                self.assertGreater(wide, 360 - 1e-3, "only what turns all the way round has no range any more")
            at[path] = (values[i] - shift) * unit
        got = it.points(at)
        before, after = machine.places(machine.drawn()), machine.places(values)
        still = {machine.tree(i): i for i in it.still()}  # one that does not move of each that hang together
        for i, body in enumerate(machine.bodies):
            stays = still.get(machine.tree(i)) if machine.tree(i) != -1 else None
            back = np.eye(4) if stays is None else np.linalg.inv(after[stays]) @ before[stays]
            want = through(corners(body.half), body.shape @ after[i] @ back)
            self.assert_there(got[i], want @ turn - middle, f"b{i} with the joints at {values}")


if __name__ == "__main__":
    unittest.main()
