"""The lidars' world: the collision shapes as triangle meshes, and rays cast against them with warp on the CPU or a GPU.
warp is imported only when a scene is made. Every simulator that runs where warp does can use this: it gives its shapes
and where its robots' links are.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any, Union

import numpy as np

from .lidar_patterns import RayPattern

PLANE_HALF = 1.0e4  # m: a collision plane is a square this far out from its origin on each side
SEGMENTS = 24  # around a cylinder, cone, sphere or capsule


# -- shapes: (vertices (V, 3) float, triangles (T, 3) int) in the shape's own frame -------------------------------


def along(v: np.ndarray, axis: str) -> np.ndarray:
    """Vertices made along z, turned so that z is `axis` (a cyclic permutation of the coordinates: a rotation)."""
    if axis == "X":
        return v[:, [2, 0, 1]]
    if axis == "Y":
        return v[:, [1, 2, 0]]
    return v


def box(half: Sequence[float]) -> tuple[np.ndarray, np.ndarray]:
    """A box of half sizes (hx, hy, hz) around the origin."""
    h = np.asarray(half, dtype=float)
    v = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], dtype=float) * h
    t = np.array(
        [
            [0, 3, 2],
            [0, 1, 3],
            [4, 7, 5],
            [4, 6, 7],
            [0, 5, 1],
            [0, 4, 5],
            [2, 7, 6],
            [2, 3, 7],
            [0, 6, 4],
            [0, 2, 6],
            [1, 7, 3],
            [1, 5, 7],
        ]
    )
    return v, t


def _ring(r: float, z: float, n: int) -> np.ndarray:
    a = 2 * math.pi * np.arange(n) / n
    return np.stack([r * np.cos(a), r * np.sin(a), np.full(n, z)], axis=1)


def cylinder(radius: float, height: float, axis: str = "Z", n: int = SEGMENTS) -> tuple[np.ndarray, np.ndarray]:
    """A cylinder of `height` along `axis`, centred on the origin, as an n-sided prism with its two caps."""
    v = np.vstack(
        [_ring(radius, -height / 2, n), _ring(radius, height / 2, n), [[0, 0, -height / 2], [0, 0, height / 2]]]
    )
    i = np.arange(n)
    j = (i + 1) % n
    t = np.vstack(
        [
            np.stack([i, j, n + j], 1),
            np.stack([i, n + j, n + i], 1),
            np.stack([np.full(n, 2 * n), j, i], 1),
            np.stack([np.full(n, 2 * n + 1), n + i, n + j], 1),
        ]
    )
    return along(v, axis), t


def cone(radius: float, height: float, axis: str = "Z", n: int = SEGMENTS) -> tuple[np.ndarray, np.ndarray]:
    """A cone of `height` along `axis`, centred on the origin (base at -height/2, apex at +height/2)."""
    v = np.vstack([_ring(radius, -height / 2, n), [[0, 0, height / 2], [0, 0, -height / 2]]])
    i = np.arange(n)
    j = (i + 1) % n
    t = np.vstack([np.stack([i, j, np.full(n, n)], 1), np.stack([np.full(n, n + 1), j, i], 1)])
    return along(v, axis), t


def sphere(
    radius: float, centre: Sequence[float] = (0.0, 0.0, 0.0), n: int = SEGMENTS
) -> tuple[np.ndarray, np.ndarray]:
    """A UV sphere: n segments around, n/2 from pole to pole."""
    rows = max(2, n // 2)
    pts: list[Any] = [[0, 0, -radius]]
    for k in range(1, rows):
        el = -math.pi / 2 + math.pi * k / rows
        pts.extend(_ring(radius * math.cos(el), radius * math.sin(el), n))
    pts.append([0, 0, radius])
    v = np.asarray(pts, dtype=float) + np.asarray(centre, dtype=float)
    top = len(v) - 1
    t: list[list[int]] = []
    for c in range(n):
        d = (c + 1) % n
        t.append([0, 1 + d, 1 + c])
        for k in range(rows - 2):
            a, b = 1 + k * n, 1 + (k + 1) * n
            t += [[a + c, a + d, b + d], [a + c, b + d, b + c]]
        last = 1 + (rows - 2) * n
        t.append([last + c, last + d, top])
    return v, np.asarray(t)


def capsule(radius: float, height: float, axis: str = "Z", n: int = SEGMENTS) -> tuple[np.ndarray, np.ndarray]:
    """A capsule: an open cylinder of `height` along `axis` with a hemisphere on each end (no internal caps/faces)."""
    if height <= 0:
        v, t = sphere(radius, (0.0, 0.0, 0.0), n)
        return along(v, axis), t
    half = height / 2.0
    hemi = max(2, n // 4)
    rings: list[np.ndarray] = []
    for k in range(1, hemi + 1):
        el = -math.pi / 2 + (math.pi / 2) * k / hemi
        rings.append(_ring(radius * math.cos(el), -half + radius * math.sin(el), n))
    for k in range(hemi):
        el = (math.pi / 2) * k / hemi
        rings.append(_ring(radius * math.cos(el), half + radius * math.sin(el), n))
    v = np.vstack([[[0.0, 0.0, -half - radius]], *rings, [[0.0, 0.0, half + radius]]])
    top = len(v) - 1
    num_rings = len(rings)
    tris: list[list[int]] = []
    for c in range(n):
        d = (c + 1) % n
        tris.append([0, 1 + d, 1 + c])
        for r_idx in range(num_rings - 1):
            a, b = 1 + r_idx * n, 1 + (r_idx + 1) * n
            tris += [[a + c, a + d, b + d], [a + c, b + d, b + c]]
        last = 1 + (num_rings - 1) * n
        tris.append([last + c, last + d, top])
    return along(v, axis), np.asarray(tris, dtype=int)


def plane(axis: str = "Z", half: float = PLANE_HALF) -> tuple[np.ndarray, np.ndarray]:
    """A collision plane through the origin, normal to `axis`: a square of `half`."""
    v = np.array([[-half, -half, 0], [half, -half, 0], [half, half, 0], [-half, half, 0]], dtype=float)
    return along(v, axis), np.array([[0, 1, 2], [0, 2, 3]])


def fans(counts: Any) -> tuple[np.ndarray, np.ndarray]:
    """Polygons of so many corners each as triangles, a fan from the first corner of each: the corners of every
    triangle, by where they are in the list of those of all polygons, (T, 3), and which polygon it is of, (T,)."""
    n = np.asarray(counts, dtype=np.int64).reshape(-1)
    many = np.maximum(n - 2, 0)
    of = np.repeat(np.arange(len(n)), many)
    first = (np.cumsum(n) - n)[of]
    k = np.arange(len(of)) - (np.cumsum(many) - many)[of]
    return np.stack([first, first + k + 1, first + k + 2], 1), of


def mesh(points: Any, counts: Any, indices: Any) -> tuple[np.ndarray, np.ndarray]:
    """A polygon mesh (as USD has it: points, vertices per face, their indices), each face a fan of triangles."""
    corners, _ = fans(counts)
    return np.asarray(points, dtype=float).reshape(-1, 3), np.asarray(indices, dtype=np.int64)[corners]


def merge(parts: Sequence[tuple[np.ndarray, np.ndarray]]) -> tuple[np.ndarray, np.ndarray]:
    """Several (vertices, triangles) as one."""
    vs, ts, at = [], [], 0
    for v, t in parts:
        vs.append(v)
        ts.append(np.asarray(t) + at)
        at += len(v)
    if not vs:
        return np.zeros((0, 3)), np.zeros((0, 3), dtype=int)
    return np.vstack(vs), np.vstack(ts)


def transform(v: np.ndarray, m: Any) -> np.ndarray:
    """Vertices through a 4x4 matrix in USD's row-vector convention (p' = [p 1] m)."""
    mat = np.asarray(m, dtype=float)
    return v @ mat[:3, :3] + mat[3, :3]


# What moves in the scene, by owner (a robot's namespace, or a name of the simulator's own): its parts as (vertices,
# triangles, link) in their link's frame, and where its links are now, (L, 7) as [px, py, pz, qx, qy, qz, qw]
MovingParts = dict[str, "tuple[list[tuple[np.ndarray, np.ndarray, int]], Callable[[], Union[np.ndarray, None]]]"]


class RayScene:
    def __init__(self, log: Callable[..., None], device: Any = None) -> None:
        """device: one of warp's; default: the one it prefers."""
        import warp as wp  # pyright: ignore[reportMissingImports]

        self.wp, self.log = wp, log
        wp.init()
        self.device = device or wp.get_preferred_device()
        self.k: int | None = None
        self.static: Any = None
        self.robots: dict[str, _RobotMesh] = {}
        self.ids: Any = None
        self.order: list[str] = []
        from . import raykernels

        self.kernels = raykernels
        raykernels.warm_up(self.device)

    def build(self, static_parts: Sequence[tuple[np.ndarray, np.ndarray]], moving: MovingParts) -> None:
        """`static_parts`: (vertices, triangles) in the world."""
        wp = self.wp
        v, t = merge(static_parts)
        self.static = self._mesh(v, t) if len(t) else None
        self.robots = {}
        for owner, (parts, get_tf) in moving.items():
            if parts:
                self.robots[owner] = _RobotMesh(wp, self.device, parts, get_tf, self.kernels)
        self.order = sorted(self.robots)
        ids = ([self.static.id] if self.static is not None else [0]) + [self.robots[ns].mesh.id for ns in self.order]
        self.ids = wp.array(np.array(ids, dtype=np.uint64), dtype=wp.uint64, device=self.device)
        self.k = None
        triangles = len(t) + sum(r.triangles for r in self.robots.values())
        self.log(
            f"lidar scene: {triangles} triangles ({len(t)} static; dynamic "
            f"{', '.join(f'{ns} {self.robots[ns].triangles}' for ns in self.order) or 'none'}), on {self.device}"
        )

    def _mesh(self, v: np.ndarray, t: np.ndarray) -> Any:
        wp = self.wp
        return wp.Mesh(
            points=wp.array(v.astype(np.float32), dtype=wp.vec3, device=self.device),
            indices=wp.array(t.astype(np.int32).ravel(), dtype=int, device=self.device),
        )

    def rays(self, pattern: RayPattern) -> Rays:
        return Rays(self, pattern)

    def move(self, k: int) -> None:
        """What moves to where it is at step k."""
        if k == self.k:
            return
        for r in self.robots.values():
            r.move(self.kernels)
        self.k = k

    def cast(
        self,
        rays: Rays,
        frame_p: Sequence[float] | np.ndarray,
        frame_q: Sequence[float] | np.ndarray,
        rmin: float,
        rmax: float,
        through: str | None,
        *,
        offset: int = 0,
        angle_sigma: float = 0.0,
        noise_seed: int = 0,
    ) -> np.ndarray:
        """Ranges (inf: nothing within `rmax`) along the scan at `offset` of the pattern's table, from a frame at pose
        (p, q); the rays go through what `through` owns. angle_sigma (radians), noise_seed: of the rays' jitter."""
        wp = self.wp
        skip = self.order.index(through) + 1 if through in self.robots else -1
        pose = wp.transform(wp.vec3(*[float(x) for x in frame_p]), wp.quat(*[float(x) for x in frame_q]))
        wp.launch(
            self.kernels.cast,
            dim=rays.n,
            device=self.device,
            inputs=[
                self.ids,
                0 if self.static is None else 1,
                len(self.order),
                skip,
                pose,
                rays.dirs,
                rays.table_len,
                int(offset),
                rays.stride,
                1 if rays.has_origins else 0,
                rays.origins,
                rays.align_mode,
                float(rmin),
                float(rmax),
                float(angle_sigma),
                int(noise_seed),
                rays.out,
            ],
        )
        r = np.array(rays.out.numpy())  # on the CPU that is the buffer itself, which the next scan writes to
        r[r < 0] = np.inf
        return r


