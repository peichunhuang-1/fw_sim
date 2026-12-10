"""Simulator-agnostic sensor math shared across Isaac Sim, Genesis, MuJoCo, and Mock backends.

Centralizes GPS WGS84 conversion + noise, odometry origin tracking, and false-color depth mapping
so sensor semantics remain identical regardless of which physics engine runs underneath.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

from .. import kinematics as km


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
