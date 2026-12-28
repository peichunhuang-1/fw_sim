"""The convex pieces that a model collides as. Every simulator is given the same ones, in its own format (export.py): they
collide convex shapes well, and others badly or not at all, so what is hollow, a drawer or a shelf, has to be several.
"""

from __future__ import annotations

import itertools
import math
import os
import threading
from collections.abc import Callable, Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import Any, TypeVar

import numpy as np

from .. import rayscene as rs
from .constants import COLLISIONS
from .mesh import Mesh, joined, turned_out

THIN = 1e-3  # m: no piece is thinner, as no simulator takes one without a volume
MOST_PIECES = 64  # of one mesh
MOST_CORNERS = 252  # of a hull; <= PhysX PxConvexMeshDesc.vertexLimit (255)
WELDED = 1e-5  # m: corners this near are one
DENSITY = 1000.0  # kg/m^3, as the simulators take it where nothing is said
_BOXY = 0.98  # a hull that fills this much of a box is one with rounded edges
# How CoACD searches: its own 150, 20 and 3 take three times as long, for pieces that keep no more of what is hollow
_SEARCH: dict[str, Any] = {"mcts_iterations": 30, "mcts_nodes": 10, "mcts_max_depth": 2}
_AT_ONCE = threading.Semaphore(8)  # runs of CoACD, each of which keeps some cores busy
_IN_POOL = threading.local()
T = TypeVar("T")
R = TypeVar("R")


@dataclass(frozen=True, eq=False)
class Solid:
    """A box, a sphere, a cylinder or a capsule about its own origin, these two along its z, or the hull of points."""

    kind: str  # box | sphere | cylinder | capsule | hull
    size: tuple[float, ...] = ()  # half of each side | radius | radius, half its length (of a capsule without its ends)
    place: np.ndarray = field(default_factory=lambda: np.eye(4))  # of its frame, as rayscene.transform takes it
    points: np.ndarray = field(default_factory=lambda: np.zeros((0, 3)))  # of a hull, its corners
    faces: np.ndarray = field(default_factory=lambda: np.zeros((0, 3), dtype=np.int64))

    def triangles(self) -> tuple[np.ndarray, np.ndarray]:
        """(vertices, triangles), as rayscene has them."""
        if self.kind == "hull":
            return self.points, self.faces
        if self.kind == "box":
            verts, faces = rs.box(self.size)
        elif self.kind == "sphere":
            verts, faces = rs.sphere(self.size[0])
        else:
            verts, faces = (rs.cylinder if self.kind == "cylinder" else rs.capsule)(self.size[0], 2 * self.size[1])
        return rs.transform(verts, self.place), faces

    def moved(self, m: np.ndarray) -> Solid:
        """The same after a turn, a shift and a scale (rayscene.transform), which may be another one along each axis:
        then it is to be `settled`."""
        return replace(self, place=self.place @ m, points=rs.transform(self.points, m), faces=turned_out(self.faces, m))

    def settled(self) -> Solid:
        """The same with the scale in its place put into its size. What is no longer round with that is a hull."""
        if self.kind == "hull":
            return self
        axes = self.place[:3, :3]
        x, y, z = scale = np.linalg.norm(axes, axis=1)
        turn = axes / np.maximum(scale, 1e-300)[:, None]
        one = {"box": (), "cylinder": (x, y)}.get(self.kind, (x, y, z))  # those that have to be the same
        if not np.allclose(turn @ turn.T, np.eye(3), atol=1e-6) or not np.allclose(one, x, rtol=1e-4, atol=0):
            return hull(self.triangles()[0])
        if np.linalg.det(turn) < 0:
            turn[0] *= -1  # each of them is its own mirror image
        place = self.place.copy()
        place[:3, :3] = turn
        by = {"box": (x, y, z), "sphere": (x,)}.get(self.kind, (x, z))
        return replace(self, size=tuple(max(float(a * b), THIN / 2) for a, b in zip(self.size, by)), place=place)

    @property
    def quat(self) -> np.ndarray:
        """How its frame is turned (xyzw)."""
        from scipy.spatial.transform import Rotation  # pyright: ignore[reportMissingImports]

        return Rotation.from_matrix(self.place[:3, :3].T).as_quat()

    @property
    def reach(self) -> np.ndarray:
        """Its lowest and its highest x, y and z, (2, 3)."""
        if self.kind == "hull":
            return np.array([self.points.min(axis=0), self.points.max(axis=0)])
        turn, middle = np.abs(self.place[:3, :3]), self.place[3, :3]
        radius, *long = self.size
        if self.kind == "box":
            half = np.array(self.size) @ turn
        elif self.kind == "cylinder":
            half = long[0] * turn[2] + radius * np.hypot(turn[0], turn[1])
        else:
            half = radius + (long[0] * turn[2] if long else 0.0)
        return np.array([middle - half, middle + half])

    @property
    def volume(self) -> float:
        if self.kind == "hull":
            return abs(volume(self.points, self.faces))
        if self.kind == "box":
            x, y, z = self.size
            return 8 * x * y * z
        radius, *long = self.size
        across = math.pi * radius**2
        ends = 0.0 if self.kind == "cylinder" else across * radius * 4 / 3
        return ends + (across * 2 * long[0] if long else 0.0)


