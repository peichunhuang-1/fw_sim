"""rayscene's warp kernels (imported only when a lidar's scene is made: warp is in Isaac, not in the tests' image)."""

from typing import Any

import numpy as np
import warp as wp  # pyright: ignore[reportMissingImports]


@wp.kernel
def place(local: wp.array(dtype=wp.vec3), link: wp.array(dtype=wp.int32), poses: wp.array(dtype=wp.transform),
          out: wp.array(dtype=wp.vec3)):
    """A robot's vertices, each from its link's frame into the world at that link's pose."""
    i = wp.tid()
    out[i] = wp.transform_point(poses[link[i]], local[i])


@wp.kernel
def cast(ids: wp.array(dtype=wp.uint64), has_static: int, robots: int, skip: int, frame: wp.transform,
         dirs: wp.array(dtype=wp.vec3), rmin: float, rmax: float, out: wp.array(dtype=float)):
    """Ray i along dirs[i] (in the frame) from range_min out: the nearest hit's range from the frame, or -1.
    ids[0] is the static mesh (when has_static), ids[1..robots] the robots' meshes; ids[skip] is not looked at."""
    i = wp.tid()
    d = wp.transform_vector(frame, dirs[i])
    o = wp.transform_get_translation(frame) + d * rmin
    best = rmax - rmin
    hit = int(0)  # noqa: UP018 (explicit int type for Warp kernel)
    for m in range(1 - has_static, robots + 1):
        if m != skip:
            q = wp.mesh_query_ray(ids[m], o, d, best)
            if q.result:
                best = q.t
                hit = 1
    if hit == 1:
        out[i] = best + rmin
    else:
        out[i] = -1.0


def warm_up(device: Any) -> None:
    """Compile both kernels now (warp compiles at a kernel's first launch: about a second, cached after)."""
    ids = wp.zeros(1, dtype=wp.uint64, device=device)
    dirs = wp.array(np.array([[1.0, 0.0, 0.0]], dtype=np.float32), dtype=wp.vec3, device=device)
    out = wp.empty(1, dtype=float, device=device)
    ident = wp.transform(wp.vec3(0.0, 0.0, 0.0), wp.quat(0.0, 0.0, 0.0, 1.0))
    wp.launch(cast, dim=1, device=device, inputs=[ids, 0, 0, -1, ident, dirs, 0.1, 1.0, out])
    pts = wp.zeros(1, dtype=wp.vec3, device=device)
    wp.launch(place, dim=1, device=device, inputs=[pts, wp.zeros(1, dtype=wp.int32, device=device),
                                                   wp.zeros(1, dtype=wp.transform, device=device), pts])
    wp.synchronize_device(device)
