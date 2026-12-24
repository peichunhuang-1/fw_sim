"""The USD stage: world.yaml's objects as prims, and what on it collides. Only `pxr`, so it runs without Isaac Sim (but
for the conversion of a mesh file to USD, which is Isaac's)."""

from __future__ import annotations

import asyncio
import math
from pathlib import Path
from typing import Any

import numpy as np
from pxr import Gf, Usd, UsdGeom, UsdPhysics

from ... import rayscene as rs
from ...core.asset_cache import content_hash, default_cache_root

APPROXIMATION = {  # an object's `collision` -> PhysX's approximation of its meshes
    True: "convexDecomposition",
    "coacd": "convexDecomposition",
    "convex_decomposition": "convexDecomposition",
    "convex_hull": "convexHull",
    "trimesh": "none",
    "box": "boundingCube",
}
PLANE_THICKNESS = 0.01  # m: a `plane` object is a box this thin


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
    usd = file if file.suffix.lower() in (".usd", ".usda", ".usdc") else _to_usd(file)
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
    return prim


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
    if not spec.get("static", True):
        UsdPhysics.RigidBodyAPI.Apply(prim)
        if spec.get("mass") is not None:
            UsdPhysics.MassAPI.Apply(prim).CreateMassAttr(spec["mass"])


# -- what is on the stage ----------------------------------------------------------------------------------------------


def has_api(prim: Usd.Prim, api: Any) -> bool:
    return prim.HasAPI(api)


def with_api(root: Usd.Prim, api: Any) -> list[str]:
    """The paths of `root` and the prims below it that have the schema `api`."""
    return [str(p.GetPath()) for p in Usd.PrimRange(root) if has_api(p, api)]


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