def volume(verts: np.ndarray, faces: np.ndarray) -> float:
    """What a closed mesh holds; less than nothing if its faces are turned inwards."""
    a, b, c = np.moveaxis((verts - verts.mean(axis=0))[faces], 1, 0)
    return float(np.sum(a * np.cross(b, c))) / 6.0


# -- of points ---------------------------------------------------------------------------------------------------------


def hull(points: np.ndarray) -> Solid:
    """The least convex solid around points, but for one that is hardly rounded or hardly there: that is a box, or as
    thick as it has to be."""
    verts, faces = _hull_of(_with_volume(np.asarray(points, dtype=float)))
    if len(verts) > MOST_CORNERS:
        verts, faces = _hull_of(_outermost(verts, MOST_CORNERS))
    return _as_box(verts, faces) or Solid("hull", points=verts, faces=faces)


def _hull_of(points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    from trimesh.convex import convex_hull  # pyright: ignore[reportMissingImports]

    found = convex_hull(points)
    return np.asarray(found.vertices, dtype=float), np.asarray(found.faces, dtype=np.int64)


def box(lo: np.ndarray, hi: np.ndarray, turn: np.ndarray | None = None) -> Solid:
    """That between two corners, along these axes: `turn` has them as its rows."""
    place = np.eye(4)
    if turn is not None:
        place[:3, :3] = turn
    place[3, :3] = (lo + hi) / 2 @ place[:3, :3]
    x, y, z = np.maximum(hi - lo, THIN) / 2
    return Solid("box", (float(x), float(y), float(z)), place)


def box_around(points: np.ndarray) -> Solid:
    """The box that fits around points: along x, y and z, or as the sides of their hull lie where that one is smaller."""
    along = box(points.min(axis=0), points.max(axis=0))
    beside = _along_its_sides(*_hull_of(_with_volume(points)))
    return beside if beside and beside.volume < _BOXY * along.volume else along


def sphere_around(points: np.ndarray) -> Solid:
    """That about the middle of points."""
    place = np.eye(4)
    place[3, :3] = (points.min(axis=0) + points.max(axis=0)) / 2
    return Solid("sphere", (float(np.linalg.norm(points - place[3, :3], axis=1).max()),), place)


def _with_volume(points: np.ndarray) -> np.ndarray:
    """Points of which all are in a plane, on a line or one: with others beside them."""
    away = points - points.mean(axis=0)
    _, _, axes = np.linalg.svd(away.T @ away)
    for axis in axes:
        along = points @ axis
        missing = THIN - float(along.max() - along.min())
        if missing > 0:
            points = np.vstack([points - axis * missing / 2, points + axis * missing / 2])
    return points


def _outermost(points: np.ndarray, most: int) -> np.ndarray:
    """At most so many of points, each the outermost in one of as many directions: along x, y and z, so that the size stays
    what it is, and in others that are spread evenly."""
    k = np.arange(most - 6) + 0.5
    z, turn = 1 - 2 * k / len(k), np.pi * (1 + 5**0.5) * k
    r = np.sqrt(1 - z**2)
    directions = np.vstack([np.eye(3), -np.eye(3), np.stack([r * np.cos(turn), r * np.sin(turn), z], axis=1)])
    return points[np.unique((points @ directions.T).argmax(axis=0))]


def _as_box(verts: np.ndarray, faces: np.ndarray) -> Solid | None:
    """A hull as the box that it fills; None: it fills none."""
    around = _along_its_sides(verts, faces)
    return around if around and volume(verts, faces) >= _BOXY * around.volume else None


def _along_its_sides(verts: np.ndarray, faces: np.ndarray) -> Solid | None:
    """The smallest box around a hull that lies as its largest side does and as one across that; None: none is."""
    a, b, c = np.moveaxis(verts[faces], 1, 0)
    normals = np.cross(b - a, c - a)
    areas = np.linalg.norm(normals, axis=1)
    largest = np.argsort(-areas)[:MOST_PIECES]
    areas, normals = areas[largest], normals[largest] / np.maximum(areas[largest], 1e-300)[:, None]
    alike = np.abs(normals @ normals.T)
    whole = (alike > 0.9999) @ areas  # of all the faces that lie as each one does
    first = normals[whole.argmax()]
    beside = normals[(whole > 0) & (np.abs(normals @ first) < 1e-3)]
    boxes = []
    for second in beside - (beside @ first)[:, None] * first:
        third = np.cross(first, second / np.linalg.norm(second))
        turn = _nearest_to_none(np.array([first, np.cross(third, first), third]))
        own = verts @ turn.T
        boxes.append(box(own.min(axis=0), own.max(axis=0), turn))
    return min(boxes, key=lambda it: it.volume, default=None)


def _nearest_to_none(axes: np.ndarray) -> np.ndarray:
    """Three axes, one a row, that a box may have in any order and either way: as they are turned the least."""
    order = max(itertools.permutations(range(3)), key=lambda some: abs(axes[list(some), range(3)]).sum())
    turn = axes[list(order)]
    turn = turn * np.where(np.diag(turn) < 0, -1.0, 1.0)[:, None]
    if np.linalg.det(turn) < 0:
        turn[np.abs(np.diag(turn)).argmin()] *= -1
    return np.eye(3) if np.allclose(turn, np.eye(3), atol=1e-6) else turn


# -- of meshes ---------------------------------------------------------------------------------------------------------


def separate(mesh: Mesh) -> list[Mesh]:
    """What of a mesh is one surface, each by itself: two boards are, also where they touch and are flush."""
    from scipy.sparse import coo_array  # pyright: ignore[reportMissingImports]
    from scipy.sparse.csgraph import connected_components  # pyright: ignore[reportMissingImports]

    where, corner = np.unique(np.rint(mesh.verts / WELDED).astype(np.int64), axis=0, return_inverse=True)
    corner = corner.reshape(-1)[mesh.faces]  # by where it is, as a file may have the same one several times
    faces = np.flatnonzero((corner != np.roll(corner, 1, axis=1)).all(axis=1))  # without those that are only a line
    if not len(faces):
        return []
    pairs, many = _beside(where, corner[faces]), len(faces)
    _, of = connected_components(coo_array((np.ones(len(pairs), dtype=bool), tuple(pairs.T)), shape=(many, many)))
    order = np.argsort(of, kind="stable")
    return [mesh.part(faces[some]) for some in np.split(order, np.flatnonzero(np.diff(of[order])) + 1)]


def _beside(where: np.ndarray, corner: np.ndarray) -> np.ndarray:
    """The pairs of faces, (n, 2), of which one goes on in the other over an edge."""
    _, first, same = np.unique(np.sort(corner, axis=1), axis=0, return_index=True, return_inverse=True)
    twins = np.stack([np.arange(len(corner)), first[same.reshape(-1)]], axis=1)  # a face that is there twice is one
    start, end, third = (np.roll(corner[first], -k, axis=1).reshape(-1) for k in range(3))
    face, low, high = np.repeat(first, 3), np.minimum(start, end), np.maximum(start, end)
    order = np.lexsort((face, high, low))
    begins = np.flatnonzero(np.diff(low[order], prepend=-1) | np.diff(high[order], prepend=-1))
    many = np.diff(begins, append=len(order))
    of_two = begins[many == 2]
    pairs = [twins, np.stack([face[order[of_two]], face[order[of_two + 1]]], axis=1)]
    forward = (start == low) == (volume(where, corner) >= 0)  # as if they were all turned outwards
    for at, n in zip(begins[many > 2], many[many > 2]):
        some = order[at : at + n]
        ends = where[[low[some[0]], high[some[0]]]].astype(float)
        pairs.append(face[some][_over_an_edge(ends[1] - ends[0], where[third[some]] - ends[0], forward[some])])
    return np.concatenate(pairs)


def _over_an_edge(edge: np.ndarray, out: np.ndarray, forward: np.ndarray) -> np.ndarray:
    """Which of the faces on an edge that more than two have go together, (n, 2): those with something solid between them, as
    the two of a board that are at one of its edges. `out`: from the edge to each, `forward`: whether it goes along the edge
    or against it. Of those that lie alike the first go together, as the faces of a board follow one another in a file."""
    if 2 * int(forward.sum()) != len(forward):  # they are not all turned outwards: nothing is known of what is solid
        return np.stack([np.zeros(len(forward), int), np.arange(len(forward))], axis=1)
    aside = np.cross(edge, np.eye(3)[np.abs(edge).argmin()])
    up = np.cross(edge, aside) / max(float(np.linalg.norm(edge)), 1e-300)
    turn = np.rint(np.degrees(-np.arctan2(out @ up, out @ aside)) * 100).astype(int) % 36000
    # from one that goes along the edge what is solid is this way; one thing ends before the next begins there
    order = np.lexsort((np.arange(len(turn)), forward, turn))
    inside = np.cumsum(np.where(forward[order], 1, -1))
    order = np.roll(order, -1 - int(inside.argmin()))  # from where nothing is solid
    return np.stack([order[forward[order]], order[~forward[order]]], axis=1)


def _few(pieces: list[Mesh], most: int) -> list[np.ndarray]:
    """The corners of pieces, of at most so many: the smaller ones go with that which is nearest to each."""
    reach = np.array([[it.lo, it.hi] for it in pieces])
    order = np.argsort(-np.linalg.norm(reach[:, 1] - reach[:, 0], axis=1), kind="stable")
    large, small = order[:most], order[most:]
    out = {int(i): [pieces[i].verts] for i in large}
    for i in small:
        middle = reach[i].mean(axis=0)
        away = np.maximum(reach[large, 0] - middle, middle - reach[large, 1]).clip(0)
        out[int(large[np.linalg.norm(away, axis=1).argmin()])].append(pieces[i].verts)
    return [np.vstack(some) for some in out.values()]


def pieces(meshes: Sequence[Mesh]) -> list[Solid]:
    """A hull for each separate piece of meshes."""
    each = [it for mesh in meshes for it in separate(mesh)]
    return _none_in_another([hull(some) for some in _few(each, MOST_PIECES)]) if each else []


def _none_in_another(solids: list[Solid]) -> list[Solid]:
    """Without those that are wholly inside another one: a screw in a board."""
    corners = [it.triangles() for it in solids]
    size = [volume(*it) for it in corners]
    order = sorted(range(len(solids)), key=lambda i: -size[i])
    keep: list[int] = []
    for i in order:
        if not any(_holds(corners[k], corners[i][0]) for k in keep):
            keep.append(i)
    return [solids[i] for i in sorted(keep)]


def _holds(shape: tuple[np.ndarray, np.ndarray], points: np.ndarray) -> bool:
    verts, faces = shape
    a, b, c = np.moveaxis(verts[faces], 1, 0)
    out = np.cross(b - a, c - a)
    out *= np.sign(np.einsum("ij,ij->i", out, a - verts.mean(axis=0)))[:, None]
    out /= np.maximum(np.linalg.norm(out, axis=1), 1e-300)[:, None]
    return bool((points @ out.T <= np.einsum("ij,ij->i", out, a) + WELDED).all())


def each_of(do: Callable[[T], R], items: Iterable[T]) -> list[R]:
    """What `do` makes of each, in their order, but worked out side by side: of a model with much to cut nearly all of the
    time is CoACD's, which lets others go on. Nested calls run inline to avoid nested thread-pool explosion."""
    seq = list(items)
    if len(seq) <= 1 or getattr(_IN_POOL, "active", False):
        return [do(x) for x in seq]

    def run(item: T) -> R:
        _IN_POOL.active = True
        try:
            return do(item)
        finally:
            _IN_POOL.active = False

    workers = min(len(seq), max(1, min(os.cpu_count() or 4, 8)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(run, seq))


def decomposed(mesh: Mesh, filled: list[Mesh] | None = None) -> list[Solid]:
    """Convex pieces of a mesh that need not be so: its separate ones where each is convex, else those that CoACD cuts it
    into. Where that is not installed the hulls of its separate ones, as if nothing in these were hollow: `filled` gets the
    mesh then."""
    each = separate(mesh)
    if len(each) > MOST_PIECES:
        each = [mesh]  # in shreds, or more than there may be: all of it is one
    convex = [_is_convex(it) for it in each]
    if all(convex):
        return pieces([mesh])
    try:
        import coacd  # pyright: ignore[reportMissingImports]
    except ImportError:
        if filled is not None:
            filled.append(mesh)
        return pieces([mesh])
    coacd.set_log_level("error")  # it writes to stdout, where the CLI answers
    out = pieces([it for it, is_so in zip(each, convex) if is_so])
    most = min(max((MOST_PIECES - len(out)) // convex.count(False), 1), 16)

    def cut(it: Mesh) -> list[Solid]:
        with _AT_ONCE:
            parts = coacd.run_coacd(coacd.Mesh(it.verts, it.faces), threshold=0.08, max_convex_hull=most, **_SEARCH)
        return [hull(np.asarray(verts, dtype=float)) for verts, _ in parts] or pieces([it])

    return [*out, *itertools.chain(*each_of(cut, (it for it, is_so in zip(each, convex) if not is_so)))]


def _is_convex(mesh: Mesh) -> bool:
    """Whether its hull adds hardly anything to it: genuinely planar sheets, or closed meshes filling >95% of their hull."""
    away = mesh.verts - mesh.verts.mean(axis=0)
    _, _, axes = np.linalg.svd(away.T @ away)
    proj = away @ axes.T
    if float((proj.max(axis=0) - proj.min(axis=0)).min()) < 1.1 * THIN:
        return True
    # Open curved shells (e.g. thin bowls or lampshades) have boundary edges and are not convex solids.
    _, inv = np.unique(np.rint(mesh.verts / WELDED).astype(np.int64), axis=0, return_inverse=True)
    wf = inv.reshape(-1)[mesh.faces]
    wf = wf[(wf != np.roll(wf, 1, axis=1)).all(axis=1)]
    if not len(wf):
        return True
    edges = np.concatenate([wf[:, [0, 1]], wf[:, [1, 2]], wf[:, [2, 0]]], axis=0)
    edges.sort(axis=1)
    _, counts = np.unique(edges, axis=0, return_counts=True)
    if int(counts.min()) < 2:
        return False
    verts, faces = hull(mesh.verts).triangles()
    around = volume(verts, faces)
    return abs(volume(mesh.verts, mesh.faces)) > 0.95 * around


def of_meshes(meshes: Sequence[Mesh], collision: str, filled: list[Mesh] | None = None) -> list[Solid]:
    """What meshes that are one thing collide as, by asset.yaml's `collision`. `filled`: as `decomposed` has it."""
    if collision not in COLLISIONS:
        raise ValueError(f"collision must be one of {', '.join(COLLISIONS)}, got {collision!r}")
    if collision == "none" or not meshes:
        return []
    if collision == "pieces":
        return pieces(meshes)
    mesh = joined(meshes)
    if collision == "box":
        return [box(mesh.lo, mesh.hi)]
    return [hull(mesh.verts)] if collision == "convex_hull" else decomposed(mesh, filled)
