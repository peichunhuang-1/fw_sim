"""The USD stage: world.yaml's objects as prims, and what on it collides. Only `pxr`, so it runs without Isaac Sim (but
for the conversion of a mesh file to USD, which is Isaac's)."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Iterable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import numpy as np
from pxr import Gf, Sdf, Usd, UsdGeom, UsdPhysics

from ... import kinematics as km
from ... import rayscene as rs
from ...core.asset_cache import content_hash, default_cache_root
from ...core.bodies import HERE, Body, Joint, Pose, poses
from ...core.mjcf import PLANE_THICKNESS

APPROXIMATION = {  # an object's `collision` -> PhysX's approximation of its meshes
    True: "convexDecomposition",
    "coacd": "convexDecomposition",
    "convex_decomposition": "convexDecomposition",
    "convex_hull": "convexHull",
    "trimesh": "none",
    "box": "boundingCube",
}
AXES = {"X": (1.0, 0.0, 0.0), "Y": (0.0, 1.0, 0.0), "Z": (0.0, 0.0, 1.0)}


# -- objects -----------------------------------------------------------------------------------------------------------


def build_object(stage: Usd.Stage, path: str, spec: dict[str, Any]) -> Usd.Prim:
    """A checked object (world_schema.object_spec) at `path`, with what is in it when it is a group."""
    if "group" in spec:
        prim = UsdGeom.Xform.Define(stage, path).GetPrim()
        for name, child in spec["group"].items():
            build_object(stage, f"{path}/{name}", child)
        size = np.ones(3)
    else:
        prim, size = _shape(stage, path, spec)
        if spec.get("color"):  # of a model file, too: its meshes without a colour of their own inherit it
            UsdGeom.Gprim(prim).CreateDisplayColorAttr([Gf.Vec3f(*spec["color"][:3])])
        _add_physics(prim, spec)
    place(prim, spec["position"], object_euler(spec), size * np.asarray(spec.get("scale", (1.0, 1.0, 1.0))))
    return prim


def object_euler(spec: dict[str, Any]) -> list[float]:
    """An object's rotation in degrees about x, then y, then z."""
    return spec.get("rotation") or [0.0, 0.0, spec.get("yaw") or 0.0]


def place(prim: Usd.Prim, position: Any, euler: Any = None, scale: Any = None) -> None:
    """`prim` at a position; its rotation (degrees about x, then y, then z) and scale stay as they are when not given."""
    xf = UsdGeom.XformCommonAPI(prim)
    xf.SetTranslate(Gf.Vec3d(*(float(x) for x in position)))
    if euler is not None:
        xf.SetRotate(Gf.Vec3f(*(float(x) for x in euler)))
    if scale is not None:
        xf.SetScale(Gf.Vec3f(*(float(x) for x in scale)))


def _shape(stage: Usd.Stage, path: str, spec: dict[str, Any]) -> tuple[Usd.Prim, np.ndarray]:
    """The prim of an object that is not a group, and the scale that gives it its size."""
    if "file" in spec:
        return _model(stage, path, Path(spec["file"])), np.ones(3)
    if "cylinder" in spec:
        cylinder = UsdGeom.Cylinder.Define(stage, path)
        cylinder.CreateRadiusAttr(spec["cylinder"]["radius"])
        cylinder.CreateHeightAttr(spec["cylinder"]["height"])
        cylinder.CreateAxisAttr("Z")
        prim = cylinder.GetPrim()
        size = np.ones(3)
    elif "sphere" in spec:
        sphere = UsdGeom.Sphere.Define(stage, path)
        sphere.CreateRadiusAttr(spec["sphere"]["radius"])
        prim = sphere.GetPrim()
        size = np.ones(3)
    else:
        cube = UsdGeom.Cube.Define(stage, path)
        cube.CreateSizeAttr(1.0)
        prim = cube.GetPrim()
        size = np.array(spec["box"] if "box" in spec else [*spec["plane"], PLANE_THICKNESS])
    return prim, size


