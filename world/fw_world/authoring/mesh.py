"""A model as one triangle mesh with a colour per face, and its normalisation to fw_sim's asset conventions.

Conventions (spec/conventions.md): Z up, metres, base at z = 0, centred in x/y, front facing -Y.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import numpy as np

from .constants import DEFAULT_RGB, FRONTS, QUANTISE_STEPS

MESH_SUFFIXES = (".glb", ".gltf", ".obj", ".stl", ".ply", ".usd", ".usda", ".usdc")
# yaw (degrees about +Z) that turns a model whose front faces <key> (after the up conversion) to face -Y
FRONT_TO_YAW = {"-Y": 0.0, "+X": -90.0, "+Y": 180.0, "-X": 90.0}
# glTF is Y-up with its front along +Z: x -> x, y -> z, z -> -y brings it to Z-up with the front along -Y
Y_TO_Z = np.array([[1.0, 0.0, 0.0], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]])


@dataclass
class Mesh:
    verts: np.ndarray  # (n, 3) float
    faces: np.ndarray  # (m, 3) int
    face_rgb: np.ndarray  # (m, 3) sRGB in [0, 1]
    plain: np.ndarray | None = None  # (m,) bool: those that the file gives no colour, grey here; None: it gives all one

    @property
    def lo(self) -> np.ndarray:
        return self.verts.min(axis=0)

    @property
    def hi(self) -> np.ndarray:
        return self.verts.max(axis=0)

    @property
    def size(self) -> np.ndarray:
        return self.hi - self.lo

    def painted(self, rgb: Any) -> Mesh:
        """The same as a world's `color` makes it: that is for what the file gives no colour, as in the simulators."""
        if self.plain is None:
            return self
        return replace(self, face_rgb=np.where(self.plain[:, None], np.asarray(rgb, dtype=float), self.face_rgb))


@dataclass
class SourceInfo:
    """What the file says about itself: its up axis and metres per unit, when it says (glTF: Y and 1, by its spec), and
    the joints its parts move on, which one mesh does not have."""

    up: str | None
    meters_per_unit: float | None
    joints: list[str] = field(default_factory=list)


