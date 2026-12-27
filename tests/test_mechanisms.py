"""Any mechanism of a USD, a URDF or an MJCF is the same one after an import (authoring/*_model.py, mechanism.py,
importer.py): at every position of its joints each body is where the file would have it. Hypothesis draws them: bodies on
hinges and slides, on the world, on one another or loose; in a USD by joints that are written from either side, in any
units, with either axis up, and in an MJCF by several for one body, where MuJoCo says where that is."""

from __future__ import annotations

import json
import math
import re
import shutil
import sys
import tempfile
import unittest
import unittest.mock
import warnings
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

try:
    import mujoco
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


def said(*values: Any) -> str:
    """Numbers as XML has them: older MuJoCos take none that is as near to 0 as 1e-310."""
    return " ".join(repr(round(float(it), 15)) for it in np.concatenate([np.atleast_1d(value) for value in values]))


def turn_of(m: np.ndarray) -> Rotation:
    return Rotation.from_matrix(m[:3, :3].T)


def origin(m: np.ndarray) -> str:
    """Of a URDF."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # that there is another way to say the same turn
        return f'<origin xyz="{said(m[3, :3])}" rpy="{said(turn_of(m).as_euler("xyz"))}"/>'


def placed(m: np.ndarray) -> str:
    """Of an MJCF."""
    return f'pos="{said(m[3, :3])}" quat="{said(np.roll(turn_of(m).as_quat(), 1))}"'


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
    each_way: bool  # and the joint as one that says for each axis what it lets move, if it is a USD
    drawn: float  # degrees or m
    range: tuple[float, float] | None

    def at(self, value: float) -> np.ndarray:
        """The body on what holds it."""
        by = pose(turn=AXES[self.axis] * math.radians(value)) if self.kind == "hinge" else np.eye(4)
        if self.kind == "slide":
            by = pose(at=AXES[self.axis] * value)
        return np.linalg.inv(self.there) @ (np.linalg.inv(by) if self.swapped else by) @ self.here

    @property
    def goes(self) -> np.ndarray:
        """Its axis as what moves it on what holds it, in the frame of the joint."""
        return -AXES[self.axis] if self.swapped else AXES[self.axis]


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
        if path.suffix == ".usda":
            self.write_usd(path)
        else:
            path.write_text(self.urdf() if path.suffix == ".urdf" else self.mjcf())

    def urdf(self) -> str:
        """The frame of a link is that of its joint, which is at 0 where it is drawn."""
        kinds = {"hinge": "revolute", "slide": "prismatic", "fixed": "fixed"}
        out = ['<link name="world"/>']
        frames = [np.linalg.inv(it.there) for it in self.bodies]
        for i, it in enumerate(self.bodies):
            looks = f'<material name=""><color rgba="{said(color(i), 1)}"/></material>'
            box = f'<geometry><box size="{said(np.multiply(it.half, 2))}"/></geometry>'
            out.append(f'<link name="b{i}"><visual>{origin(it.shape @ frames[i])}{box}{looks}</visual></link>')
            kind = "floating" if it.on == -2 else kinds[it.kind]
            limit = ""
            if it.range:
                low, high = np.subtract(it.range, it.drawn) * (math.radians(1) if it.kind == "hinge" else 1)
                limit = f'<limit lower="{said(low)}" upper="{said(high)}" effort="1" velocity="1"/>'
            elif kind == "revolute":
                kind = "continuous"
            there = it.there @ it.at(it.drawn) @ (frames[it.on] if it.on >= 0 else np.eye(4))
            ends = f'<parent link="{f"b{it.on}" if it.on >= 0 else "world"}"/><child link="b{i}"/>'
            axis = f'<axis xyz="{said(it.goes)}"/>'
            out.append(f'<joint name="j{i}" type="{kind}">{origin(there)}{ends}{axis}{limit}</joint>')
        return f'<robot name="it">{"".join(out)}</robot>'

    def mjcf(self) -> str:
        def body(i: int) -> str:
            it = self.bodies[i]
            joint = ""
            if it.on == -2:
                joint = "<freejoint/>"
            elif it.kind != "fixed" and (it.range is None or it.range[0] < it.range[1]):
                limit = f'range="{said(it.range)}"' if it.range else ""
                where = f'axis="{said(it.goes @ it.there[:3, :3])}" pos="{said(it.there[3, :3])}"'
                joint = f'<joint type="{it.kind}" ref="{said(it.drawn)}" {where} {limit}/>'
            box = f'<geom type="box" size="{said(it.half)}" {placed(it.shape)} rgba="{said(color(i), 1)}"/>'
            on_it = "".join(body(j) for j, other in enumerate(self.bodies) if other.on == i)
            return f'<body name="b{i}" {placed(it.at(it.drawn))}>{joint}{box}{on_it}</body>'

        on_none = "".join(body(i) for i, it in enumerate(self.bodies) if it.on < 0)
        return f"<mujoco><worldbody>{on_none}</worldbody></mujoco>"

    def write_usd(self, path: Path) -> None:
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
    """Of body i: one of those that a model may have as they are, and not the grey that an MJCF has for none."""
    return np.array([4 * i + 4, 8, 28 - 4 * i]) / 32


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


@dataclass
class Moves:
    """A joint of an MJCF."""

    kind: str
    axis: tuple[float, ...]
    pos: tuple[float, ...]
    ref: float  # degrees or m, as the others
    range: tuple[float, float] | None
    rest: float
    to: float  # where it is then


@dataclass
class Jointed:
    """A body of an MJCF."""

    on: int  # -1: on the world
    at: np.ndarray
    half: tuple[float, ...]
    shape: np.ndarray
    joints: list[Moves]
    loose: bool


@st.composite
def moves(draw: Any) -> Moves:
    kind = draw(st.sampled_from(["hinge", "slide"]))
    most = {"hinge": 200, "slide": 1}[kind]
    ref, rest, below, above, part = (draw(st.floats(low, 1)) for low in (-1, -1, 0.01, 0.01, 0))
    low, high = (ref - below) * most, (ref + above) * most
    limited = draw(st.booleans())
    return Moves(
        kind,
        draw(vectors.filter(lambda it: np.linalg.norm(it) > 0.1)),
        draw(vectors),
        ref * most,
        (low, high) if limited else None,
        rest * most,
        low + part * (high - low),
    )


def jointed(i: int) -> Any:
    on = st.integers(-1, i - 1)
    halves = st.tuples(*[st.floats(0.02, 0.5).map(lambda v: round(v, 3))] * 3)
    return st.builds(
        Jointed, on, poses, halves, poses, st.lists(moves(), max_size=3), st.integers(0, 4).map(lambda v: not v)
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
        self.addCleanup(mujoco.set_mju_user_warning, mujoco.get_mju_user_warning())
        mujoco.set_mju_user_warning(lambda _: None)  # of joints that cannot be simulated together: none of these is
        for name in ("thumbnail", "side_views"):
            patch = unittest.mock.patch.object(importer.preview, name)
            patch.start()
            self.addCleanup(patch.stop)

    def assert_there(self, got: np.ndarray, want: np.ndarray, message: str) -> None:
        away = np.linalg.norm(got[:, None] - want[None], axis=2)
        self.assertLess(max(away.min(axis=0).max(), away.min(axis=1).max()), NEAR, message)

    def add(self, file: Path) -> tuple[dict[str, Any], Imported]:
        done = importer.import_asset(file, importer.ImportOptions(library_dir=self.tmp / "lib", overwrite=True))
        return done, Imported(Path(done["dir"]))

    @settings(max_examples=200, deadline=None)
    @given(machines, st.sampled_from([".usda", ".urdf", ".xml"]))
    def test_each_body_is_where_the_file_would_have_it(self, machine, kind):
        file = self.tmp / f"it{kind}"
        file.unlink(missing_ok=True)
        layer = Sdf.Layer.Find(str(file))
        if layer:
            layer.Clear()
        if kind != ".usda":
            machine = replace(machine, up="Z", unit=1.0)
        machine.write(file)
        done, it = self.add(file)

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
            shift = body.drawn - joint.start / unit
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

    @settings(max_examples=100, deadline=None)
    @given(st.integers(1, 5).flatmap(lambda n: st.tuples(*(jointed(i) for i in range(n)))))
    def test_a_body_with_several_joints_is_where_mujoco_has_it(self, bodies):
        """These are one after another, in the order of the file; and what is loose there stays where it is."""

        def body(i: int) -> str:
            it = bodies[i]
            joints = ""
            for k, j in enumerate(it.joints):
                where = f'axis="{said(j.axis)}" pos="{said(j.pos)}" ref="{said(j.ref)}"'
                ends = f'range="{said(j.range)}"' if j.range else ""
                spring = f'stiffness="1" springref="{said(j.rest)}"'
                joints += f'<joint name="j{i}_{k}" type="{j.kind}" {where} {ends} {spring}/>'
            if it.loose and it.on < 0:
                joints = "<freejoint/>"
            box = f'<geom type="box" size="{said(it.half)}" {placed(it.shape)} rgba="{said(color(i), 1)}"/>'
            on_it = "".join(body(j) for j, other in enumerate(bodies) if other.on == i)
            return f'<body name="b{i}" {placed(it.at)}>{joints}{box}{on_it}</body>'

        file = self.tmp / "it.xml"
        on_none = "".join(body(i) for i, it in enumerate(bodies) if it.on < 0)
        file.write_text(f"<mujoco><worldbody>{on_none}</worldbody></mujoco>")
        model = mujoco.MjModel.from_xml_path(str(file))
        state = mujoco.MjData(model)

        def now() -> list[np.ndarray]:
            mujoco.mj_kinematics(model, state)
            geoms = [model.body(f"b{i}").geomadr[0] for i in range(len(bodies))]
            return [
                corners(b.half) @ state.geom_xmat[g].reshape(3, 3).T + state.geom_xpos[g] for b, g in zip(bodies, geoms)
            ]

        shown = np.vstack(now())
        low, high = shown.min(axis=0), shown.max(axis=0)
        middle = np.array([(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]])
        _, it = self.add(file)
        for want, got in zip(now(), dict(sorted(it.points({}).items())).values()):
            self.assert_there(got, want - middle, "as the file is drawn")
        at = {}
        for i, b in enumerate(bodies):
            for k, moves in enumerate(() if b.loose and b.on < 0 else b.joints):
                path, joint = it.joints[f"b{i}" if k == len(b.joints) - 1 else f"j{i}_{k}"]
                unit = math.radians(1) if moves.kind == "hinge" else 1.0
                shift = moves.ref - joint.start / unit
                self.assertAlmostEqual(joint.rest / unit + shift, moves.rest, places=3)
                if joint.range:
                    np.testing.assert_allclose(np.array(joint.range) / unit + shift, moves.range, atol=1e-3)
                at[path] = (moves.to - shift) * unit
                state.qpos[model.joint(f"j{i}_{k}").qposadr[0]] = moves.to * unit
        self.assertEqual(len(at), len(it.joints))
        for i, (want, got) in enumerate(zip(now(), dict(sorted(it.points(at).items())).values())):
            self.assert_there(got, want - middle, f"b{i} with the joints at {at}")


if __name__ == "__main__":
    unittest.main()