def _model(stage: Usd.Stage, path: str, file: Path) -> Usd.Prim:
    """A model file under a prim of its own, turned and scaled when the file is not Z-up or not in metres."""
    kind = file.suffix.lower()
    usd = file if kind in (".usd", ".usda", ".usdc") else urdf_to_usd(file) if kind == ".urdf" else _to_usd(file)
    if not usd.is_file():
        raise ValueError(f"no model file {usd}")
    layer = Usd.Stage.Open(str(usd))
    prim = UsdGeom.Xform.Define(stage, path).GetPrim()
    model = UsdGeom.Xform.Define(stage, f"{path}/model")
    model.GetPrim().GetReferences().AddReference(str(usd))
    if UsdGeom.GetStageUpAxis(layer) == UsdGeom.Tokens.y:
        model.AddRotateXOp().Set(90.0)
    unit = UsdGeom.GetStageMetersPerUnit(layer)
    if unit and abs(unit - 1.0) > 1e-9:
        model.AddScaleOp().Set(Gf.Vec3f(unit, unit, unit))
    select_physx(model.GetPrim())
    return prim


def select_physx(prim: Usd.Prim) -> None:
    """Of a model imported from a URDF, which has a variant for each physics engine."""
    variants = prim.GetVariantSets()
    if "Physics" in variants.GetNames() and "physx" in variants.GetVariantSet("Physics").GetVariantNames():
        variants.GetVariantSet("Physics").SetVariantSelection("physx")


def urdf_to_usd(file: Path, out: Path | None = None) -> Path:
    """A URDF imported by Isaac, each time anew: the meshes it names may have changed. Its base is free."""
    from isaacsim.asset.importer.urdf import (  # pyright: ignore[reportMissingImports]  not in every Kit app
        URDFImporter,
        URDFImporterConfig,
    )

    out = out or default_cache_root() / "isaac" / content_hash(file, "isaac_urdf")
    out.mkdir(parents=True, exist_ok=True)
    return Path(URDFImporter(URDFImporterConfig(urdf_path=str(file), usd_path=str(out), fix_base=False)).import_urdf())


def _to_usd(file: Path) -> Path:
    """A .glb, .gltf, .obj or .stl converted by Isaac, once for each content."""
    out = default_cache_root() / "isaac" / content_hash(file, "isaac_usd") / f"{file.stem}.usd"
    if not out.exists():
        import omni.kit.asset_converter as converter  # pyright: ignore[reportMissingImports]

        out.parent.mkdir(parents=True, exist_ok=True)
        options = converter.AssetConverterContext()
        options.ignore_animations = True
        options.use_meter_as_world_unit = True  # else centimetres: a model 100 times too big
        task = converter.get_instance().create_converter_task(str(file), str(out), None, options)
        if not asyncio.get_event_loop().run_until_complete(task.wait_until_finished()):
            raise ValueError(f"Isaac could not convert {file} to USD: {task.get_error_message()}")
    return out


def _add_physics(prim: Usd.Prim, spec: dict[str, Any]) -> None:
    collision = spec.get("collision", "coacd")
    if collision not in (False, "none"):
        if "file" in spec:
            for part in Usd.PrimRange(prim):
                if part.IsA(UsdGeom.Mesh):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                    UsdPhysics.CollisionAPI.Apply(part)
                    approximation = APPROXIMATION.get(collision, "convexDecomposition")
                    UsdPhysics.MeshCollisionAPI.Apply(part).CreateApproximationAttr(approximation)
        else:
            UsdPhysics.CollisionAPI.Apply(prim)
    if not spec.get("static", True) and not with_api(prim, UsdPhysics.RigidBodyAPI):  # else the model has its own
        UsdPhysics.RigidBodyAPI.Apply(prim)
        if spec.get("mass") is not None:
            UsdPhysics.MassAPI.Apply(prim).CreateMassAttr(spec["mass"])