def srgb_to_linear(c: Any) -> np.ndarray:
    c = np.asarray(c, dtype=float)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c: Any) -> np.ndarray:
    c = np.clip(np.asarray(c, dtype=float), 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


# ---------------------------------------------------------------------------------------------------------- loading


def _loaded(verts: list[np.ndarray], faces: list[np.ndarray], rgb: list[np.ndarray]) -> Mesh:
    """The meshes of a file as one, whose faces have nan for a colour where the file gives none."""
    colors = np.vstack(rgb).astype(float)
    plain = np.isnan(colors[:, 0])
    colors[plain] = DEFAULT_RGB
    return Mesh(np.vstack(verts).astype(float), np.vstack(faces).astype(np.int64), colors, plain)


def _trimesh_face_colors(mesh: Any, linear: bool) -> np.ndarray:
    """sRGB face colours in [0, 1]: a texture sampled at each face's mean uv (times its base colour), or the material
    or vertex/face colours; nan when there is none. `linear`: the file has all but its pictures so, as glTF does."""
    from trimesh.visual.color import ColorVisuals  # pyright: ignore[reportMissingImports]
    from trimesh.visual.texture import TextureVisuals  # pyright: ignore[reportMissingImports]

    n = len(mesh.faces)
    v = mesh.visual
    if isinstance(v, TextureVisuals) and v.material is not None:
        mat = v.material
        factor = getattr(mat, "baseColorFactor", None)
        if factor is None:
            diffuse = getattr(mat, "diffuse", None)
            factor = diffuse if diffuse is not None else [255, 255, 255, 255]
        factor = np.asarray(factor, dtype=float)
        if factor.max() > 1.0:
            factor = factor / 255.0
        if linear:
            factor = linear_to_srgb(factor)
        tex = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
        if tex is not None and v.uv is not None and len(v.uv) == len(mesh.vertices):
            img = np.asarray(tex.convert("RGB"), dtype=float) / 255.0
            h, w = img.shape[:2]
            uv = v.uv[mesh.faces].mean(axis=1)
            uv = uv - np.floor(uv)  # repeat
            px = np.clip((uv[:, 0] * w).astype(int), 0, w - 1)
            py = np.clip(((1.0 - uv[:, 1]) * h).astype(int), 0, h - 1)
            return img[py, px] * factor[:3]
        return np.tile(factor[:3], (n, 1))
    if isinstance(v, ColorVisuals) and v.kind is not None:
        rgb = np.asarray(v.face_colors[:, :3], dtype=float) / 255.0
        return linear_to_srgb(rgb) if linear else rgb
    return np.full((n, 3), np.nan)


def _load_trimesh(path: Path) -> Mesh:
    import trimesh  # pyright: ignore[reportMissingImports]

    # always a scene: a mesh is one with a single node; a point cloud or a 2-D path (trimesh.load gives those as they
    # are, with no graph) is one with no triangles, said below
    scene = trimesh.load_scene(str(path))
    verts, faces, cols, off = [], [], [], 0
    for node in scene.graph.nodes_geometry:
        tf, gname = scene.graph[node]
        g = scene.geometry[gname]
        if not isinstance(g, trimesh.Trimesh) or len(g.faces) == 0:
            continue
        verts.append(trimesh.transform_points(g.vertices, tf))
        faces.append(g.faces + off)
        cols.append(_trimesh_face_colors(g, linear=path.suffix.lower() in (".glb", ".gltf")))
        off += len(g.vertices)
    if not verts:
        raise ValueError(f"{path}: no triangles in it")
    return _loaded(verts, faces, cols)


def _usd_face_colors(prim: Any, n_faces: int) -> np.ndarray:
    """A USD mesh's sRGB face colours: GeomSubsets bound to UsdPreviewSurface materials, else displayColor, else nan."""
    from pxr import Usd, UsdGeom, UsdShade  # pyright: ignore[reportMissingImports]

    def material_rgb(p: Any) -> np.ndarray | None:
        mat, _ = UsdShade.MaterialBindingAPI(p).ComputeBoundMaterial()
        if not mat:
            return None
        for child in Usd.PrimRange(mat.GetPrim()):
            sh = UsdShade.Shader(child)
            inp = sh.GetInput("diffuseColor") if sh else None
            if inp and inp.Get() is not None:
                return linear_to_srgb(np.asarray(inp.Get(), dtype=float))
        return None

    out = np.full((n_faces, 3), np.nan)
    pv = UsdGeom.PrimvarsAPI(prim).GetPrimvar("displayColor")
    if pv and pv.HasValue():
        vals = np.asarray(pv.Get(), dtype=float)
        interp = pv.GetInterpolation()
        if len(vals) and interp == UsdGeom.Tokens.constant:
            out[:] = linear_to_srgb(vals[0])
        elif interp == UsdGeom.Tokens.uniform and len(vals) == n_faces:
            out = linear_to_srgb(vals)
    whole = material_rgb(prim)
    if whole is not None:
        out[:] = whole
    for sub in UsdGeom.Subset.GetAllGeomSubsets(UsdGeom.Imageable(prim)):
        rgb = material_rgb(sub.GetPrim())
        idx = np.asarray(sub.GetIndicesAttr().Get() or [], dtype=int)
        if rgb is not None and len(idx):
            out[idx[idx < n_faces]] = rgb
    return out


def _load_usd(path: Path) -> tuple[Mesh, SourceInfo]:
    from pxr import Usd, UsdGeom, UsdPhysics  # pyright: ignore[reportMissingImports]

    stage = Usd.Stage.Open(str(path))
    if stage is None:
        raise ValueError(f"{path}: not a USD stage")
    verts, faces, cols, off = [], [], [], 0
    joints: list[str] = []
    cache = UsdGeom.XformCache()
    for prim in stage.Traverse():
        if prim.IsA(UsdPhysics.Joint) and not prim.IsA(UsdPhysics.FixedJoint):  # pyright: ignore[reportCallIssue, reportArgumentType]
            joints.append(prim.GetName())
        if not prim.IsA(UsdGeom.Mesh):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
            continue
        m = UsdGeom.Mesh(prim)
        pts = np.asarray(m.GetPointsAttr().Get() or [], dtype=float)
        counts = list(m.GetFaceVertexCountsAttr().Get() or [])
        idx = list(m.GetFaceVertexIndicesAttr().Get() or [])
        if not len(pts) or not counts:
            continue
        xf = np.asarray(cache.GetLocalToWorldTransform(prim), dtype=float)  # row-vector convention
        p = np.hstack([pts, np.ones((len(pts), 1))]) @ xf
        poly_rgb = _usd_face_colors(prim, len(counts))
        tris, tri_rgb, k = [], [], 0
        for fi, c in enumerate(counts):
            poly = idx[k : k + c]
            k += c
            for j in range(1, c - 1):  # fan
                tris.append((poly[0], poly[j], poly[j + 1]))
                tri_rgb.append(poly_rgb[fi])
        verts.append(p[:, :3])
        faces.append(np.asarray(tris, dtype=np.int64) + off)
        cols.append(np.asarray(tri_rgb, dtype=float))
        off += len(p)
    if not verts:
        raise ValueError(f"{path}: no meshes in it")
    up = str(UsdGeom.GetStageUpAxis(stage))
    mpu = float(UsdGeom.GetStageMetersPerUnit(stage))
    return _loaded(verts, faces, cols), SourceInfo(up, mpu, joints)


def load(path: str | Path) -> tuple[Mesh, SourceInfo]:
    """A model file as one mesh in its own axes and units, and what the file says about them."""
    p = Path(path)
    suffix = p.suffix.lower()
    if suffix not in MESH_SUFFIXES:
        raise ValueError(f"{p}: unsupported model format '{suffix}' (supported: {', '.join(MESH_SUFFIXES)})")
    if suffix in (".usd", ".usda", ".usdc"):
        return _load_usd(p)
    mesh = _load_trimesh(p)
    if suffix in (".glb", ".gltf"):
        return mesh, SourceInfo("Y", 1.0)  # glTF 2.0: Y up, metres
    return mesh, SourceInfo(None, None)  # OBJ / STL / PLY say nothing


def guess_up(mesh: Mesh, info: SourceInfo) -> str:
    """The file's up axis when it says, else a guess: Y up when the mesh is much taller in y than in z (most OBJ
    exporters write Y up), Z otherwise."""
    if info.up in ("Y", "Z"):
        return info.up
    sx, sy, sz = mesh.size
    return "Y" if sy > 1.5 * sz and sy >= 0.5 * sx else "Z"


def guess_unit(mesh: Mesh, info: SourceInfo) -> tuple[float, str]:
    """Metres per unit, and why: the file's own, else a guess from its size (a model several hundred units tall is
    likely in cm or mm)."""
    if info.meters_per_unit:
        return info.meters_per_unit, "from the file"
    biggest = float(mesh.size.max())
    if biggest > 2000:
        return 0.001, f"guessed millimetres (largest side {biggest:.0f} units)"
    if biggest > 200:
        return 0.01, f"guessed centimetres (largest side {biggest:.0f} units)"
    return 1.0, "assumed metres"


# ---------------------------------------------------------------------------------------------------- normalising


def rot_z(deg: float) -> np.ndarray:
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]])


