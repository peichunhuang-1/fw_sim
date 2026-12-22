"""The lidar's world, on the GPU (warp): the collision shapes as triangle meshes, and rays cast against them.

The shapes (box, cylinder, sphere, capsule, cone, plane, mesh) are numpy only and tested on their own
(tests/test_rayscene.py); warp is imported only when a scene is made.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any

import numpy as np

PLANE_HALF = 1.0e4  # m: a collision plane is a square this far out from its origin on each side
SEGMENTS = 24  # around a cylinder, cone, sphere or capsule


# -- shapes: (vertices (V, 3) float, triangles (T, 3) int) in the prim's own frame --------------------------------


def _axis(v: np.ndarray, axis: str) -> np.ndarray:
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
    return _axis(v, axis), t


def cone(radius: float, height: float, axis: str = "Z", n: int = SEGMENTS) -> tuple[np.ndarray, np.ndarray]:
    """A cone of `height` along `axis`, centred on the origin (base at -height/2, apex at +height/2)."""
    v = np.vstack([_ring(radius, -height / 2, n), [[0, 0, height / 2], [0, 0, -height / 2]]])
    i = np.arange(n)
    j = (i + 1) % n
    t = np.vstack([np.stack([i, j, np.full(n, n)], 1), np.stack([np.full(n, n + 1), j, i], 1)])
    return _axis(v, axis), t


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
    """A capsule: a cylinder of `height` along `axis` with a half sphere on each end."""
    parts = [
        cylinder(radius, height, "Z", n),
        sphere(radius, (0, 0, -height / 2), n),
        sphere(radius, (0, 0, height / 2), n),
    ]
    v, t = merge(parts)
    return _axis(v, axis), t


def plane(axis: str = "Z", half: float = PLANE_HALF) -> tuple[np.ndarray, np.ndarray]:
    """A collision plane through the origin, normal to `axis`: a square of `half`."""
    v = np.array([[-half, -half, 0], [half, -half, 0], [half, half, 0], [-half, half, 0]], dtype=float)
    return _axis(v, axis), np.array([[0, 1, 2], [0, 2, 3]])


def mesh(points: Any, counts: Sequence[int], indices: Sequence[int]) -> tuple[np.ndarray, np.ndarray]:
    """A polygon mesh (USD's points, faceVertexCounts, faceVertexIndices), each face a fan of triangles."""
    t: list[list[int]] = []
    at = 0
    for c in counts:
        f = indices[at : at + c]
        t += [[f[0], f[k], f[k + 1]] for k in range(1, c - 1)]
        at += c
    return np.asarray(points, dtype=float).reshape(-1, 3), np.asarray(t, dtype=int).reshape(-1, 3)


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


# -- from USD -----------------------------------------------------------------------------------------------------


def prim_shape(prim: Any) -> tuple[np.ndarray, np.ndarray] | None:
    """The triangles of one collision prim in its own frame, or None for a type that is not a shape here."""
    from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

    def _attr(name: str, default: Any) -> Any:
        if prim.HasAttribute(name):
            val = prim.GetAttribute(name).Get()
            if val is not None:
                return val
        return default

    axis = str(_attr("axis", "Z"))
    if prim.IsA(UsdGeom.Cube):
        s = float(_attr("size", 2.0)) / 2
        return box((s, s, s))
    if prim.IsA(UsdGeom.Sphere):
        return sphere(float(_attr("radius", 1.0)))
    if prim.IsA(UsdGeom.Capsule):
        return capsule(float(_attr("radius", 0.5)), float(_attr("height", 1.0)), axis)
    if prim.IsA(UsdGeom.Cylinder):
        return cylinder(float(_attr("radius", 1.0)), float(_attr("height", 2.0)), axis)
    if prim.IsA(UsdGeom.Cone):
        return cone(float(_attr("radius", 1.0)), float(_attr("height", 2.0)), axis)
    if prim.IsA(UsdGeom.Plane):
        return plane(axis)
    if prim.IsA(UsdGeom.Mesh):
        m = UsdGeom.Mesh(prim)
        pts = m.GetPointsAttr().Get()
        counts = m.GetFaceVertexCountsAttr().Get()
        idx = m.GetFaceVertexIndicesAttr().Get()
        if not pts or not counts or not idx:
            return None
        return mesh(np.asarray(pts), list(counts), list(idx))
    return None


def colliders(stage: Any, root: str = "/") -> list[tuple[Any, Any]]:
    """(prim, its rigid-body ancestor or None) for every prim under `root` that collides."""
    from pxr import Usd, UsdPhysics  # pyright: ignore[reportMissingImports]

    out: list[tuple[Any, Any]] = []
    start = stage.GetPrimAtPath(root)
    for p in Usd.PrimRange(start, Usd.TraverseInstanceProxies()):
        if not p.HasAPI(UsdPhysics.CollisionAPI):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
            continue
        en = p.GetAttribute("physics:collisionEnabled")
        if en and en.Get() is False:
            continue
        body = p
        while body and body.IsValid() and not body.HasAPI(UsdPhysics.RigidBodyAPI):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
            body = body.GetParent()
        out.append((p, body if body and body.IsValid() else None))
    return out


def _matrix(cache: Any, prim: Any) -> np.ndarray:
    return np.array(cache.GetLocalToWorldTransform(prim), dtype=float)


class RayScene:
    """The world's collision shapes as warp meshes (shared by Isaac Sim and Genesis)."""

    def __init__(self, log: Callable[..., None]) -> None:
        import warp as wp  # pyright: ignore[reportMissingImports]

        self.wp, self.log = wp, log
        wp.init()
        self.device = wp.get_preferred_device()
        self.k: int | None = None
        self.static: Any = None
        self.robots: dict[str, _RobotMesh] = {}
        self.ids: Any = None
        self.order: list[str] = []
        self.triangles = 0
        self.dummy_origins = wp.zeros(1, dtype=wp.vec3, device=self.device)
        from . import raykernels

        self.kernels = raykernels
        raykernels.warm_up(self.device)

    def build_meshes(
        self,
        static_parts: Sequence[tuple[np.ndarray, np.ndarray]],
        robot_specs: dict[str, tuple[list[tuple[np.ndarray, np.ndarray, int]], Callable[[], np.ndarray | None]]],
    ) -> None:
        """Build Warp BVH meshes from engine-agnostic `(static_parts, robot_specs)`.

        Each entry in `robot_specs` maps an owner key (`ns`, or internal dynamic object key) to
        `(parts, get_link_transforms)`, where `parts` is a list of `(local_vertices, triangles, link_index)`
        and `get_link_transforms()` returns `(L, 7)` float32 `[px, py, pz, qx, qy, qz, qw]`.
        """
        wp = self.wp
        v, t = merge(static_parts)
        self.static = self._mesh(v, t) if len(t) else None
        self.robots = {}
        for owner, (parts, get_tf) in robot_specs.items():
            if parts:
                self.robots[owner] = _RobotMesh(wp, self.device, parts, get_tf, self.kernels)
        self.order = sorted(self.robots)
        ids = ([self.static.id] if self.static is not None else [0]) + [self.robots[ns].mesh.id for ns in self.order]
        self.ids = wp.array(np.array(ids, dtype=np.uint64), dtype=wp.uint64, device=self.device)
        self.k = None
        self.triangles = len(t) + sum(r.triangles for r in self.robots.values())
        self.log(
            f"lidar scene: {self.triangles} triangles ({len(t)} static; dynamic "
            f"{', '.join(f'{ns} {self.robots[ns].triangles}' for ns in self.order) or 'none'}), on {self.device}"
        )

    def build(self, stage: Any, sensors: dict[str, Any]) -> None:
        """Turn a USD stage's colliders into meshes. sensors: ns -> InstanceSensors (bound: view, link_paths)."""
        from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

        cache = UsdGeom.XformCache()
        prims = {ns: s.inst.prim for ns, s in sensors.items()}
        static: list[tuple[np.ndarray, np.ndarray]] = []
        robot_parts: dict[str, list[tuple[np.ndarray, np.ndarray, int]]] = {ns: [] for ns in prims}
        for prim, body in colliders(stage):
            shape = prim_shape(prim)
            if shape is None:
                self.log(
                    f"lidar: the collider {prim.GetPath()} ({prim.GetTypeName()}) is not a shape the lidar sees", "warn"
                )
                continue
            path = str(prim.GetPath())
            owner = next((ns for ns, root in prims.items() if path == root or path.startswith(root + "/")), None)
            v, t = shape
            world = transform(v, _matrix(cache, prim))
            s = sensors.get(owner) if owner is not None else None
            if owner is None or s is None or s.view is None or body is None or str(body.GetPath()) not in s.link_paths:
                static.append((world, t))
                continue
            inv = np.linalg.inv(_matrix(cache, body))
            robot_parts[owner].append((transform(world, inv), t, s.link_paths.index(str(body.GetPath()))))

        robot_specs: dict[str, tuple[list[tuple[np.ndarray, np.ndarray, int]], Callable[[], np.ndarray | None]]] = {}
        for ns, parts in robot_parts.items():
            if not parts:
                continue
            s_obj = sensors[ns]

            def _get_tf(_s: Any = s_obj) -> np.ndarray | None:
                if _s.view is None:
                    return None
                return np.asarray(_s.view.get_link_transforms(), dtype=np.float32)[0]

            robot_specs[ns] = (parts, _get_tf)
        self.build_meshes(static, robot_specs)

    def _mesh(self, v: np.ndarray, t: np.ndarray) -> Any:
        wp = self.wp
        return wp.Mesh(
            points=wp.array(v.astype(np.float32), dtype=wp.vec3, device=self.device),
            indices=wp.array(t.astype(np.int32).ravel(), dtype=int, device=self.device),
        )

    def move(self, k: int) -> None:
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
        own: str,
        *,
        self_occlusion: bool = False,
        offset: int = 0,
        stride: int = 1,
        angle_sigma: float = 0.0,
        noise_seed: int = 0,
    ) -> np.ndarray:
        wp = self.wp
        skip = -1 if self_occlusion else (self.order.index(own) + 1 if own in self.robots else -1)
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
                int(stride),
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
        r: np.ndarray = rays.out.numpy()
        r[r < 0] = np.inf
        return r