# -- objects that move on joints ---------------------------------------------------------------------------------------


@dataclass(frozen=True)
class JointFrames:
    """A joint of PhysX's between two rigid bodies, or one and the world: body `child` moves along or about `axis` of a
    frame fixed on `parent` ("": the world), at pose `on_parent` there and `on_child` on the child."""

    kind: str
    parent: str
    child: str
    on_parent: Pose
    on_child: Pose
    axis: np.ndarray
    range: tuple[float, float] | None

    def _motion(self) -> Joint:
        return Joint(self.kind, self.axis, np.zeros(3), self.range, 0.0, 0.0)

    def position(self, parent: Pose, child: Pose) -> float:
        """Where the joint is (rad or m) with the bodies there."""
        p, q = km.relative(*km.compose(*parent, *self.on_parent), *km.compose(*child, *self.on_child))
        if self.kind == "slide":
            return float(np.dot(p, self.axis))
        angle = 2.0 * math.atan2(float(np.dot(q[:3], self.axis)), float(q[3]))
        return math.remainder(angle, 2.0 * math.pi)

    def child_at(self, parent: Pose, position: float) -> Pose:
        """Where that puts the child."""
        frame = km.compose(*km.compose(*parent, *self.on_parent), *self._motion().motion(position))
        return km.compose(*frame, *km.relative(*self.on_child, *HERE))


@dataclass
class Moving:
    """What of one object of world.yaml moves in PhysX, by prim: `parts` has the prim each object that is no group and
    each link of a model file is on, and where on it."""

    parts: dict[str, tuple[str, Pose]]
    joints: dict[str, JointFrames]
    files: dict[str, tuple[str, dict[str, Any]]]  # the objects that are model files: their prims and specs


def build_bodies(stage: Usd.Stage, path: str, roots: list[Body]) -> Moving:
    """An object with joints of world.yaml's in it, or a group that moves as one: a prim for each body, side by side
    under `path`, as PhysX wants no rigid body inside another."""
    UsdGeom.Xform.Define(stage, path)
    moving, where = Moving({}, {}, {}), poses(roots)
    prims: dict[str, Usd.Prim] = {}
    for i, body in enumerate(b for root in roots for b in root.tree()):
        prim = UsdGeom.Xform.Define(stage, f"{path}/{_last(body.name)}_{i}").GetPrim()
        prims[body.name] = prim
        _pose(prim, where[body.name])
        for k, part in enumerate(body.parts):
            shape, size = _shape(stage, f"{prim.GetPath()}/{_last(part.name)}_{k}", part.spec)
            if "file" in part.spec:
                moving.files[part.name] = str(shape.GetPath()), part.spec
            if part.spec.get("color"):
                UsdGeom.Gprim(shape).CreateDisplayColorAttr([Gf.Vec3f(*part.spec["color"][:3])])
            _add_physics(shape, {**part.spec, "static": True})
            _pose(shape, part.on, size * np.asarray(part.spec.get("scale", (1.0, 1.0, 1.0))))
            moving.parts[part.name] = (str(prim.GetPath()), part.on)
            if body.moves and part.spec.get("mass") is not None:
                _set_mass(shape, part.spec["mass"])
        if body.moves:
            UsdPhysics.RigidBodyAPI.Apply(prim)
            if body.mass is not None:
                UsdPhysics.MassAPI.Apply(prim).CreateMassAttr(body.mass)
    for root in roots:
        _add_joints(stage, path, root, prims, moving)
        _collide_not(stage, (prims[body.name] for body in (root.tree() if root.children else ())))
    return moving


def _last(name: str) -> str:
    return name.rstrip("/").rsplit("/", 1)[-1]