def parse_scale_to(spec: str | dict[str, float] | None) -> dict[str, float] | None:
    """`height=2.1` (or width / depth / max; several, comma-separated, take the smallest scale) as a dict."""
    if spec is None or spec == "":
        return None
    if isinstance(spec, dict):
        items = spec.items()
    else:
        items = []
        for part in str(spec).split(","):
            if "=" not in part:
                raise ValueError(f"--scale-to wants <side>=<metres> (height, width, depth or max), got {part!r}")
            k, v = part.split("=", 1)
            items.append((k.strip(), v.strip()))
    out: dict[str, float] = {}
    for k, v in items:
        if k not in ("height", "width", "depth", "max"):
            raise ValueError(f"--scale-to: {k!r} is not height, width, depth or max")
        f = float(v)
        if not f > 0:
            raise ValueError(f"--scale-to: {k} must be above 0 m, got {v!r}")
        out[k] = f
    return out


def normalise(
    mesh: Mesh,
    *,
    up: str,
    unit: float = 1.0,
    scale: float | None = None,
    scale_to: dict[str, float] | None = None,
    front: str = "-Y",
) -> tuple[Mesh, float]:
    """The mesh in fw_sim's conventions: Z up, metres, its front to -Y, base at z = 0, centred in x/y.

    unit: metres per file unit. scale: a factor on top. scale_to: sizes it instead (height = z, width = x, depth = y,
    max = the largest side, after turning; several: the smallest factor, so it fits all). front: where the front
    faces once Z is up. Returns the mesh and the overall factor applied to file units."""
    if up not in ("Y", "Z"):
        raise ValueError(f"up must be Y or Z, got {up!r}")
    if front not in FRONTS:
        raise ValueError(f"front must be one of {', '.join(FRONTS)}, got {front!r}")
    r = rot_z(FRONT_TO_YAW[front]) @ (Y_TO_Z if up == "Y" else np.eye(3))
    p = mesh.verts @ r.T * unit
    factor = unit
    if scale_to:
        size = p.max(axis=0) - p.min(axis=0)
        sides = {"width": size[0], "depth": size[1], "height": size[2], "max": size.max()}
        ratios = [v / sides[k] for k, v in scale_to.items() if sides[k] > 0]
        if not ratios:
            raise ValueError(f"cannot apply scale_to={scale_to!r}: requested axis has zero extent")
        f = min(ratios)
        p = p * f
        factor *= f
    elif scale is not None:
        if scale <= 0:
            raise ValueError(f"scale must be above 0, got {scale!r}")
        p = p * scale
        factor *= scale
    lo, hi = p.min(axis=0), p.max(axis=0)
    p = p - np.array([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]])
    faces = mesh.faces
    if np.linalg.det(r) < 0:  # never with these rotations; kept so a mirror would keep outward normals
        faces = faces[:, ::-1]
    return replace(mesh, verts=p, faces=faces), factor


