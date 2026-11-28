"""The lidar's world, on the GPU (warp): the collision shapes as triangle meshes, and rays cast against them.

What a lidar hits is what PhysX collides with: every prim with UsdPhysics.CollisionAPI (and collision enabled),
turned into triangles once, when the world binds its sensors (a robot or a box added or removed, a reset).
  - Shapes that belong to no robot (the ground, boxes) make one static mesh, in world coordinates. The ground's
    collision Plane is infinite in PhysX: here it is a square of PLANE_HALF on each side.
  - Each robot makes one mesh of its own, whose vertices ride on the links they belong to (the prim's nearest
    rigid-body ancestor). At a step where some lidar is due, every robot's mesh is moved to its links' poses from
    PhysX (one kernel) and its BVH refit: so a scan is the scene of its own step.
  - A lidar's rays are cast against every mesh but its own robot's (as with PhysX raycasts before: a lidar does not
    see the robot it is mounted on), from range_min along each ray to range_max.
Mesh colliders are hit as their triangles (PhysX may collide with a convex approximation of them).

The shapes (box, cylinder, sphere, capsule, cone, plane, mesh) are numpy only and tested on their own
(tests/test_rayscene.py); warp is imported only when a scene is made.
"""

import math

import numpy as np

PLANE_HALF = 1.0e4  # m: a collision plane is a square this far out from its origin on each side
SEGMENTS = 24  # around a cylinder, cone, sphere or capsule


# -- shapes: (vertices (V, 3) float, triangles (T, 3) int) in the prim's own frame --------------------------------

def _axis(v, axis):
    """Vertices made along z, turned so that z is `axis` (a cyclic permutation of the coordinates: a rotation)."""
    if axis == "X":
        return v[:, [2, 0, 1]]
    if axis == "Y":
        return v[:, [1, 2, 0]]
    return v


def box(half):
    """A box of half sizes (hx, hy, hz) around the origin."""
    h = np.asarray(half, dtype=float)
    v = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], dtype=float) * h
    t = np.array([[0, 3, 2], [0, 1, 3], [4, 7, 5], [4, 6, 7],   # x- x+, facing out
                  [0, 5, 1], [0, 4, 5], [2, 7, 6], [2, 3, 7],   # y- y+
                  [0, 6, 4], [0, 2, 6], [1, 7, 3], [1, 5, 7]])  # z- z+
    return v, t


def _ring(r, z, n):
    a = 2 * math.pi * np.arange(n) / n
    return np.stack([r * np.cos(a), r * np.sin(a), np.full(n, z)], axis=1)


def cylinder(radius, height, axis="Z", n=SEGMENTS):
    """A cylinder of `height` along `axis`, centred on the origin, as an n-sided prism with its two caps."""
    v = np.vstack([_ring(radius, -height / 2, n), _ring(radius, height / 2, n), [[0, 0, -height / 2], [0, 0, height / 2]]])
    i = np.arange(n)
    j = (i + 1) % n
    t = np.vstack([np.stack([i, j, n + j], 1), np.stack([i, n + j, n + i], 1),   # side
                   np.stack([np.full(n, 2 * n), j, i], 1), np.stack([np.full(n, 2 * n + 1), n + i, n + j], 1)])  # caps
    return _axis(v, axis), t


def cone(radius, height, axis="Z", n=SEGMENTS):
    """A cone of `height` along `axis`, centred on the origin (base at -height/2, apex at +height/2)."""
    v = np.vstack([_ring(radius, -height / 2, n), [[0, 0, height / 2], [0, 0, -height / 2]]])
    i = np.arange(n)
    j = (i + 1) % n
    t = np.vstack([np.stack([i, j, np.full(n, n)], 1), np.stack([np.full(n, n + 1), j, i], 1)])
    return _axis(v, axis), t