def _pose(prim: Usd.Prim, pose: Pose, scale: Any = None) -> None:
    xf = UsdGeom.Xformable(prim)
    xf.ClearXformOpOrder()
    xf.AddTranslateOp().Set(Gf.Vec3d(*pose[0].tolist()))
    xf.AddOrientOp().Set(_quatf(pose[1]))
    if scale is not None:
        xf.AddScaleOp().Set(Gf.Vec3f(*(float(x) for x in scale)))


def move_prim(prim: Usd.Prim, pose: Pose) -> None:
    """A prim to a pose in the world, its size as it is, whatever way its file writes where it is."""
    cache, xf = UsdGeom.XformCache(), UsdGeom.Xformable(prim)
    now = cache.GetLocalToWorldTransform(prim)
    there = Gf.Matrix4d(Gf.Rotation(Gf.Quatd(_quatf(pose[1]))), Gf.Vec3d(*pose[0].tolist()))
    in_world = now * now.RemoveScaleShear().GetInverse() * there
    alone = xf.GetResetXformStack()
    parent = Gf.Matrix4d(1) if alone else cache.GetParentToWorldTransform(prim)
    xf.MakeMatrixXform().Set(in_world * parent.GetInverse())
    xf.SetResetXformStack(alone)


def _quatf(q: np.ndarray) -> Gf.Quatf:
    x, y, z, w = (float(v) for v in q)
    return Gf.Quatf(w, x, y, z)


def _set_mass(prim: Usd.Prim, mass: float) -> None:
    """PhysX adds up what the colliders of a body weigh: those of a model file share its mass."""
    shapes = with_api(prim, UsdPhysics.CollisionAPI)
    for path in shapes:
        UsdPhysics.MassAPI.Apply(prim.GetStage().GetPrimAtPath(path)).CreateMassAttr(mass / len(shapes))


def _add_joints(stage: Usd.Stage, path: str, root: Body, prims: dict[str, Usd.Prim], moving: Moving) -> None:
    for body in root.tree():
        joint, parent = body.joint, body.parent
        if joint is None or parent is None:
            continue
        # the joint's X axis is the one it turns about or slides along
        turn = Gf.Rotation(Gf.Vec3d(1, 0, 0), Gf.Vec3d(*joint.axis.tolist())).GetQuat()
        on_child = joint.at, np.array([*turn.GetImaginary(), turn.GetReal()])
        on_parent = km.compose(*body.on_parent(), *on_child)
        if not parent.moves:
            on_parent = km.compose(*parent.home, *on_parent)
        hinge = joint.kind == "hinge"
        schema = UsdPhysics.RevoluteJoint if hinge else UsdPhysics.PrismaticJoint
        prim = schema.Define(stage, f"{path}/joint_{len(moving.joints)}")
        if parent.moves:
            prim.CreateBody0Rel().SetTargets([prims[parent.name].GetPath()])
        prim.CreateBody1Rel().SetTargets([prims[body.name].GetPath()])
        prim.CreateAxisAttr("X")
        prim.CreateLocalPos0Attr(Gf.Vec3f(*on_parent[0].tolist()))
        prim.CreateLocalRot0Attr(_quatf(on_parent[1]))
        prim.CreateLocalPos1Attr(Gf.Vec3f(*on_child[0].tolist()))
        prim.CreateLocalRot1Attr(_quatf(on_child[1]))
        degree = math.radians(1.0) if hinge else 1.0  # USD's hinges are in degrees, their damping per degree
        if joint.range is not None:
            prim.CreateLowerLimitAttr(joint.range[0] / degree)
            prim.CreateUpperLimitAttr(joint.range[1] / degree)
        drive = UsdPhysics.DriveAPI.Apply(prim.GetPrim(), "angular" if hinge else "linear")
        drive.CreateTypeAttr("force")
        drive.CreateStiffnessAttr(0.0)
        drive.CreateDampingAttr(joint.damping * degree)
        found = joint_frames(stage, prim.GetPrim())
        assert found is not None
        moving.joints[body.name] = found


