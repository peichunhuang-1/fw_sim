"""rayscene's warp kernels (imported only when a warp RayScene is made: warp is in Isaac and Genesis)."""

from typing import Any

import numpy as np
import warp as wp  # pyright: ignore[reportMissingImports]


@wp.func
def _align_quat(q: wp.quat, align_mode: int) -> wp.quat:
    """0: full sensor quaternion, 1: yaw-only quaternion, 2: world identity."""
    if align_mode == 0:
        return q
    if align_mode == 2:
        return wp.quat(0.0, 0.0, 0.0, 1.0)
    yaw = wp.atan2(2.0 * (q[3] * q[2] + q[0] * q[1]), 1.0 - 2.0 * (q[1] * q[1] + q[2] * q[2]))
    h = 0.5 * yaw
    return wp.quat(0.0, 0.0, wp.sin(h), wp.cos(h))


@wp.func
def _jitter_dir(d: wp.vec3, angle_sigma: float, seed: int, tid: int) -> wp.vec3:
    """Isotropic Gaussian tangent-plane angular perturbation on unit direction `d`."""
    if angle_sigma <= 0.0 or seed == 0:
        return d
    state = wp.rand_init(seed, tid)
    ref = wp.vec3(0.0, 0.0, 1.0)
    if wp.abs(d[2]) >= 0.9:
        ref = wp.vec3(1.0, 0.0, 0.0)
    u = wp.normalize(wp.cross(d, ref))
    v = wp.cross(d, u)
    du = wp.randn(state) * angle_sigma
    dv = wp.randn(state) * angle_sigma
    return wp.normalize(d + u * du + v * dv)


@wp.kernel
def place(
    local: wp.array(dtype=wp.vec3),
    link: wp.array(dtype=wp.int32),
    poses: wp.array(dtype=wp.transform),
    out: wp.array(dtype=wp.vec3),
):
    """A robot's vertices, each from its link's frame into the world at that link's pose."""
    i = wp.tid()
    out[i] = wp.transform_point(poses[link[i]], local[i])


@wp.kernel
def cast(
    ids: wp.array(dtype=wp.uint64),
    has_static: int,
    robots: int,
    skip: int,
    frame: wp.transform,
    dirs: wp.array(dtype=wp.vec3),
    table_len: int,
    offset: int,
    stride: int,
    has_origins: int,
    origins: wp.array(dtype=wp.vec3),
    align_mode: int,
    rmin: float,
    rmax: float,
    angle_sigma: float,
    noise_seed: int,
    out: wp.array(dtype=float),
):
    """Ray i along `dirs[(offset + i * stride) % table_len]` from range_min out: nearest hit range, or -1.

    Supports zero-copy rolling scan tables (Livox), multi-origin height scanners (`has_origins == 1` with
    `align_mode` 0=full / 1=yaw / 2=world), optional self-occlusion (`skip == -1` hits own robot), and GPU
    angular jitter (`angle_sigma > 0` and `noise_seed != 0`).
    """
    i = wp.tid()
    idx = (offset + i * stride) % table_len
    local_d = _jitter_dir(dirs[idx], angle_sigma, noise_seed, i)
    q = _align_quat(wp.transform_get_rotation(frame), align_mode)
    p = wp.transform_get_translation(frame)
    d = wp.quat_rotate(q, local_d)
    base_o = p
    if has_origins == 1:
        base_o = p + wp.quat_rotate(q, origins[i])
    o = base_o
    best = rmax
    hit = int(0)  # noqa: UP018 (explicit int type for Warp kernel)
    for m in range(1 - has_static, robots + 1):
        if m != skip:
            q_hit = wp.mesh_query_ray(ids[m], o, d, best)
            if q_hit.result:
                best = q_hit.t
                hit = 1
    if hit == 1 and best >= rmin:
        out[i] = best
    else:
        out[i] = -1.0


def warm_up(device: Any) -> None:
    """Compile both kernels now (warp compiles at a kernel's first launch: about a second, cached after)."""
    ids = wp.zeros(1, dtype=wp.uint64, device=device)
    dirs = wp.array(np.array([[1.0, 0.0, 0.0]], dtype=np.float32), dtype=wp.vec3, device=device)
    origins = wp.zeros(1, dtype=wp.vec3, device=device)
    out = wp.empty(1, dtype=float, device=device)
    ident = wp.transform(wp.vec3(0.0, 0.0, 0.0), wp.quat(0.0, 0.0, 0.0, 1.0))
    wp.launch(
        cast,
        dim=1,
        device=device,
        inputs=[ids, 0, 0, -1, ident, dirs, 1, 0, 1, 0, origins, 0, 0.1, 1.0, 0.0, 0, out],
    )
    pts = wp.zeros(1, dtype=wp.vec3, device=device)
    wp.launch(
        place,
        dim=1,
        device=device,
        inputs=[
            pts,
            wp.zeros(1, dtype=wp.int32, device=device),
            wp.zeros(1, dtype=wp.transform, device=device),
            pts,
        ],
    )
    wp.synchronize_device(device)
