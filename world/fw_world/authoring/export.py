"""A normalised mesh written for each backend: USD (Isaac), glTF (default), MJCF with OBJ parts (MuJoCo, Genesis).

Every output keeps the face colours: USD as one UsdPreviewSurface per colour, glTF as face colours, MJCF as one
visual geom per colour (MuJoCo gives a mesh geom one rgba).
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

from .constants import COLLISIONS as COLLISION_MODES
from .mesh import Y_TO_Z, Mesh, quantise_colors, srgb_to_linear

USD_MAX_COLORS = 32
MJCF_MAX_COLORS = 16


def write_usd(path: str | Path, mesh: Mesh) -> None:
    """A Z-up, metre USD stage: one mesh under /Asset (the default prim), a material per colour on a GeomSubset."""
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
    stage.GetRootLayer().Save()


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
    lines = [f"v {x:.6f} {y:.6f} {z:.6f}" for x, y, z in verts[used]]
    lines += [f"f {a + 1} {b + 1} {c + 1}" for a, b, c in remap[faces]]
    path.write_text("\n".join(lines) + "\n")


def _coacd_parts(mesh: Mesh, max_parts: int = 16) -> list[tuple[np.ndarray, np.ndarray]] | None:
    try:
        import coacd  # pyright: ignore[reportMissingImports]
    except ImportError:
        return None
    parts = coacd.run_coacd(coacd.Mesh(mesh.verts, mesh.faces), threshold=0.08, max_convex_hull=max_parts)
    return [(np.asarray(v, dtype=float), np.asarray(f, dtype=np.int64)) for v, f in parts]


def _add_collision_geoms(out: Path, mesh: Mesh, collision: str, asset_el: ET.Element, body_el: ET.Element) -> None:
    parts = _coacd_parts(mesh) if collision == "coacd" else None
    if collision == "box":
        sx, sy, sz = (float(x) for x in mesh.size)
        cz = float(mesh.lo[2]) + sz / 2
        ET.SubElement(
            body_el,
            "geom",
            {
                "name": "collision",
                "type": "box",
                "size": f"{sx / 2:.4f} {sy / 2:.4f} {sz / 2:.4f}",
                "pos": f"0 0 {cz:.4f}",
                "rgba": "1 0 0 0",
                "group": "3",
            },
        )
    elif parts:
        for i, (v, f) in enumerate(parts):
            fname = f"collision_{i}.obj"
            _write_obj(out / fname, v, f)
            ET.SubElement(asset_el, "mesh", {"name": f"collision_{i}", "file": fname, "inertia": "shell"})
            ET.SubElement(
                body_el,
                "geom",
                {"name": f"collision_{i}", "type": "mesh", "mesh": f"collision_{i}", "rgba": "1 0 0 0", "group": "3"},
            )
    elif collision in ("convex_hull", "coacd"):
        _write_obj(out / "collision.obj", mesh.verts, mesh.faces)
        ET.SubElement(asset_el, "mesh", {"name": "collision", "file": "collision.obj", "inertia": "shell"})
        ET.SubElement(
            body_el,
            "geom",
            {"name": "collision", "type": "mesh", "mesh": "collision", "rgba": "1 0 0 0", "group": "3"},
        )


def write_mjcf(out_dir: str | Path, mesh: Mesh, *, name: str, collision: str = "box") -> Path:
    """An MJCF model (model.xml) in out_dir: a visual mesh geom per colour (no contacts, no mass), and collision
    geoms: box (the bounding box), convex_hull (MuJoCo's hull of the whole mesh), coacd (convex parts, when the coacd
    module is there; the hull otherwise), none. Geoms sit in the worldbody, so attaching it to a body puts them on it."""
    if collision not in COLLISION_MODES:
        raise ValueError(f"collision must be one of {', '.join(COLLISION_MODES)}, got {collision!r}")
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.obj"):
        old.unlink()
    palette, idx = quantise_colors(mesh.face_rgb, MJCF_MAX_COLORS)
    # MuJoCo wants at least 4 vertices in a mesh: a colour on fewer (a lone triangle) joins the nearest other colour
    big = [i for i in range(len(palette)) if len(np.unique(mesh.faces[idx == i])) >= 4]
    if big:
        for i in range(len(palette)):
            if i not in big and np.any(idx == i):
                j = big[int(((palette[big] - palette[i]) ** 2).sum(axis=1).argmin())]
                idx = np.where(idx == i, j, idx)

    root = ET.Element("mujoco", {"model": name})
    ET.SubElement(root, "compiler", {"meshdir": ".", "angle": "radian"})
    asset_el = ET.SubElement(root, "asset")
    body_el = ET.SubElement(root, "worldbody")

    for i, rgb in enumerate(palette):
        faces = mesh.faces[idx == i]
        if not len(faces):
            continue
        fname = f"visual_{i}.obj"
        _write_obj(out / fname, mesh.verts, faces)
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
    _add_collision_geoms(out, mesh, collision, asset_el, body_el)
    ET.indent(root, space="  ")
    path = out / "model.xml"
    path.write_text(ET.tostring(root, encoding="unicode") + "\n")
    return path
