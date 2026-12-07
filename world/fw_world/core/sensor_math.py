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


def turbo_lut() -> np.ndarray:
    """256x3 uint8 Turbo false-color LUT (near=blue, far=red) for depth visualization."""
    x = np.linspace(0.0, 1.0, 256)
    r = np.clip(0.1357 + x * (4.6154 + x * (-42.6603 + x * (132.1311 + x * (-152.9424 + x * 59.2864)))), 0.0, 1.0)
    g = np.clip(0.0914 + x * (2.1942 + x * (4.8430 + x * (-14.1850 + x * (4.2773 + x * 2.8296)))), 0.0, 1.0)
    b = np.clip(0.1067 + x * (12.6419 + x * (-60.5820 + x * (110.3628 + x * (-89.9031 + x * 27.3482)))), 0.0, 1.0)
    return (np.stack([r, g, b], axis=-1) * 255.0).astype(np.uint8)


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
