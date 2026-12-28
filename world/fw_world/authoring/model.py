"""What is in a model file: its shapes, the rigid bodies that they are of, and the joints between these. Every kind of file
has a reader that makes a `Model` of it, in the file's own axes and units, and all that an import does goes on from there:
with the whole of it as one mesh (`load`), or with the parts that move (mechanism.py).

The readers are mesh_model.py, usd_model.py, urdf_model.py and mjcf_model.py.
"""

from __future__ import annotations

import math
import os
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np

from .. import rayscene as rs
from .constants import DEFAULT_RGB
from .mesh import Mesh, SourceInfo, joined
from .solids import Solid

MESH_SUFFIXES = (".glb", ".gltf", ".obj", ".stl", ".ply", ".dae")
USD_SUFFIXES = (".usd", ".usda", ".usdc", ".usdz")
XML_SUFFIXES = (".urdf", ".xml", ".mjcf")  # a URDF or an MJCF: what is in it says which
MODEL_SUFFIXES = MESH_SUFFIXES + USD_SUFFIXES + XML_SUFFIXES
MOST_NAMES = 5  # in one sentence
# of a picture on a triangle: a look at every so many pixels, at most so many each way, and so many looks at a time
EACH, FINEST, AT_ONCE = 2, 16, 1 << 20
# two triangles that meet are of one side with less of a bend between them than 1 degree, and where their corners are less
# far apart on the picture than this part of the edge
FLAT, NEAR = math.cos(math.radians(1)), 0.05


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
    damping: float = 0.0  # N m s/rad, or N s/m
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
    # The other files that it was read from (copies.py): those that are found by where they lie to it, each by the way there,
    # which may go up (..); and by what it calls them those that are not, each with the ones that go with it
    files: list[Path] = field(default_factory=list)
    elsewhere: dict[str, list[Path]] = field(default_factory=dict)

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
    p = Path(os.path.abspath(path))
    model = _reader(p)(p)
    if not any(it.seen for it in model.pieces):  # its shapes are only there to collide: better than nothing
        model.pieces = [replace(it, seen=True) for it in model.pieces]
    if not any(len(it.mesh.faces) for it in model.pieces):
        raise ValueError("; ".join([f"{p}: no triangles in it", *model.left_out]))
    return model


def _reader(path: Path) -> Callable[[Path], Model]:
    """What reads a file of that kind. Each needs packages of its own."""
    suffix = path.suffix.lower()
    if suffix in MESH_SUFFIXES:
        from .mesh_model import read as reader
    elif suffix in USD_SUFFIXES:
        from .usd_model import read as reader
    elif suffix not in XML_SUFFIXES:
        raise ValueError(f"{path}: unsupported model format '{suffix}' (supported: {', '.join(MODEL_SUFFIXES)})")
    elif (root := _first_element(path)) == "robot":
        from .urdf_model import read as reader
    elif root == "mujoco":
        from .mjcf_model import read as reader
    else:
        why = "a piece of others: import the one that includes it" if root == "mujocoinclude" else "no URDF and no MJCF"
        raise ValueError(f"{path}: {why} (it begins with <{root}>)")
    return reader


def _first_element(path: Path) -> str:
    """The name of what all of an XML file is in, whatever else is wrong with that."""
    text = re.sub(rb"<!--.*?-->|<[?!].*?>", b"", path.read_bytes(), flags=re.DOTALL)
    found = re.search(rb"<([^\s/>]+)", text)
    return found.group(1).decode(errors="replace") if found else ""


def load(path: str | Path) -> tuple[Mesh, SourceInfo]:
    """A model file as one mesh in its own axes and units, and what the file says about them."""
    model = read(path)
    return model.mesh, model.info


def listed(names: list[str], verb: str, verb_of_many: str) -> str:
    """The start of a sentence about what has these names, as "a, b (3 of them) and 4 more are"."""
    each = [name if n == 1 else f"{name} ({n} of them)" for name, n in Counter(names).items()]
    more = len(each) - MOST_NAMES
    rest = f" and {more} more" if more > 0 else ""
    return f"{', '.join(each[:MOST_NAMES])}{rest} {verb if len(names) == 1 else verb_of_many}"


class LeftOut:
    """What is in a file and is not in the model of it, or not as the file has it: a line for each thing that is so, with the
    names of all that it is true of."""

    def __init__(self) -> None:
        self._names: dict[tuple[str, str, str], list[str]] = {}  # by the words after them
        self._unread: Counter[str] = Counter()  # the kinds of shapes that are not read

    def say(self, name: str, verb: str, verb_of_many: str, what: str) -> None:
        self._names.setdefault((verb, verb_of_many, what), []).append(name)

    def still(self, name: str, kind: str) -> None:
        """A joint that is a fixed one here."""
        self.say(name, "is", "are", f"of a kind that does not move here: {kind}")

    def alone(self, name: str, kind: str) -> None:
        """What has joints move together."""
        self.say(name, "couples", "couple", f"joints ({kind}): here each moves by itself")

    def missing(self, name: str) -> None:
        self.say(name, "is", "are", "not there, which the file refers to")

    def unread(self, kind: str) -> None:
        self._unread[kind] += 1

    @property
    def lines(self) -> list[str]:
        out = [f"{listed(names, one, many)} {what}" for (one, many, what), names in self._names.items()]
        for kind, n in sorted(self._unread.items()):
            out.append(f"{n} shape{'s' if n > 1 else ''} of a type that is not read: {kind}")
        return out