def _collide_not(stage: Usd.Stage, prims: Iterable[Usd.Prim]) -> None:
    """Not with one another. PhysX takes a rigid body as a whole, and of what stands still each collider."""
    moving, still = [], []
    for prim in prims:
        if has_api(prim, UsdPhysics.RigidBodyAPI):
            moving.append(str(prim.GetPath()))
        else:
            still += with_api(prim, UsdPhysics.CollisionAPI)
    for i, path in enumerate(moving):
        if others := moving[i + 1 :] + still:
            pairs = UsdPhysics.FilteredPairsAPI.Apply(stage.GetPrimAtPath(path))
            pairs.CreateFilteredPairsRel().SetTargets([Sdf.Path(other) for other in others])


def adopt_models(stage: Usd.Stage, moving: Moving) -> None:
    """Add to `moving` what the model files in an object bring along, once it stands where it is to be."""
    for name, (path, spec) in moving.files.items():
        _adopt_model(stage, name, stage.GetPrimAtPath(path), spec, moving)


def _adopt_model(stage: Usd.Stage, name: str, prim: Usd.Prim, spec: dict[str, Any], moving: Moving) -> None:
    """What the file joints to the world would be where the file has the world. And they are single bodies here, no
    articulation: those are put back one by one."""
    own = with_api(prim, UsdPhysics.RigidBodyAPI)
    if not own or own == [str(prim.GetPath())]:
        return
    if has_api(prim.GetParent(), UsdPhysics.RigidBodyAPI):
        raise ValueError(f"{name}: {spec['file']} has bodies of its own: Isaac cannot make it a part of what moves")
    for path in with_api(prim, UsdPhysics.ArticulationRootAPI):
        stage.GetPrimAtPath(path).RemoveAPI(UsdPhysics.ArticulationRootAPI)  # pyright: ignore  types-usd: as above
    file_world = _file_to_world(prim, spec)
    hung, anchored = set(), False
    for part in Usd.PrimRange(prim):
        if not part.IsA(UsdPhysics.Joint):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: as above
            continue
        joint = UsdPhysics.Joint(part)
        sides = (
            (joint.GetBody0Rel(), joint.GetLocalPos0Attr(), joint.GetLocalRot0Attr()),
            (joint.GetBody1Rel(), joint.GetLocalPos1Attr(), joint.GetLocalRot1Attr()),
        )
        to_world = [side for side in sides if not side[0].GetTargets()]
        for _, position, rotation in to_world:
            if part.GetTypeName() == "PhysicsFixedJoint" and not spec.get("static", True):
                part.SetActive(False)
                break
            p, q = _pose_in(file_world, position.Get() or Gf.Vec3f(0), rotation.Get() or Gf.Quatf(1))
            position.Set(Gf.Vec3f(*p.tolist()))
            rotation.Set(_quatf(q))
            anchored = True
        if not to_world:
            hung.update(str(t) for t in sides[1][0].GetTargets())
    cache = UsdGeom.XformCache()
    base = next((path for path in own if path not in hung), own[0])
    if spec.get("static", True) and not anchored:
        for i, path in enumerate(path for path in own if path not in hung):
            fixed = UsdPhysics.FixedJoint.Define(stage, f"{prim.GetPath()}/fw_fixed_{i}")
            fixed.CreateBody1Rel().SetTargets([path])
            p, q = world_pose(cache, stage.GetPrimAtPath(path))
            fixed.CreateLocalPos0Attr(Gf.Vec3f(*p.tolist()))
            fixed.CreateLocalRot0Attr(_quatf(q))
    on_base = km.relative(*world_pose(cache, stage.GetPrimAtPath(base)), *world_pose(cache, prim))
    moving.parts[name] = base, on_base
    moving.parts.update({f"{name}/{_last(path)}": (path, HERE) for path in own if path != base})
    for part in Usd.PrimRange(prim):
        if (frames := joint_frames(stage, part)) is not None:
            moving.joints[f"{name}/{part.GetName()}"] = frames


