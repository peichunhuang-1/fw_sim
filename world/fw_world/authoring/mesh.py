"""A model as one triangle mesh with a colour per face, and its normalisation to fw_sim's asset conventions.

Conventions (spec/conventions.md): Z up, metres, base at z = 0, centred in x/y, front facing -Y.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Any

import numpy as np

from .. import rayscene as rs
from .constants import FRONTS, QUANTISE_STEPS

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

    def moved(self, m: np.ndarray) -> Mesh:
        """The same after a turn, a shift and a scale, as rayscene.transform takes them."""
        return replace(self, verts=rs.transform(self.verts, m), faces=turned_out(self.faces, m))

    def part(self, faces: np.ndarray) -> Mesh:
        """Some of its faces, by their numbers, with the corners that they have."""
        corners, own = np.unique(self.faces[faces], return_inverse=True)
        plain = None if self.plain is None else self.plain[faces]
        return Mesh(self.verts[corners], own.reshape(-1, 3), self.face_rgb[faces], plain)

    def painted(self, rgb: Any) -> Mesh:
        """The same as a world's `color` makes it: that is for what the file gives no colour, as in the simulators."""
        if self.plain is None:
            return self
        return replace(self, face_rgb=np.where(self.plain[:, None], np.asarray(rgb, dtype=float), self.face_rgb))


def joined(meshes: Sequence[Mesh]) -> Mesh:
    """Meshes as one."""
    verts, faces = rs.merge([(it.verts, it.faces) for it in meshes])
    rgb = np.concatenate([np.zeros((0, 3)), *(it.face_rgb for it in meshes)])
    plain = [np.zeros(len(it.faces), bool) if it.plain is None else it.plain for it in meshes]
    return Mesh(verts, faces, rgb, np.concatenate([np.zeros(0, bool), *plain]))


def turned_out(faces: np.ndarray, m: np.ndarray) -> np.ndarray:
    """Triangles after that: of a mirrored mesh the other way round, so that they still face outwards."""
    return faces[:, ::-1] if np.linalg.det(m[:3, :3]) < 0 else faces


@dataclass
class SourceInfo:
    """What the file says about itself: its up axis and metres per unit, when it says (glTF: Y and 1, by its spec)."""

    up: str | None = None
    meters_per_unit: float | None = None


def srgb_to_linear(c: Any) -> np.ndarray:
    c = np.asarray(c, dtype=float)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c: Any) -> np.ndarray:
    c = np.clip(np.asarray(c, dtype=float), 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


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


def to_conventions(
    mesh: Mesh,
    *,
    up: str,
    unit: float = 1.0,
    scale: float | None = None,
    scale_to: dict[str, float] | None = None,
    front: str = "-Y",
) -> tuple[np.ndarray, float]:
    """What brings a file's mesh, and all that is in the file, to fw_sim's conventions, as rayscene.transform takes it:
    Z up, metres, its front to -Y, base at z = 0, centred in x/y. And how many times larger it is then than in file units.

    unit: metres per file unit. scale: a factor on top. scale_to: sizes it instead (height = z, width = x, depth = y,
    max = the largest side, after turning; several: the smallest factor, so it fits all). front: where the front
    faces once Z is up."""
    if up not in ("Y", "Z"):
        raise ValueError(f"up must be Y or Z, got {up!r}")
    if front not in FRONTS:
        raise ValueError(f"front must be one of {', '.join(FRONTS)}, got {front!r}")
    turn = rot_z(FRONT_TO_YAW[front]) @ (Y_TO_Z if up == "Y" else np.eye(3))
    factor = unit
    turned = mesh.verts @ turn.T
    lo, hi = turned.min(axis=0), turned.max(axis=0)
    if scale_to:
        size = (hi - lo) * unit
        sides = {"width": size[0], "depth": size[1], "height": size[2], "max": size.max()}
        ratios = [v / sides[k] for k, v in scale_to.items() if sides[k] > 0]
        if not ratios:
            raise ValueError(f"cannot apply scale_to={scale_to!r}: requested axis has zero extent")
        factor *= min(ratios)
    elif scale is not None:
        if scale <= 0:
            raise ValueError(f"scale must be above 0, got {scale!r}")
        factor *= scale
    m = np.eye(4)
    m[:3, :3] = turn.T * factor
    m[3, :3] = -factor * np.array([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]])
    return m, factor


def normalise(mesh: Mesh, **how: Any) -> tuple[Mesh, float]:
    """The mesh in fw_sim's conventions, and the overall factor applied to file units (to_conventions)."""
    m, factor = to_conventions(mesh, **how)
    return mesh.moved(m), factor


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
    """Its size as asset.yaml has it: to the millimetre, and of what is flat one, as nothing there is without a size."""
    return [max(round(float(x), 3), 0.001) for x in mesh.size]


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
