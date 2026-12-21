"""Simulator-agnostic sensor math shared across Isaac Sim, Genesis, MuJoCo, and Mock backends.

Centralizes GPS WGS84 conversion + noise, odometry origin tracking, and false-color depth mapping
so sensor semantics remain identical regardless of which physics engine runs underneath.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any, Union

import numpy as np

from .. import kinematics as km

# A quaternion (xyzw): a sequence, or the numpy array the backends read their poses into
Quat = Union[Sequence[float], np.ndarray]


def gps_sample(
    world_pos: Sequence[float],
    geo_origin: Sequence[float],
    sigma_h: float = 0.0,
    sigma_v: float = 0.0,
    rng: np.random.Generator | None = None,
) -> tuple[float, float, float]:
    """Convert world ENU position (m) to noisy WGS84 (lat, lon, alt)."""
    p = np.asarray(world_pos, dtype=float).copy()
    if rng is not None:
        if sigma_h > 0.0:
            p[0] += float(rng.normal(0.0, sigma_h))
            p[1] += float(rng.normal(0.0, sigma_h))
        if sigma_v > 0.0:
            p[2] += float(rng.normal(0.0, sigma_v))
    return km.navsat(p.tolist(), geo_origin)


def odom_relative(
    origin_p: Sequence[float],
    origin_q: Sequence[float],
    p: Sequence[float],
    q: Sequence[float],
) -> tuple[np.ndarray, np.ndarray]:
    """Express world pose (p, q) relative to the odometry origin pose (origin_p, origin_q)."""
    return km.relative(origin_p, origin_q, p, q)


def turbo_lut(n: int = 256) -> np.ndarray:
    """`n`x3 uint8 Turbo false-color LUT (Google's polynomial fit: near=blue, far=red) for depth visualization."""
    t = np.linspace(0.0, 1.0, n)
    r = 0.13572138 + t * (4.61539260 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))))
    g = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))))
    b = 0.10667330 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))))
    return (np.clip(np.stack([r, g, b], axis=1), 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


_TURBO_LUT = turbo_lut()


def colorize_depth(depth_m: np.ndarray, near_m: float = 0.2, far_m: float = 10.0) -> np.ndarray:
    """Map a float32 depth image (metres) to an HxWx3 uint8 RGB false-color image."""
    d = np.asarray(depth_m, dtype=np.float32)
    valid = np.isfinite(d) & (d > 0.0)
    span = max(far_m - near_m, 1e-6)
    norm = np.clip((np.where(valid, d, far_m) - near_m) / span, 0.0, 1.0)
    idx = (norm * 255.0).astype(np.uint8)
    rgb = _TURBO_LUT[idx]
    rgb[~valid] = 0
    return rgb


def camera_hfov(entry: dict[str, Any]) -> float:
    """A camera or depth entry's horizontal field of view (degrees; protocol.camera_model)."""
    from .. import protocol

    return protocol.camera_model(entry)["hfov"]


def vertical_fov(hfov_deg: float, width: int, height: int) -> float:
    """The vertical field of view (degrees) of a pinhole image `width` x `height` whose horizontal one is `hfov_deg`."""
    return math.degrees(2.0 * math.atan(height / width * math.tan(math.radians(hfov_deg) / 2.0)))


def camera_intrinsics(width: int, height: int, hfov_deg: float) -> list[float]:
    """Row-major 3x3 K of a square-pixel pinhole camera centred on its image (sensor_msgs/CameraInfo.k)."""
    f = width / 2.0 / math.tan(math.radians(hfov_deg) / 2.0)
    return [f, 0.0, width / 2.0, 0.0, f, height / 2.0, 0.0, 0.0, 1.0]


def camera_k(entry: dict[str, Any]) -> list[float]:
    """CameraInfo.k of a camera or depth entry (protocol.camera_model: its fov or its intrinsics)."""
    from .. import protocol

    m = protocol.camera_model(entry)
    return [m["fx"], 0.0, m["cx"], 0.0, m["fy"], m["cy"], 0.0, 0.0, 1.0]


def camera_view_spec(ns: str, entry: dict[str, Any]) -> dict[str, Any]:
    """A follow view riding on a camera entry's frame, looking along its +x (REP-103), with its horizontal fov."""
    return {
        "follow": ns,
        "link": entry.get("frame"),
        "mode": "full",
        "offset": [0.0, 0.0, 0.0],
        "look_at": [1.0, 0.0, 0.0],
        "fov": camera_hfov(entry),
    }


class DepthColorizer:
    """Depth to false colour for a viewer, from 0 to the far end of what it sees, smoothed (it does not flicker):
    the same mapping as Isaac's CameraView."""

    def __init__(self) -> None:
        self.far: float | None = None

    def __call__(self, depth_m: np.ndarray) -> np.ndarray:
        d = np.asarray(depth_m, dtype=np.float32)
        seen = d[::4, ::4]
        seen = seen[np.isfinite(seen) & (seen > 0)]
        far = float(seen.max()) if seen.size else 10.0
        self.far = far if self.far is None else self.far + 0.2 * (far - self.far)
        return colorize_depth(d, near_m=0.0, far_m=max(0.5, self.far))


def rotate_many(q: Quat, v: np.ndarray) -> np.ndarray:
    """Every row of `v` (Nx3) rotated by the unit quaternion `q` (xyzw)."""
    x, y, z, w = (float(c) for c in q)
    r = np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
    )
    return np.asarray(v, dtype=float) @ r.T


def inverse_rotate_many(q: Quat, v: np.ndarray) -> np.ndarray:
    """Every row of `v` (Nx3) rotated by the inverse of unit quaternion `q` (xyzw)."""
    x, y, z, w = (float(c) for c in q)
    return rotate_many((-x, -y, -z, w), v)


def yaw_only_quat(q: Quat) -> np.ndarray:
    """Extract the yaw-only rotation quaternion (xyzw) from unit quaternion `q` (xyzw)."""
    x, y, z, w = (float(c) for c in q)
    yaw = math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))
    return np.array([0.0, 0.0, math.sin(yaw / 2.0), math.cos(yaw / 2.0)], dtype=float)


