"""A normalised mesh written for each backend: USD (Isaac), glTF (default), MJCF with OBJ parts (MuJoCo, Genesis).

Every output keeps the face colours: USD as one UsdPreviewSurface per colour, glTF as face colours, MJCF as one
visual geom per colour (MuJoCo gives a mesh geom one rgba). USD and MJCF have what it collides as too (solids.py), the
same in both.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np

from .mesh import Y_TO_Z, Mesh, quantise_colors, srgb_to_linear
from .solids import Solid

USD_MAX_COLORS = 32
MJCF_MAX_COLORS = 16
NO_AREA = 1e-13  # m^2: the smallest triangle with corners on whole micrometres has five times that


def write_usd(path: str | Path, mesh: Mesh, solids: Sequence[Solid] = ()) -> None:
    """A Z-up, metre USD stage: one mesh under /Asset (the default prim), a material per colour on a GeomSubset, and
    `solids` as the shapes that collide, which are not drawn."""
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdShade, Vt  # pyright: ignore[reportMissingImports]

    path = Path(path)
    if path.exists():
        path.unlink()
    stage = Usd.Stage.CreateNew(str(path))
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.z)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    root = UsdGeom.Xform.Define(stage, "/Asset")
    stage.SetDefaultPrim(root.GetPrim())
    m = UsdGeom.Mesh.Define(stage, "/Asset/mesh")
    pts = mesh.verts.astype(np.float32)
    m.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(pts))
    m.CreateFaceVertexCountsAttr(Vt.IntArray([3] * len(mesh.faces)))
    m.CreateFaceVertexIndicesAttr(Vt.IntArray(mesh.faces.reshape(-1).astype(int).tolist()))
    m.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)
    m.CreateDoubleSidedAttr(True)
    m.CreateExtentAttr([Gf.Vec3f(*map(float, pts.min(axis=0))), Gf.Vec3f(*map(float, pts.max(axis=0)))])
    palette, idx = quantise_colors(mesh.face_rgb, USD_MAX_COLORS)
    pv = m.CreateDisplayColorPrimvar(UsdGeom.Tokens.uniform)
    pv.Set(Vt.Vec3fArray.FromNumpy(srgb_to_linear(palette[idx]).astype(np.float32)))
    UsdShade.MaterialBindingAPI.Apply(m.GetPrim())
    for i, rgb in enumerate(palette):
        faces = np.nonzero(idx == i)[0]
        if not len(faces):
            continue
        mpath = f"/Asset/Looks/m{i}"
        mat = UsdShade.Material.Define(stage, mpath)
        sh = UsdShade.Shader.Define(stage, mpath + "/shader")
        sh.CreateIdAttr("UsdPreviewSurface")
        sh.CreateInput("diffuseColor", Sdf.ValueTypeNames.Color3f).Set(Gf.Vec3f(*map(float, srgb_to_linear(rgb))))
        sh.CreateInput("roughness", Sdf.ValueTypeNames.Float).Set(0.75)
        sh.CreateInput("metallic", Sdf.ValueTypeNames.Float).Set(0.0)
        mat.CreateSurfaceOutput().ConnectToSource(sh.ConnectableAPI(), "surface")
        sub = UsdGeom.Subset.CreateGeomSubset(
            m, f"c{i}", UsdGeom.Tokens.face, Vt.IntArray(faces.tolist()), UsdShade.Tokens.materialBind
        )
        UsdShade.MaterialBindingAPI.Apply(sub.GetPrim()).Bind(mat)
    if solids:
        UsdGeom.Scope.Define(stage, "/Asset/collision")
    for i, solid in enumerate(solids):
        _add_usd_solid(stage, f"/Asset/collision/{solid.kind}_{i}", solid)
    stage.GetRootLayer().Save()


def _add_usd_solid(stage: Any, path: str, solid: Solid) -> None:
    from pxr import Gf, Usd, UsdGeom, UsdPhysics, Vt  # pyright: ignore[reportMissingImports]

    if solid.kind == "hull":
        shape = UsdGeom.Mesh.Define(stage, path)
        shape.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(solid.points.astype(np.float32)))
        shape.CreateFaceVertexCountsAttr(Vt.IntArray([3] * len(solid.faces)))
        shape.CreateFaceVertexIndicesAttr(Vt.IntArray(solid.faces.reshape(-1).tolist()))
        shape.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)
        UsdPhysics.MeshCollisionAPI.Apply(shape.GetPrim()).CreateApproximationAttr("convexHull")
    elif solid.kind == "box":
        shape = UsdGeom.Cube.Define(stage, path)
        shape.CreateSizeAttr(2.0)
    elif solid.kind == "sphere":
        shape = UsdGeom.Sphere.Define(stage, path)
        shape.CreateRadiusAttr(solid.size[0])
    else:
        shape = (UsdGeom.Cylinder if solid.kind == "cylinder" else UsdGeom.Capsule).Define(stage, path)
        shape.CreateRadiusAttr(solid.size[0])
        shape.CreateHeightAttr(2 * solid.size[1])
        shape.CreateAxisAttr("Z")
    if solid.kind != "hull":
        x, y, z, w = solid.quat.tolist()
        shape.AddTranslateOp().Set(Gf.Vec3d(*solid.place[3, :3].tolist()))
        shape.AddOrientOp().Set(Gf.Quatf(w, x, y, z))
    if solid.kind == "box":
        shape.AddScaleOp().Set(Gf.Vec3f(*solid.size))
    shape.CreateExtentAttr(UsdGeom.Boundable.ComputeExtentFromPlugins(shape, Usd.TimeCode.Default()))
    shape.CreatePurposeAttr(UsdGeom.Tokens.guide)
    UsdPhysics.CollisionAPI.Apply(shape.GetPrim())


def write_glb(path: str | Path, mesh: Mesh) -> None:
    """A standard glTF binary (Y up, metres, front along +Z, as glTF wants), with face colours (linear, as glTF wants)."""
    import trimesh  # pyright: ignore[reportMissingImports]

    v = mesh.verts @ Y_TO_Z  # inverse of Y_TO_Z (a rotation): Z-up back to glTF's Y-up
    rgba = np.hstack([srgb_to_linear(np.clip(mesh.face_rgb, 0, 1)), np.ones((len(mesh.faces), 1))])
    tm = trimesh.Trimesh(v, mesh.faces, face_colors=(rgba * 255).round().astype(np.uint8), process=False)
    glb = tm.export(file_type="glb")
    if not isinstance(glb, bytes):
        raise TypeError(f"trimesh exported {type(glb).__name__} for a glb, not bytes")
    Path(path).write_bytes(glb)


def _write_obj(path: Path, verts: np.ndarray, faces: np.ndarray) -> None:
    used = np.unique(faces)
    remap = np.full(len(verts), -1, dtype=np.int64)
    remap[used] = np.arange(len(used))
    corners = verts[np.resize(used, max(len(used), 4))]  # MuJoCo wants four, of a lone triangle too: the first again
    lines = [f"v {x:.6f} {y:.6f} {z:.6f}" for x, y, z in corners]
    lines += [f"f {a + 1} {b + 1} {c + 1}" for a, b, c in remap[faces]]
    path.write_text("\n".join(lines) + "\n")


def _numbers(values: Any) -> str:
    """As MJCF has them, to a hundredth of a millimetre and with no minus before a nothing."""
    return " ".join(str(round(float(x), 5) + 0.0) for x in values)


def _add_mjcf_solid(out: Path, name: str, solid: Solid, asset_el: ET.Element, body_el: ET.Element) -> None:
    geom = {"name": name, "type": "mesh" if solid.kind == "hull" else solid.kind}
    if solid.kind == "hull":
        _write_obj(out / f"{name}.obj", solid.points, solid.faces)
        ET.SubElement(asset_el, "mesh", {"name": name, "file": f"{name}.obj"})
        geom["mesh"] = name
    else:
        geom |= {"size": _numbers(solid.size), "pos": _numbers(solid.place[3, :3])}
        if not np.array_equal(solid.place[:3, :3], np.eye(3)):
            x, y, z, w = solid.quat
            geom["quat"] = " ".join(f"{v:.9g}" for v in (w, x, y, z))
    ET.SubElement(body_el, "geom", {**geom, "rgba": "1 0 0 0", "group": "3"})


def write_mjcf(out_dir: str | Path, mesh: Mesh, *, name: str, solids: Sequence[Solid] = ()) -> Path:
    """An MJCF model (model.xml) in out_dir: a visual mesh geom per colour (no contacts, no mass), and `solids` as the geoms
    that collide. Geoms sit in the worldbody, so attaching it to a body puts them on it."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.obj"):
        old.unlink()
    palette, idx = quantise_colors(mesh.face_rgb, MJCF_MAX_COLORS)
    # what has no area is not to be seen, and MuJoCo makes no mesh of it: as it reads the numbers of _write_obj
    a, b, c = mesh.verts.round(6).astype(np.float32).astype(float)[mesh.faces].transpose(1, 0, 2)
    areas = np.bincount(idx, np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2, minlength=len(palette))

    root = ET.Element("mujoco", {"model": name})
    ET.SubElement(root, "compiler", {"meshdir": ".", "angle": "radian"})
    asset_el = ET.SubElement(root, "asset")
    body_el = ET.SubElement(root, "worldbody")

    for i, rgb in enumerate(palette):
        if areas[i] < NO_AREA:
            continue
        fname = f"visual_{i}.obj"
        _write_obj(out / fname, mesh.verts, mesh.faces[idx == i])
        ET.SubElement(asset_el, "mesh", {"name": f"visual_{i}", "file": fname, "inertia": "shell"})
        r, g, b = (float(x) for x in rgb)
        ET.SubElement(
            body_el,
            "geom",
            {
                "name": f"visual_{i}",
                "type": "mesh",
                "mesh": f"visual_{i}",
                "rgba": f"{r:.3f} {g:.3f} {b:.3f} 1",
                "contype": "0",
                "conaffinity": "0",
                "group": "1",
                "density": "0",
            },
        )
    for i, solid in enumerate(solids):
        _add_mjcf_solid(out, f"collision_{i}", solid, asset_el, body_el)
    ET.indent(root, space="  ")
    path = out / "model.xml"
    path.write_text(ET.tostring(root, encoding="unicode") + "\n")
    return path