class Rays:
    """A lidar's pattern where the scene is, and the buffer its ranges come in."""

    def __init__(self, scene: RayScene, pattern: RayPattern) -> None:
        wp = self.wp = scene.wp
        self.scene, self.n, self.stride = scene, pattern.n, pattern.stride
        self.table_len = len(pattern.table)
        self.dirs = wp.array(np.ascontiguousarray(pattern.table), dtype=wp.vec3, device=scene.device)
        self.has_origins = pattern.origins is not None
        origins = np.zeros((1, 3), dtype=np.float32) if pattern.origins is None else pattern.origins
        self.origins = wp.array(origins, dtype=wp.vec3, device=scene.device)
        self.align_mode = ("full", "yaw", "world").index(pattern.align)  # raykernels._align_quat
        self.out = wp.empty(self.n, dtype=float, device=scene.device)


class _RobotMesh:
    def __init__(
        self,
        wp: Any,
        device: Any,
        parts: list[tuple[np.ndarray, np.ndarray, int]],
        get_link_transforms: Callable[[], np.ndarray | None],
        kernels: Any,
    ) -> None:
        self.wp, self.get_link_transforms = wp, get_link_transforms
        v, t = merge([(lv, lt) for lv, lt, _ in parts])
        link = np.concatenate([np.full(len(lv), li, dtype=np.int32) for lv, _, li in parts])
        self.triangles = len(t)
        self.local = wp.array(v.astype(np.float32), dtype=wp.vec3, device=device)
        self.link = wp.array(link, dtype=wp.int32, device=device)
        self.mesh = wp.Mesh(
            points=wp.array(v.astype(np.float32), dtype=wp.vec3, device=device),
            indices=wp.array(t.astype(np.int32).ravel(), dtype=int, device=device),
        )
        self.device = device
        self._poses: Any = None
        self._poses_n = 0
        self.move(kernels)

    def move(self, kernels: Any) -> None:
        tf = self.get_link_transforms()
        if tf is None:
            return
        wp = self.wp
        tf_arr = np.ascontiguousarray(tf, dtype=np.float32)
        if self._poses is None or len(tf_arr) != self._poses_n:
            self._poses = wp.array(tf_arr, dtype=wp.transform, device=self.device)
            self._poses_n = len(tf_arr)
        else:
            wp.copy(self._poses, wp.from_numpy(tf_arr, dtype=wp.transform, device="cpu"))
        wp.launch(
            kernels.place,
            dim=len(self.local),
            device=self.device,
            inputs=[self.local, self.link, self._poses, self.mesh.points],
        )
        self.mesh.refit()