def _file_to_world(prim: Usd.Prim, spec: dict[str, Any]) -> Gf.Matrix4d:
    """From the world of the model file under object `prim` to ours."""
    model = prim.GetStage().GetPrimAtPath(prim.GetPath().AppendChild("model"))
    here = UsdGeom.XformCache().GetLocalToWorldTransform(model)
    if Path(spec["file"]).suffix.lower() == ".urdf":
        return here
    root = Usd.Stage.Open(spec["file"]).GetDefaultPrim()
    return UsdGeom.XformCache().GetLocalToWorldTransform(root).GetInverse() * here if root else here


def _pose_in(m: Gf.Matrix4d, p: Any, q: Any) -> Pose:
    turn = m.RemoveScaleShear().ExtractRotationQuat()
    x, y, z = q.GetImaginary()
    turned = km.quat_mul(np.array([*turn.GetImaginary(), turn.GetReal()]), np.array([x, y, z, q.GetReal()]))
    return np.array(m.Transform(Gf.Vec3d(p))), turned


def joint_frames(stage: Usd.Stage, prim: Usd.Prim) -> JointFrames | None:
    """A hinge or slide of the stage's; None: `prim` is something else."""
    kind = {"PhysicsRevoluteJoint": "hinge", "PhysicsPrismaticJoint": "slide"}.get(str(prim.GetTypeName()))
    if kind is None or not prim.IsActive():
        return None
    joint = (UsdPhysics.RevoluteJoint if kind == "hinge" else UsdPhysics.PrismaticJoint)(prim)
    cache = UsdGeom.XformCache()

    def side(rel: Any, position: Any, rotation: Any) -> tuple[str, Pose]:
        p, q = np.array(position.Get() or (0, 0, 0), dtype=float), rotation.Get() or Gf.Quatf(1)
        targets = rel.GetTargets()
        if targets:  # a body's scale counts for where the joint is on it
            m = cache.GetLocalToWorldTransform(stage.GetPrimAtPath(targets[0]))
            p = p * np.array([m.GetRow3(i).GetLength() for i in range(3)])
        turn = np.array([*q.GetImaginary(), q.GetReal()])
        return str(targets[0]) if targets else "", (p, turn / np.linalg.norm(turn))

    parent, on_parent = side(joint.GetBody0Rel(), joint.GetLocalPos0Attr(), joint.GetLocalRot0Attr())
    child, on_child = side(joint.GetBody1Rel(), joint.GetLocalPos1Attr(), joint.GetLocalRot1Attr())
    axis = np.array(AXES[str(joint.GetAxisAttr().Get() or "X")])
    unit = math.radians(1.0) if kind == "hinge" else 1.0
    low, high = joint.GetLowerLimitAttr().Get(), joint.GetUpperLimitAttr().Get()
    limits = None
    if low is not None and high is not None and math.isfinite(low) and math.isfinite(high) and low <= high:
        limits = float(low) * unit, float(high) * unit
    found = JointFrames(kind, parent, child, on_parent, on_child, axis, limits)
    if child:
        return found
    # jointed to the world the other way round: the body moves, against the axis
    return replace(found, parent=child, child=parent, on_parent=on_child, on_child=on_parent, axis=-axis)


# -- what is on the stage ----------------------------------------------------------------------------------------------


def has_api(prim: Usd.Prim, api: Any) -> bool:
    return prim.HasAPI(api)


def with_api(root: Usd.Prim, api: Any) -> list[str]:
    """The paths of `root` and the prims below it that have the schema `api`."""
    return [str(p.GetPath()) for p in Usd.PrimRange(root) if has_api(p, api)]


def scenes(stage: Usd.Stage) -> list[Usd.Prim]:
    """PhysX's: the world's, and any that a robot's model brought."""
    return [prim for prim in stage.Traverse() if prim.GetTypeName() == "PhysicsScene"]


