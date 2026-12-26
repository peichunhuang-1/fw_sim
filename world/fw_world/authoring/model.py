"""What is in a model file: its shapes, the rigid bodies that they are of, and the joints between these. Every kind of file
has a reader that makes a `Model` of it, in the file's own axes and units, and all that an import does goes on from there:
with the whole of it as one mesh (`load`), or with the parts that move (mechanism.py).
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import numpy as np

from .. import rayscene as rs
from .constants import DEFAULT_RGB
from .mesh import Mesh, SourceInfo, joined, linear_to_srgb
from .solids import Solid

MESH_SUFFIXES = (".glb", ".gltf", ".obj", ".stl", ".ply")
USD_SUFFIXES = (".usd", ".usda", ".usdc", ".usdz")
MODEL_SUFFIXES = MESH_SUFFIXES + USD_SUFFIXES
MOST_NAMES = 5  # in one sentence


@dataclass(eq=False)
class Piece:
    """A shape, where the file has it."""

    mesh: Mesh
    body: str = ""  # the rigid body it is of; "": none
    seen: bool = True  # it is of what the model looks like
    # how it collides: as a simple shape, as its hull ("hull"), or, as it may be hollow, as convex pieces ("pieces");
    # None: it does not
    collides: Solid | str | None = None

    def moved(self, m: np.ndarray) -> Piece:
        collides = self.collides.moved(m) if isinstance(self.collides, Solid) else self.collides
        return replace(self, mesh=self.mesh.moved(m), collides=collides)


@dataclass
class Body:
    """A rigid body."""

    name: str  # as the file calls it
    still: bool = False  # it is fixed where it is
    mass: float | None = None  # kg, by what the file says or by what its shapes hold; None: nothing is known of that


@dataclass(eq=False)
class Joint:
    """What holds two bodies together, "" being the world: a hinge or a slide of the second on the first, along `axis`
    through `at`, both as the file has them; or it lets nothing move (fixed)."""

    name: str
    kind: str  # hinge | slide | fixed
    parent: str
    child: str
    axis: np.ndarray = field(default_factory=lambda: np.array([0.0, 0.0, 1.0]))  # of length 1
    at: np.ndarray = field(default_factory=lambda: np.zeros(3))
    drawn: float = 0.0  # where it is in the file: degrees, or the file's units
    range: tuple[float, float] | None = None  # the same
    stiffness: float = 0.0  # N m/rad, or N/m: of a spring that pulls it to `rest`
    rest: float = 0.0  # as `drawn`
    damping: float | None = None  # N m s/rad, or N s/m; None: the file says nothing of it
    friction: float = 0.0  # N m, or N

    def moved(self, m: np.ndarray) -> Joint:
        """The same after a turn, a shift and a scale that is one for all directions."""
        axis = self.axis @ m[:3, :3]
        by = float(np.linalg.norm(axis))
        there = replace(self, axis=axis / by, at=rs.transform(self.at[None], m)[0])
        if self.kind != "slide":
            return there
        low, high = self.range or (0.0, 0.0)
        return replace(there, drawn=self.drawn * by, range=self.range and (low * by, high * by), rest=self.rest * by)

    def motion(self, by: float) -> np.ndarray:
        """What moves the second body that far, as rayscene.transform takes it."""
        m = np.eye(4)
        if self.kind == "slide":
            m[3, :3] = self.axis * by
        elif self.kind == "hinge":
            x, y, z = self.axis
            across = np.array([[0.0, z, -y], [-z, 0.0, x], [y, -x, 0.0]])  # v @ across = axis x v
            angle = math.radians(by)
            m[:3, :3] += math.sin(angle) * across + (1 - math.cos(angle)) * across @ across
            m[3, :3] = self.at - self.at @ m[:3, :3]
        return m


@dataclass(eq=False)
class Model:
    """All that is known of what is in a file."""

    pieces: list[Piece]
    info: SourceInfo = field(default_factory=SourceInfo)
    bodies: dict[str, Body] = field(default_factory=dict)  # each by a name that no other has
    joints: list[Joint] = field(default_factory=list)
    left_out: list[str] = field(default_factory=list)  # what is in the file and not here, in words

    @property
    def mesh(self) -> Mesh:
        """What it looks like, as one mesh."""
        return joined([it.mesh for it in self.pieces if it.seen])

    @property
    def moves(self) -> bool:
        """It has a joint that lets something move."""
        return any(it.kind != "fixed" for it in self.joints)

    def moved(self, m: np.ndarray) -> Model:
        return replace(self, pieces=[it.moved(m) for it in self.pieces], joints=[it.moved(m) for it in self.joints])


def read(path: str | Path) -> Model:
    """What is in a model file."""
    p = Path(path)
    suffix = p.suffix.lower()
    if suffix not in MODEL_SUFFIXES:
        raise ValueError(f"{p}: unsupported model format '{suffix}' (supported: {', '.join(MODEL_SUFFIXES)})")
    reader: Callable[[Path], Model] = _with_trimesh
    if suffix in USD_SUFFIXES:
        from .usd_model import read as reader
    model = reader(p)
    if not any(it.seen for it in model.pieces):  # its shapes are only there to collide: better than nothing
        model.pieces = [replace(it, seen=True) for it in model.pieces]
    if not any(len(it.mesh.faces) for it in model.pieces):
        raise ValueError("; ".join([f"{p}: no triangles in it", *model.left_out]))
    return model


def load(path: str | Path) -> tuple[Mesh, SourceInfo]:
    """A model file as one mesh in its own axes and units, and what the file says about them."""
    model = read(path)
    return model.mesh, model.info


def listed(names: list[str], verb: str, verb_of_many: str) -> str:
    """The start of a sentence about what has these names, as "a, b and 4 more are"."""
    more = len(names) - MOST_NAMES
    rest = f" and {more} more" if more > 0 else ""
    return f"{', '.join(names[:MOST_NAMES])}{rest} {verb if len(names) == 1 else verb_of_many}"


def coloured(verts: np.ndarray, faces: np.ndarray, rgb: np.ndarray) -> Mesh:
    """A mesh whose faces have nan for a colour where the file gives none."""
    plain = np.isnan(rgb[:, 0])
    return Mesh(np.asarray(verts, dtype=float), faces, np.where(plain[:, None], DEFAULT_RGB, rgb), plain)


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


def _with_trimesh(path: Path) -> Model:
    import trimesh  # pyright: ignore[reportMissingImports]

    # always a scene: a mesh is one with a single node; a point cloud or a 2-D path (trimesh.load gives those as they
    # are, with no graph) is one with no triangles, said above
    scene = trimesh.load_scene(str(path))
    gltf = path.suffix.lower() in (".glb", ".gltf")
    pieces = []
    for node in scene.graph.nodes_geometry:
        tf, gname = scene.graph[node]
        g = scene.geometry[gname]
        if isinstance(g, trimesh.Trimesh) and len(g.faces):
            mesh = coloured(np.asarray(g.vertices), np.asarray(g.faces), _trimesh_face_colors(g, linear=gltf))
            pieces.append(Piece(mesh.moved(np.asarray(tf).T)))
    # glTF 2.0: Y up, metres; OBJ / STL / PLY say nothing
    return Model(pieces, SourceInfo("Y", 1.0) if gltf else SourceInfo())
