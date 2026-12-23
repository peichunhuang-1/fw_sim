"""A robot's lidar: where its rays go from scan to scan, their noise, and the points they hit. The same on every
simulator, which only casts the rays: with warp against the collision shapes (`cast`, rayscene.py), or its own way
along `world_rays`."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np

from . import robot_schema
from .core.sensor_math import align_quat, apply_lidar_noise, inverse_rotate_many, perturb_ray_dirs, rotate_many
from .lidar_patterns import build_lidar_pattern


class Lidar:
    def __init__(
        self,
        name: str,
        entry: dict[str, Any],
        ns: str,
        *,
        auto_fetch: bool = True,
        cache_dir: Path | str | None = None,
    ) -> None:
        """`entry`: a checked robot.yaml entry (robot_schema.check_lidar); auto_fetch, cache_dir: of a Livox scan table."""
        self.name, self.entry, self.ns = name, entry, ns
        self.pattern = build_lidar_pattern(entry, auto_fetch=auto_fetch, cache_dir=cache_dir)
        self.n = self.pattern.n
        self.rmin, self.rmax = robot_schema.lidar_range_bounds(entry)
        self.self_occlusion = bool(entry.get("self_occlusion"))
        self.noise_range, self.noise_range_scale, self.noise_angle_deg, self.noise_dropout = robot_schema.lidar_noise(
            entry
        )
        self._rays: Any = None  # the pattern where warp casts it (rayscene.Rays)
        self._offset = 0  # of the last scan in the pattern's table
        self._dirs: np.ndarray | None = None  # its directions, when they are not the pattern's own
        self._q = np.array([0.0, 0.0, 0.0, 1.0])  # the frame's rotation then (xyzw)

    def reset(self) -> None:
        self.pattern.reset()

    def world_rays(
        self, p: np.ndarray, q: np.ndarray, rng: np.random.Generator | None = None
    ) -> tuple[np.ndarray, np.ndarray]:
        """The next scan's rays in the world, from a frame at pose (p, q): where they start, (3,) when all do at one
        point, else (n, 3), and their directions (n, 3). `rng` draws the angular noise."""
        self._offset, self._q = self.pattern.advance(), np.asarray(q, dtype=float)
        dirs = self.pattern.dirs(self._offset)
        if self.noise_angle_deg > 0.0 and rng is not None:
            dirs = perturb_ray_dirs(dirs, self.noise_angle_deg, rng)
        self._dirs = dirs
        turn = align_quat(q, self.pattern.align)
        origins = self.pattern.origins
        start = np.asarray(p, dtype=float)
        return start if origins is None else start + rotate_many(turn, origins), rotate_many(turn, dirs)

    def cast(
        self, scene: Any, p: np.ndarray, q: np.ndarray, k: int, rng: np.random.Generator | None = None
    ) -> np.ndarray:
        """Ranges (inf: nothing within range_max) along the next scan's rays from a frame at pose (p, q) in `scene`
        (rayscene.RayScene), whose robots are where they are at step k."""
        if self._rays is None or self._rays.scene is not scene:
            self._rays = scene.rays(self.pattern)
        self._offset, self._dirs, self._q = self.pattern.advance(), None, np.asarray(q, dtype=float)
        noisy = self.noise_angle_deg > 0.0 and rng is not None
        scene.move(k)
        return scene.cast(
            self._rays,
            p,
            q,
            self.rmin,
            self.rmax,
            None if self.self_occlusion else self.ns,
            offset=self._offset,
            angle_sigma=math.radians(self.noise_angle_deg) if noisy else 0.0,
            noise_seed=int(rng.integers(1, 2**31 - 1)) if noisy and rng is not None else 0,
        )

    def apply_noise(self, ranges: np.ndarray, rng: np.random.Generator | None = None) -> np.ndarray:
        """The noise of the ranges themselves, and the rays that got no answer."""
        return apply_lidar_noise(
            ranges,
            self.rmin,
            self.rmax,
            range_sigma=self.noise_range,
            range_scale=self.noise_range_scale,
            dropout=self.noise_dropout,
            rng=rng,
        )

    def points(self, ranges: np.ndarray) -> np.ndarray:
        """Where the last scan's rays hit, (hits, 3) float32 in the lidar's frame."""
        hit = np.isfinite(ranges)
        dirs = self.pattern.dirs(self._offset) if self._dirs is None else self._dirs
        out = dirs[hit] * ranges[hit, None]
        origins, align = self.pattern.origins, self.pattern.align
        if origins is not None:
            out = out + origins[hit]
            if align != "full":  # the rays did not turn with the frame as a whole
                out = inverse_rotate_many(self._q, rotate_many(align_quat(self._q, align), out))
        return np.ascontiguousarray(out, dtype=np.float32)