def quantise_colors(rgb: np.ndarray, max_colors: int) -> tuple[np.ndarray, np.ndarray]:
    """At most max_colors distinct colours: (palette (k, 3), index per face). The most-used colours (on a 1/32 grid)
    are kept; every other face takes the nearest of them."""
    q = np.round(np.clip(rgb, 0, 1) * QUANTISE_STEPS) / QUANTISE_STEPS
    keys, inv, counts = np.unique(q, axis=0, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    if len(keys) <= max_colors:
        return keys, inv
    keep = np.argsort(-counts)[:max_colors]
    palette = keys[keep]
    d = ((keys[:, None, :] - palette[None, :, :]) ** 2).sum(axis=2)
    remap = d.argmin(axis=1)
    return palette, remap[inv]


def bbox_list(mesh: Mesh) -> list[float]:
    return [round(float(x), 3) for x in mesh.size]


def up_surfaces(mesh: Mesh) -> list[tuple[float, float]]:
    """Its upward-facing flat areas: [(height m, area m²)], by height (mm steps)."""
    t = mesh.verts[mesh.faces]
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    nl = np.linalg.norm(n, axis=1)
    up = (nl > 1e-12) & (n[:, 2] / np.maximum(nl, 1e-12) > 0.95)
    if not up.any():
        return []
    z = np.round(t[up][:, :, 2].mean(axis=1), 3)
    area = nl[up] / 2
    return [(float(h), float(area[z == h].sum())) for h in np.unique(z)]


def ground_surface(mesh: Mesh) -> float:
    """A flat ground piece's walking surface: the height of its largest upward area (a road's asphalt, not its
    kerbs); its top when it has none."""
    s = up_surfaces(mesh)
    return max(s, key=lambda x: x[1])[0] if s else float(mesh.hi[2])


def top_surface(mesh: Mesh) -> float:
    """Where things stand on it: the highest upward area covering at least a quarter of its footprint (a table's top,
    not a lamp on it); its top when it has none."""
    sx, sy, _ = mesh.size
    big = [h for h, a in up_surfaces(mesh) if a >= 0.25 * sx * sy]
    return max(big) if big else float(mesh.hi[2])