class Rays:
    """A lidar's ray table on the Warp device (static, rolling, or multi-origin height_scanner) and its range buffer."""

    def __init__(
        self,
        scene: RayScene,
        dirs: np.ndarray,
        *,
        n_out: int | None = None,
        origins: np.ndarray | None = None,
        align: str = "full",
    ) -> None:
        wp = scene.wp
        dirs_arr = np.ascontiguousarray(dirs, dtype=np.float32)
        self.table_len = len(dirs_arr)
        self.n = int(n_out) if n_out is not None else self.table_len
        self.dirs = wp.array(dirs_arr, dtype=wp.vec3, device=scene.device)
        self.has_origins = origins is not None
        if origins is not None:
            self.origins = wp.array(np.ascontiguousarray(origins, dtype=np.float32), dtype=wp.vec3, device=scene.device)
        else:
            self.origins = scene.dummy_origins
        self.align_mode = {"full": 0, "yaw": 1, "world": 2}.get(align, 0)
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
        self.move(kernels)

    def move(self, kernels: Any) -> None:
        tf = self.get_link_transforms()
        if tf is None:
            return
        wp = self.wp
        poses = wp.array(np.ascontiguousarray(tf, dtype=np.float32), dtype=wp.transform, device=self.device)
        wp.launch(
            kernels.place,
            dim=len(self.local),
            device=self.device,
            inputs=[self.local, self.link, poses, self.mesh.points],
        )
        self.mesh.refit()