def sphere(radius, centre=(0.0, 0.0, 0.0), n=SEGMENTS):
    """A UV sphere: n segments around, n/2 from pole to pole."""
    rows = max(2, n // 2)
    v = [[0, 0, -radius]]
    for k in range(1, rows):
        el = -math.pi / 2 + math.pi * k / rows
        v.extend(_ring(radius * math.cos(el), radius * math.sin(el), n))
    v.append([0, 0, radius])
    v = np.asarray(v, dtype=float) + np.asarray(centre, dtype=float)
    top = len(v) - 1
    t = []
    for c in range(n):
        d = (c + 1) % n
        t.append([0, 1 + d, 1 + c])
        for k in range(rows - 2):
            a, b = 1 + k * n, 1 + (k + 1) * n
            t += [[a + c, a + d, b + d], [a + c, b + d, b + c]]
        last = 1 + (rows - 2) * n
        t.append([last + c, last + d, top])
    return v, np.asarray(t)


def capsule(radius, height, axis="Z", n=SEGMENTS):
    """A capsule: a cylinder of `height` along `axis` with a half sphere on each end (whole spheres: the overlap
    inside does not change what a ray hits first)."""
    parts = [cylinder(radius, height, "Z", n), sphere(radius, (0, 0, -height / 2), n), sphere(radius, (0, 0, height / 2), n)]
    v, t = merge(parts)
    return _axis(v, axis), t


def plane(axis="Z", half=PLANE_HALF):
    """A collision plane through the origin, normal to `axis` (PhysX's is infinite): a square of `half`."""
    v = np.array([[-half, -half, 0], [half, -half, 0], [half, half, 0], [-half, half, 0]], dtype=float)
    return _axis(v, axis), np.array([[0, 1, 2], [0, 2, 3]])


def mesh(points, counts, indices):
    """A polygon mesh (USD's points, faceVertexCounts, faceVertexIndices), each face a fan of triangles."""
    t, at = [], 0
    for c in counts:
        f = indices[at:at + c]
        t += [[f[0], f[k], f[k + 1]] for k in range(1, c - 1)]
        at += c
    return np.asarray(points, dtype=float).reshape(-1, 3), np.asarray(t, dtype=int).reshape(-1, 3)


def merge(parts):
    """Several (vertices, triangles) as one."""
    vs, ts, at = [], [], 0
    for v, t in parts:
        vs.append(v)
        ts.append(np.asarray(t) + at)
        at += len(v)
    if not vs:
        return np.zeros((0, 3)), np.zeros((0, 3), dtype=int)
    return np.vstack(vs), np.vstack(ts)


def transform(v, m):
    """Vertices through a 4x4 matrix in USD's row-vector convention (p' = [p 1] m)."""
    m = np.asarray(m, dtype=float)
    return v @ m[:3, :3] + m[3, :3]


# -- from USD -----------------------------------------------------------------------------------------------------

def prim_shape(prim):
    """The triangles of one collision prim in its own frame, or None for a type that is not a shape here."""
    from pxr import UsdGeom

    get = lambda name, default: prim.GetAttribute(name).Get() if prim.HasAttribute(name) and prim.GetAttribute(name).Get() is not None else default  # noqa: E731
    axis = get("axis", "Z")
    if prim.IsA(UsdGeom.Cube):
        s = float(get("size", 2.0)) / 2
        return box((s, s, s))
    if prim.IsA(UsdGeom.Sphere):
        return sphere(float(get("radius", 1.0)))
    if prim.IsA(UsdGeom.Capsule):
        return capsule(float(get("radius", 0.5)), float(get("height", 1.0)), axis)
    if prim.IsA(UsdGeom.Cylinder):
        return cylinder(float(get("radius", 1.0)), float(get("height", 2.0)), axis)
    if prim.IsA(UsdGeom.Cone):
        return cone(float(get("radius", 1.0)), float(get("height", 2.0)), axis)
    if prim.IsA(UsdGeom.Plane):
        return plane(axis)
    if prim.IsA(UsdGeom.Mesh):
        m = UsdGeom.Mesh(prim)
        pts, counts, idx = m.GetPointsAttr().Get(), m.GetFaceVertexCountsAttr().Get(), m.GetFaceVertexIndicesAttr().Get()
        if not pts or not counts or not idx:
            return None
        return mesh(np.asarray(pts), list(counts), list(idx))
    return None


def colliders(stage, root="/"):
    """(prim, its rigid-body ancestor or None) for every prim under `root` that collides."""
    from pxr import Usd, UsdPhysics

    out = []
    start = stage.GetPrimAtPath(root)
    for p in Usd.PrimRange(start, Usd.TraverseInstanceProxies()):
        if not p.HasAPI(UsdPhysics.CollisionAPI):
            continue
        en = p.GetAttribute("physics:collisionEnabled")
        if en and en.Get() is False:
            continue
        body = p
        while body and body.IsValid() and not body.HasAPI(UsdPhysics.RigidBodyAPI):
            body = body.GetParent()
        out.append((p, body if body and body.IsValid() else None))
    return out


def _matrix(cache, prim):
    return np.array(cache.GetLocalToWorldTransform(prim), dtype=float)


class RayScene:
    """The world's collision shapes as warp meshes (see the module's docstring)."""

    def __init__(self, log):
        import warp as wp

        self.wp, self.log = wp, log
        wp.init()
        self.device = wp.get_preferred_device()
        self.k = None  # the step the robots' meshes were last moved to
        self.static = None  # wp.Mesh of the shapes that belong to no robot
        self.robots = {}  # ns -> _RobotMesh
        self.ids = None  # wp.array of mesh ids: [static, robot...]
        self.order = []  # ns of each robot mesh in ids[1:]
        self.triangles = 0
        from . import raykernels

        self.kernels = raykernels
        raykernels.warm_up(self.device)  # compiled here, at the first bind, not at the first scan

    def build(self, stage, sensors):
        """Turn the stage's colliders into meshes. sensors: ns -> InstanceSensors (bound: view, link_paths)."""
        from pxr import UsdGeom

        wp = self.wp
        cache = UsdGeom.XformCache()
        prims = {ns: s.inst.prim for ns, s in sensors.items()}
        static, robot_parts = [], {ns: [] for ns in prims}
        for prim, body in colliders(stage):
            shape = prim_shape(prim)
            if shape is None:
                self.log(f"lidar: the collider {prim.GetPath()} ({prim.GetTypeName()}) is not a shape the lidar sees", "warn")
                continue
            path = str(prim.GetPath())
            owner = next((ns for ns, root in prims.items() if path == root or path.startswith(root + "/")), None)
            v, t = shape
            world = transform(v, _matrix(cache, prim))
            s = sensors.get(owner)
            if owner is None or s is None or s.view is None or body is None or str(body.GetPath()) not in s.link_paths:
                static.append((world, t))  # a robot not bound (or a part on no link) is where USD has it
                continue
            # in its link's frame: USD has the link where the robot was placed, so is PhysX at that moment
            inv = np.linalg.inv(_matrix(cache, body))
            robot_parts[owner].append((transform(world, inv), t, s.link_paths.index(str(body.GetPath()))))
        v, t = merge(static)
        self.static = self._mesh(v, t) if len(t) else None
        self.robots = {}
        for ns, parts in robot_parts.items():
            if parts:
                self.robots[ns] = _RobotMesh(wp, self.device, parts, sensors[ns], self.kernels)
        self.order = sorted(self.robots)
        ids = ([self.static.id] if self.static is not None else [0]) + [self.robots[ns].mesh.id for ns in self.order]
        self.ids = wp.array(np.array(ids, dtype=np.uint64), dtype=wp.uint64, device=self.device)
        self.k = None
        self.triangles = len(t) + sum(r.triangles for r in self.robots.values())
        self.log(f"lidar scene: {self.triangles} triangles ({len(t)} static; robots {', '.join(f'{ns} {self.robots[ns].triangles}' for ns in self.order) or 'none'}), on {self.device}")

    def _mesh(self, v, t):
        wp = self.wp
        return wp.Mesh(points=wp.array(v.astype(np.float32), dtype=wp.vec3, device=self.device),
                       indices=wp.array(t.astype(np.int32).ravel(), dtype=int, device=self.device))

    def move(self, k):
        """Every robot's mesh to its links' poses at step k (once per step, however many lidars are due)."""
        if k == self.k:
            return
        for r in self.robots.values():
            r.move(self.kernels)
        self.k = k

    def cast(self, rays, frame_p, frame_q, rmin, rmax, own):
        """Ranges (m, from the frame; inf: nothing within rmax) along `rays` (a Rays) from a frame at world pose
        (frame_p, frame_q), seeing every mesh but robot `own`'s."""
        wp = self.wp
        skip = self.order.index(own) + 1 if own in self.robots else -1
        pose = wp.transform(wp.vec3(*[float(x) for x in frame_p]), wp.quat(*[float(x) for x in frame_q]))
        wp.launch(self.kernels.cast, dim=rays.n, device=self.device,
                  inputs=[self.ids, 0 if self.static is None else 1, len(self.order), skip, pose, rays.dirs,
                          float(rmin), float(rmax), rays.out])
        r = rays.out.numpy()
        r[r < 0] = np.inf  # the kernel's -1: nothing within rmax
        return r


class Rays:
    """A lidar's ray directions in its frame, kept on the device, and its ranges' buffer."""

    def __init__(self, scene, dirs):
        wp = scene.wp
        self.n = len(dirs)
        self.dirs = wp.array(np.asarray(dirs, dtype=np.float32), dtype=wp.vec3, device=scene.device)
        self.out = wp.empty(self.n, dtype=float, device=scene.device)


class _RobotMesh:
    def __init__(self, wp, device, parts, sensors, kernels):
        self.wp, self.sensors = wp, sensors
        v, t = merge([(lv, lt) for lv, lt, _ in parts])
        link = np.concatenate([np.full(len(lv), li, dtype=np.int32) for lv, _, li in parts])
        self.triangles = len(t)
        self.local = wp.array(v.astype(np.float32), dtype=wp.vec3, device=device)
        self.link = wp.array(link, dtype=wp.int32, device=device)
        self.mesh = wp.Mesh(points=wp.array(v.astype(np.float32), dtype=wp.vec3, device=device),
                            indices=wp.array(t.astype(np.int32).ravel(), dtype=int, device=device))
        self.device = device
        self.move(kernels)

    def move(self, kernels):
        if self.sensors.view is None:  # being bound again: the mesh stays where it was until the next build
            return
        wp = self.wp
        tf = np.asarray(self.sensors.view.get_link_transforms(), dtype=np.float32)[0]  # (links, 7): p, q xyzw
        poses = wp.array(tf, dtype=wp.transform, device=self.device)
        wp.launch(kernels.place, dim=len(self.local), device=self.device,
                  inputs=[self.local, self.link, poses, self.mesh.points])
        self.mesh.refit()
