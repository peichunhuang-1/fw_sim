"""Isaac Sim USD stage object builder, pose updater, and physics inspector extracted from `main.py`."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from .core.asset_cache import content_hash, default_cache_root

BOXES_ROOT = "/World/fw_sim_boxes"

_COLLISION_APPROX_MAP: dict[Any, str] = {
    True: "convexDecomposition",
    "coacd": "convexDecomposition",
    "convex_decomposition": "convexDecomposition",
    "convex_hull": "convexHull",
    "trimesh": "none",
    "box": "boundingCube",
}


def _apply_xform(prim: Any, pos: list[float], euler: list[float], scale: list[float]) -> None:
    from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

    xf = UsdGeom.XformCommonAPI(prim)
    xf.SetTranslate(Gf.Vec3d(*pos))
    if any(euler):
        xf.SetRotate(Gf.Vec3f(*euler))
    if scale != [1.0, 1.0, 1.0]:
        xf.SetScale(Gf.Vec3f(*scale))


def _define_file_prim(stage: Any, prim_path: str, spec: dict[str, Any]) -> Any:
    from pxr import Gf, Usd, UsdGeom  # pyright: ignore[reportMissingImports]

    src = Path(spec["file"])
    usd_path = str(src)
    if src.suffix.lower() not in (".usd", ".usda", ".usdc"):
        key = content_hash(src, "isaac_usd")
        out_usd = default_cache_root() / "isaac" / key / f"{src.stem}.usd"
        if not out_usd.exists():
            out_usd.parent.mkdir(parents=True, exist_ok=True)
            import omni.kit.asset_converter as asset_converter  # pyright: ignore[reportMissingImports]

            ctx = asset_converter.AssetConverterContext()
            ctx.ignore_animations = True
            ctx.use_meter_as_world_unit = True  # metres, as the world; else centimetres (a 100x model)
            task = asset_converter.get_instance().create_converter_task(str(src), str(out_usd), None, ctx)
            asyncio.get_event_loop().run_until_complete(task.wait_until_finished())
        usd_path = str(out_usd)

    xform = UsdGeom.Xform.Define(stage, prim_path)
    prim = xform.GetPrim()
    # The model sits under its own Xform, turned and scaled to Z-up and metres when its file is not
    model = UsdGeom.Xform.Define(stage, f"{prim_path}/model")
    model.GetPrim().GetReferences().AddReference(usd_path)
    ref_stage = Usd.Stage.Open(usd_path)
    if ref_stage is not None:
        if UsdGeom.GetStageUpAxis(ref_stage) == UsdGeom.Tokens.y:
            model.AddRotateXOp().Set(90.0)
        mpu = UsdGeom.GetStageMetersPerUnit(ref_stage)
        if mpu and abs(mpu - 1.0) > 1e-9:
            model.AddScaleOp().Set(Gf.Vec3f(mpu, mpu, mpu))
    return prim


def _define_leaf_prim(
    stage: Any,
    prim_path: str,
    spec: dict[str, Any],
    pos: list[float],
    euler: list[float],
    scale: list[float],
) -> Any:
    from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

    if "box" in spec:
        bx, by, bz = (float(x) for x in spec["box"])
        cube = UsdGeom.Cube.Define(stage, prim_path)
        cube.CreateSizeAttr(1.0)
        prim = cube.GetPrim()
        _apply_xform(prim, pos, euler, [bx * scale[0], by * scale[1], bz * scale[2]])
        return prim
    if "cylinder" in spec:
        cyl = UsdGeom.Cylinder.Define(stage, prim_path)
        cyl.CreateRadiusAttr(float(spec["cylinder"]["radius"]))
        cyl.CreateHeightAttr(float(spec["cylinder"]["height"]))
        cyl.CreateAxisAttr("Z")
        prim = cyl.GetPrim()
        _apply_xform(prim, pos, euler, scale)
        return prim
    if "sphere" in spec:
        sph = UsdGeom.Sphere.Define(stage, prim_path)
        sph.CreateRadiusAttr(float(spec["sphere"]["radius"]))
        prim = sph.GetPrim()
        _apply_xform(prim, pos, [0.0, 0.0, 0.0], scale)
        return prim
    if "plane" in spec:
        px, py = (float(x) for x in spec["plane"])
        cube = UsdGeom.Cube.Define(stage, prim_path)
        cube.CreateSizeAttr(1.0)
        prim = cube.GetPrim()
        _apply_xform(prim, pos, euler, [px * scale[0], py * scale[1], 0.01])
        return prim
    if "file" in spec:
        prim = _define_file_prim(stage, prim_path, spec)
        _apply_xform(prim, pos, euler, scale)
        return prim
    raise ValueError(f"unsupported object spec at {prim_path}")


def _apply_physics_and_color(prim: Any, spec: dict[str, Any]) -> None:
    from pxr import Gf, Usd, UsdGeom, UsdPhysics  # pyright: ignore[reportMissingImports]

    if spec.get("color"):
        c = spec["color"]
        UsdGeom.Gprim(prim).CreateDisplayColorAttr([Gf.Vec3f(float(c[0]), float(c[1]), float(c[2]))])

    collision = spec.get("collision", "coacd")
    if collision not in (False, "none"):
        if "file" in spec:
            approx = _COLLISION_APPROX_MAP.get(collision, "convexDecomposition")
            for sub in Usd.PrimRange(prim):
                if sub.IsA(UsdGeom.Mesh):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                    UsdPhysics.CollisionAPI.Apply(sub)
                    UsdPhysics.MeshCollisionAPI.Apply(sub).CreateApproximationAttr(approx)
        else:
            UsdPhysics.CollisionAPI.Apply(prim)

    if not bool(spec.get("static", True)):
        UsdPhysics.RigidBodyAPI.Apply(prim)
        if spec.get("mass") is not None:
            UsdPhysics.MassAPI.Apply(prim).CreateMassAttr(float(spec["mass"]))


def build_usd_object(stage: Any, prim_path: str, spec: dict[str, Any]) -> Any:
    """Recursively populate a USD prim for a v1/v2 object spec (box, cylinder, sphere, plane, file, group)."""
    from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

    pos = [float(x) for x in spec["position"]]
    rot = spec.get("rotation")
    euler = [float(x) for x in rot] if rot is not None else [0.0, 0.0, float(spec.get("yaw", 0.0))]
    scale = [float(x) for x in spec.get("scale", [1.0, 1.0, 1.0])]

    if "group" in spec:
        xform = UsdGeom.Xform.Define(stage, prim_path)
        _apply_xform(xform.GetPrim(), pos, euler, scale)
        for child_name, child_spec in spec["group"].items():
            build_usd_object(stage, f"{prim_path}/{child_name}", child_spec)
        return xform.GetPrim()

    prim = _define_leaf_prim(stage, prim_path, spec, pos, euler, scale)
    _apply_physics_and_color(prim, spec)
    return prim


def set_prim_pose(
    stage: Any,
    prim_path: str,
    position: list[float],
    yaw: float | None = None,
    rotation: list[float] | None = None,
) -> tuple[list[float], list[float] | None, float | None]:
    from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

    prim = stage.GetPrimAtPath(prim_path)
    pos = [float(x) for x in position]
    xf = UsdGeom.XformCommonAPI(prim)
    xf.SetTranslate(Gf.Vec3d(*pos))
    rot_out: list[float] | None = None
    yaw_out: float | None = None
    if rotation is not None:
        rot_out = [float(x) for x in rotation]
        xf.SetRotate(Gf.Vec3f(*rot_out))
    elif yaw is not None:
        yaw_out = float(yaw)
        xf.SetRotate(Gf.Vec3f(0.0, 0.0, yaw_out))
    return pos, rot_out, yaw_out


def prim_world_pose(stage: Any, path: str) -> dict[str, Any]:
    from pxr import Usd, UsdGeom  # pyright: ignore[reportMissingImports]

    prim = stage.GetPrimAtPath(path)
    if not prim or not prim.IsValid():
        raise ValueError(f"no prim at {path}")
    m = UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(Usd.TimeCode.Default())
    # types-usd gives a Gf.Vec3d's items as lists: they are floats
    t = m.ExtractTranslation()
    return {"path": path, "position": [round(float(c), 4) for c in t]}  # pyright: ignore[reportArgumentType]


def inspect_instance_physics(stage: Any, inst: Any, sim: Any) -> dict[str, Any]:
    from isaacsim.core.experimental.prims import RigidPrim  # pyright: ignore[reportMissingImports]
    from pxr import Usd, UsdPhysics  # pyright: ignore[reportMissingImports]

    scenes = [str(p.GetPath()) for p in stage.Traverse() if p.IsA(UsdPhysics.Scene)]
    root = stage.GetPrimAtPath(inst.prim)
    art = [str(p.GetPath()) for p in Usd.PrimRange(root) if p.HasAPI(UsdPhysics.ArticulationRootAPI)]  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
    bodies = [str(p.GetPath()) for p in Usd.PrimRange(root) if p.HasAPI(UsdPhysics.RigidBodyAPI)]  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
    out: dict[str, Any] = {
        "scenes": scenes,
        "articulation_roots": art,
        "rigid_bodies": len(bodies),
        "first_bodies": bodies[:3],
        "physics_sim_view": str(type(sim.get_physics_sim_view())) if hasattr(sim, "get_physics_sim_view") else None,
        "physics": {},
    }
    for path in bodies:
        key = path.rsplit("/", 1)[-1]
        try:
            pos, _ = RigidPrim(path).get_world_poses()
            arr = pos.numpy() if hasattr(pos, "numpy") else pos
            out["physics"][key] = [round(float(x), 4) for x in arr[0]]
        except Exception as e:
            out["physics"][key] = f"{type(e).__name__}: {e}"
    return out