def scene_steps(stage: Usd.Stage, dt: float) -> bool:
    """Whether PhysX, left to go by the scene on the stage, takes one step of just `dt` each time it is told that `dt` is
    over: a scene has a whole number of steps a second, which are counted in floats."""
    rates = [scene.GetAttribute("physxScene:timeStepsPerSecond").Get() for scene in scenes(stage)]
    if len(rates) != 1:
        return False
    one, over = np.float32(1.0), np.float32(dt)
    step = one / np.float32(rates[0])
    return bool(over == step and over * (one / step) >= one)


def world_matrix(cache: UsdGeom.XformCache, prim: Usd.Prim) -> np.ndarray:
    """From `prim`'s frame to the world, as rayscene.transform takes it."""
    return np.array(cache.GetLocalToWorldTransform(prim), dtype=float)


def body_matrix(cache: UsdGeom.XformCache, body: Usd.Prim) -> np.ndarray:
    """The same for a rigid body as PhysX has it: a pose, without the prim's scale (which is a box's size)."""
    return np.array(cache.GetLocalToWorldTransform(body).RemoveScaleShear(), dtype=float)


def world_pose(cache: UsdGeom.XformCache, prim: Usd.Prim) -> tuple[np.ndarray, np.ndarray]:
    """(position, quaternion xyzw) of `prim` as USD has it."""
    m = cache.GetLocalToWorldTransform(prim)
    q = m.RemoveScaleShear().ExtractRotationQuat()
    return np.array(m.ExtractTranslation()), np.array([*q.GetImaginary(), q.GetReal()])


def joint_position(joint: Usd.Prim) -> float:
    """Where a joint starts (rad or m), as the stage says: 0 where it does not."""
    for kind, unit in (("angular", math.radians(1.0)), ("linear", 1.0)):
        value = joint.GetAttribute(f"state:{kind}:physics:position").Get()
        if value is not None:
            return float(value) * unit
    return 0.0


def colliders(stage: Usd.Stage) -> list[tuple[Usd.Prim, Usd.Prim | None]]:
    """Every prim that collides, with the rigid body it is part of (None: it stands still)."""
    out: list[tuple[Usd.Prim, Usd.Prim | None]] = []
    for prim in Usd.PrimRange(stage.GetPseudoRoot(), Usd.TraverseInstanceProxies()):
        if not has_api(prim, UsdPhysics.CollisionAPI):
            continue
        enabled = prim.GetAttribute("physics:collisionEnabled")
        if enabled and enabled.Get() is False:
            continue
        body = prim
        while body.IsValid() and not has_api(body, UsdPhysics.RigidBodyAPI):
            body = body.GetParent()
        out.append((prim, body if body.IsValid() else None))
    return out


def triangles(prim: Usd.Prim) -> tuple[np.ndarray, np.ndarray] | None:
    """A collider as rayscene's (vertices, triangles) in its own frame; None: a type that has none here."""

    def number(name: str) -> float:
        return float(prim.GetAttribute(name).Get())

    def axis() -> str:
        return str(prim.GetAttribute("axis").Get())

    kind = prim.GetTypeName()
    if kind == "Cube":
        return rs.box((number("size") / 2.0,) * 3)
    if kind == "Sphere":
        return rs.sphere(number("radius"))
    if kind == "Capsule":
        return rs.capsule(number("radius"), number("height"), axis())
    if kind == "Cylinder":
        return rs.cylinder(number("radius"), number("height"), axis())
    if kind == "Cone":
        return rs.cone(number("radius"), number("height"), axis())
    if kind == "Plane":
        return rs.plane(axis())
    if kind == "Mesh":
        points, counts, indices = (
            prim.GetAttribute(name).Get() for name in ("points", "faceVertexCounts", "faceVertexIndices")
        )
        if points and counts and indices:
            return rs.mesh(np.asarray(points), list(counts), list(indices))
    return None