def align_quat(q: Quat, align: str) -> np.ndarray:
    """World rotation quaternion (xyzw) for a height_scanner ray frame (`full`, `yaw`, or `world`)."""
    if align == "full":
        return np.asarray(q, dtype=float)
    if align == "yaw":
        return yaw_only_quat(q)
    return np.array([0.0, 0.0, 0.0, 1.0], dtype=float)


def perturb_ray_dirs(dirs: np.ndarray, angle_deg: float, rng: np.random.Generator | None) -> np.ndarray:
    """Perturb unit ray directions `(N, 3)` by isotropic Gaussian angular noise with sigma `angle_deg` (degrees)."""
    arr = np.asarray(dirs, dtype=np.float32)
    if angle_deg <= 0.0 or rng is None or len(arr) == 0:
        return arr
    sigma = math.radians(float(angle_deg))
    n = len(arr)
    ref = np.where(
        np.abs(arr[:, 2:3]) < 0.9,
        np.array([[0.0, 0.0, 1.0]], dtype=np.float32),
        np.array([[1.0, 0.0, 0.0]], dtype=np.float32),
    )
    u = np.cross(arr, ref)
    u /= np.maximum(np.linalg.norm(u, axis=1, keepdims=True), 1e-12)
    v = np.cross(arr, u)
    du = rng.normal(0.0, sigma, size=(n, 1)).astype(np.float32)
    dv = rng.normal(0.0, sigma, size=(n, 1)).astype(np.float32)
    out = arr + du * u + dv * v
    out /= np.maximum(np.linalg.norm(out, axis=1, keepdims=True), 1e-12)
    return np.ascontiguousarray(out, dtype=np.float32)


def apply_lidar_noise(
    ranges: np.ndarray,
    rmin: float,
    rmax: float,
    *,
    range_sigma: float = 0.0,
    range_scale: float = 0.0,
    dropout: float = 0.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Apply deterministic Gaussian range noise (`sigma = range_sigma + range_scale * d`) and random dropout to `ranges`."""
    arr = np.asarray(ranges, dtype=np.float32)
    if rng is None or (range_sigma <= 0.0 and range_scale <= 0.0 and dropout <= 0.0):
        return arr
    out = arr.copy()
    hit = np.isfinite(out)
    if not hit.any():
        return out
    if range_sigma > 0.0 or range_scale > 0.0:
        d = out[hit]
        sigma = np.float32(range_sigma) + np.float32(range_scale) * d
        noisy = d + rng.normal(0.0, 1.0, size=len(d)).astype(np.float32) * sigma
        noisy[(noisy < rmin) | (noisy > rmax)] = np.inf
        out[hit] = noisy
    if dropout > 0.0:
        hit_now = np.isfinite(out)
        drop = hit_now & (rng.random(len(out)) < dropout)
        out[drop] = np.inf
    return out


def apply_depth_noise(
    depth_m: np.ndarray,
    *,
    rmin: float = 0.0,
    rmax: float | None = None,
    range_sigma: float = 0.0,
    range_scale: float = 0.0,
    dropout: float = 0.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Apply range clamping (`[rmin, rmax]`), Gaussian depth noise (`range_sigma + range_scale * d`), and dropout."""
    arr = np.asarray(depth_m, dtype=np.float32)
    needs_clamp = rmin > 0.0 or rmax is not None
    needs_noise = rng is not None and (range_sigma > 0.0 or range_scale > 0.0 or dropout > 0.0)
    if not needs_clamp and not needs_noise:
        return arr
    out = arr.copy()
    valid = np.isfinite(out) & (out > 0.0)
    if rmin > 0.0:
        valid &= out >= rmin
    if rmax is not None:
        valid &= out <= rmax
    out[~valid] = np.inf
    if needs_noise and valid.any():
        assert rng is not None
        if range_sigma > 0.0 or range_scale > 0.0:
            d = out[valid]
            sigma = np.float32(range_sigma) + np.float32(range_scale) * d
            noisy = d + rng.normal(0.0, 1.0, size=len(d)).astype(np.float32) * sigma
            bad = noisy <= 0.0
            if rmin > 0.0:
                bad |= noisy < rmin
            if rmax is not None:
                bad |= noisy > rmax
            noisy[bad] = np.inf
            out[valid] = noisy
        if dropout > 0.0:
            valid_now = np.isfinite(out)
            drop = valid_now & (rng.random(out.shape) < dropout)
            out[drop] = np.inf
    return out