def coloured(verts: np.ndarray, faces: np.ndarray, rgb: np.ndarray) -> Mesh:
    """A mesh whose faces have nan for a colour where the file gives none."""
    plain = np.isnan(rgb[:, 0])
    return Mesh(np.asarray(verts, dtype=float), faces, np.where(plain[:, None], DEFAULT_RGB, rgb), plain)


def _within(n: int) -> np.ndarray:
    """The middles of the n * n triangles that one can be cut into, by how near they are to each of its corners."""
    i, j = (it.ravel() for it in np.mgrid[:n, :n])
    upright, turned = i + j < n, i + j < n - 1
    i, j = (np.concatenate([it[upright] + 1 / 3, it[turned] + 2 / 3]) / n for it in (i, j))
    return np.stack([i, j, 1 - i - j], axis=1)


def _sides(points: np.ndarray, corners: np.ndarray) -> np.ndarray:
    """The flat side that each of some triangles is of, by a number: those that meet in an edge without a bend, and in
    about the same place of the picture."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    n = len(points)
    across = np.ptp(points.reshape(-1, 3), axis=0).max() or 1.0
    corner = np.unique((points.reshape(-1, 3) / across).round(5), axis=0, return_inverse=True)[1].reshape(n, 3)
    edges, ends = (np.stack([it, np.roll(it, -1, axis=1)], axis=2) for it in (corner, corners))
    edges, ends = edges.reshape(-1, 2), ends.reshape(-1, 2, 2)  # of each edge its two corners, and where they are on it
    turned = edges[:, 0] > edges[:, 1]
    edges[turned], ends[turned] = edges[turned, ::-1], ends[turned, ::-1]
    order = np.lexsort(edges.T)
    one, other = np.stack([order[:-1], order[1:]])[:, (edges[order[1:]] == edges[order[:-1]]).all(axis=1)]
    apart = np.linalg.norm(ends[one] - ends[other], axis=2).max(axis=1)
    near = apart <= NEAR * np.linalg.norm(ends[one, 1] - ends[one, 0], axis=1)
    normals = np.cross(points[:, 1] - points[:, 0], points[:, 2] - points[:, 0])
    normals /= np.maximum(np.linalg.norm(normals, axis=1), 1e-300)[:, None]
    one, other = one[near] // 3, other[near] // 3
    flat = (normals[one] * normals[other]).sum(axis=1) > FLAT
    links = coo_matrix((np.ones(flat.sum()), (one[flat], other[flat])), shape=(n, n))
    return connected_components(links, directed=False)[1]


def sampled(pixels: np.ndarray, uv: np.ndarray, points: np.ndarray) -> np.ndarray:
    """What a picture, (rows, columns, 3 or, with how much of it is to be seen, 4), has on each of some triangles on the
    mean. uv: (n, 3, 2), where they are on it, (0, 0) being its upper left and (1, 1) its lower right corner; it repeats.
    points: (n, 3, 3), where they are.

    A flat side has one colour, that of all of it, and what triangles it is made of is not to be seen: only one that is
    farther from that colour than what is on them is on the mean from theirs keeps its own."""
    high, wide = pixels.shape[:2]
    corners = np.nan_to_num(uv) * [wide, high]
    fine = np.clip(np.ceil(np.ptp(corners, axis=1).max(axis=1) / EACH), 1, FINEST).astype(int)
    mean, spread = np.empty((len(corners), 3)), np.zeros(len(corners))
    for n in np.unique(fine):
        parts, which = _within(n), np.flatnonzero(fine == n)
        for some in np.array_split(which, math.ceil(len(which) * len(parts) / AT_ONCE)):
            x, y = np.moveaxis(np.floor(parts @ corners[some]).astype(np.int64), -1, 0)
            there = pixels[y % high, x % wide].astype(float)
            seen = there[..., 3] if there.shape[-1] == 4 else np.ones(x.shape)
            seen = np.where(seen.any(axis=1, keepdims=True), seen, 1.0)
            seen = (seen / seen.sum(axis=1, keepdims=True))[..., None]
            mean[some] = (there[..., :3] * seen).sum(axis=1)
            spread[some] = ((there[..., :3] - mean[some][:, None]) ** 2 * seen).sum(axis=(1, 2))
    large = np.flatnonzero(fine > 1)
    if len(large):
        (x1, y1), (x2, y2) = np.moveaxis(corners[large, 1:] - corners[large, :1], 0, -1)
        side, area = _sides(points[large], corners[large]), np.abs(x1 * y2 - x2 * y1) + 1e-6

        def of_side(values: np.ndarray) -> np.ndarray:
            return (np.bincount(side, area * values) / np.bincount(side, area))[side]

        whole = np.stack([of_side(it) for it in mean[large].T], axis=1)
        alike = ((mean[large] - whole) ** 2).sum(axis=1) <= of_side(spread[large])
        mean[large[alike]] = whole[alike]
    return mean
