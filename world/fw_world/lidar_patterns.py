"""Pure-NumPy LiDAR ray pattern generators aligned with aCodeDog/OmniPerception.

Supports:
- `grid`: uniform spherical grid with symmetric (`fov`, `vertical_fov`) or asymmetric
  (`horizontal_fov_min`/`max`, `vertical_fov_min`/`max`) fields of view.
- Livox non-repetitive rolling scan patterns: `mid360`, `avia`, `horizon`, `hap`, `mid40`, `mid70`, `tele`
  (loaded lazily from `omniperception_store`).
- Traditional spinning LiDAR presets: `hdl64` (Velodyne HDL-64), `vlp32` (Velodyne VLP-32 with non-uniform
  elevation angles), `os128` (Ouster OS-128), `bpearl` (RoboSense RS-Bpearl 360x90 hemisphere).
- `height_scanner`: parallel ray grid with per-ray local origins (`size`, `resolution`, `offset`, `height`,
  `direction`, `align: yaw | full | world`).
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Union

import numpy as np

from .omniperception_store import LIVOX_SPECS, load_livox_unit_dirs

LIVOX_PATTERNS: tuple[str, ...] = tuple(LIVOX_SPECS.keys())
SPINNING_PATTERNS: tuple[str, ...] = ("hdl64", "vlp32", "os128", "bpearl")
LIDAR_PATTERNS: tuple[str, ...] = ("grid", *LIVOX_PATTERNS, *SPINNING_PATTERNS, "height_scanner")
HEIGHT_ALIGN_MODES: tuple[str, ...] = ("yaw", "full", "world")

# Exact elevation angles (degrees) from OmniPerception's SpinningLidarGenerator / BpearlPatternCfg
VLP32_ELEVATIONS_DEG: tuple[float, ...] = (
    -25.0,
    -22.5,
    -20.0,
    -15.0,
    -13.0,
    -10.0,
    -5.0,
    -3.0,
    -2.333,
    -1.0,
    -0.667,
    -0.333,
    0.0,
    0.0,
    0.333,
    0.667,
    1.0,
    1.333,
    1.667,
    2.0,
    2.333,
    2.667,
    3.0,
    3.333,
    3.667,
    4.0,
    5.0,
    7.0,
    10.0,
    15.0,
    17.0,
    20.0,
)

BPEARL_ELEVATIONS_DEG: tuple[float, ...] = (
    2.3125,
    5.125,
    7.9375,
    10.75,
    13.5625,
    16.375,
    19.1875,
    22.0,
    24.8125,
    27.625,
    30.4375,
    33.25,
    36.0625,
    38.875,
    41.6875,
    44.5,
    47.3125,
    50.125,
    52.9375,
    55.75,
    58.5625,
    61.375,
    64.1875,
    67.0,
    69.8125,
    72.625,
    75.4375,
    78.25,
    81.0625,
    83.875,
    86.6875,
    89.5,
)

# Default (range_min, range_max) in metres for each pattern when omitted in robot.yaml
PATTERN_DEFAULT_RANGES: dict[str, tuple[float, float]] = {
    "grid": (0.1, 30.0),
    "hdl64": (0.5, 120.0),
    "vlp32": (0.4, 100.0),
    "os128": (0.3, 120.0),
    "bpearl": (0.1, 30.0),
    "height_scanner": (0.0, 20.0),
    **{k: (s.range_min, s.range_max) for k, s in LIVOX_SPECS.items()},
}

# Practical real-time horizontal samples per ring for spinning presets (overridable via `samples:` / `downsample:`)
SPINNING_DEFAULT_SAMPLES: dict[str, int] = {
    "hdl64": 1024,
    "vlp32": 1024,
    "os128": 1024,
    "bpearl": 360,
}


def normalize_pattern_name(raw: Any) -> str:
    if raw is None:
        return "grid"
    if not isinstance(raw, str):
        raise ValueError(f"pattern must be a string, got {raw!r}")
    name = raw.strip().lower()
    if name not in LIDAR_PATTERNS:
        raise ValueError(f"pattern must be one of {', '.join(LIDAR_PATTERNS)}, got {raw!r}")
    return name


def default_ranges(pattern: str) -> tuple[float, float]:
    return PATTERN_DEFAULT_RANGES.get(pattern, (0.1, 30.0))


@dataclass
class StaticRayPattern:
    """Fixed unit ray directions originating from the sensor origin."""

    name: str
    dirs: np.ndarray  # (N, 3) float32 unit vectors
    angle_min: float = -math.pi
    angle_inc: float = 0.0
    n_ring: int = 0
    channels: int = 1
    kind: str = "static"
    align: str = "full"

    @property
    def n(self) -> int:
        return int(self.dirs.shape[0])

    @property
    def origins(self) -> np.ndarray | None:
        return None

    def reset(self) -> None:
        pass


@dataclass
class RollingRayPattern:
    """Non-repetitive rolling-window scan table (Livox) with deterministic cursor progression."""

    name: str
    table_dirs: np.ndarray  # (M, 3) float32 read-only unit vectors
    window: int  # raw rays consumed per scan before downsampling
    stride: int = 1  # downsample factor (>= 1)
    cursor: int = 0
    kind: str = "rolling"
    align: str = "full"

    @property
    def table_len(self) -> int:
        return int(self.table_dirs.shape[0])

    @property
    def n(self) -> int:
        return (self.window + self.stride - 1) // self.stride

    @property
    def origins(self) -> np.ndarray | None:
        return None

    def peek_window(self) -> tuple[int, int, int]:
        """Current `(offset, stride, n_rays)` without advancing the cursor."""
        return self.cursor, self.stride, self.n

    def next_window(self) -> tuple[int, int, int]:
        """Return `(offset, stride, n_rays)` for this scan and advance the rolling cursor deterministically."""
        offset = self.cursor
        self.cursor = (self.cursor + self.window) % self.table_len
        return offset, self.stride, self.n

    def slice_dirs(self, offset: int) -> np.ndarray:
        """Materialize `(n, 3)` float32 unit directions starting at `offset` with wraparound and `stride`."""
        m = self.table_len
        if offset + self.window <= m:
            return np.ascontiguousarray(self.table_dirs[offset : offset + self.window : self.stride], dtype=np.float32)
        idx = (offset + np.arange(0, self.window, self.stride, dtype=np.int64)) % m
        return np.ascontiguousarray(self.table_dirs[idx], dtype=np.float32)

    @property
    def dirs(self) -> np.ndarray:
        """Preview of the current window's ray directions (without advancing cursor)."""
        return self.slice_dirs(self.cursor)

    def reset(self) -> None:
        self.cursor = 0


@dataclass
class GridOriginPattern:
    """Parallel multi-origin height scanner grid (`pattern: height_scanner`)."""

    name: str
    origins: np.ndarray  # (N, 3) float32 local grid origins
    dirs: np.ndarray  # (N, 3) float32 unit directions
    align: str = "yaw"  # yaw | full | world
    grid_shape: tuple[int, int] = (0, 0)
    kind: str = "grid_origins"

    @property
    def n(self) -> int:
        return int(self.origins.shape[0])

    def reset(self) -> None:
        pass


# Union, not |: this runs when the module loads, and | of classes is Python 3.10's (the world supports 3.9)
RayPattern = Union[StaticRayPattern, RollingRayPattern, GridOriginPattern]


def _spherical_grid(azimuths: np.ndarray, elevations: np.ndarray) -> np.ndarray:
    ce, se = np.cos(elevations)[:, None], np.sin(elevations)[:, None]
    dirs = np.stack(
        [ce * np.cos(azimuths), ce * np.sin(azimuths), np.broadcast_to(se, (len(elevations), len(azimuths)))],
        axis=2,
    ).reshape(-1, 3)
    norms = np.linalg.norm(dirs, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    return np.ascontiguousarray(dirs / norms, dtype=np.float32)


def build_grid_pattern(entry: dict[str, Any]) -> StaticRayPattern:
    n_ring = int(entry.get("samples", 360))
    channels = int(entry.get("channels", 1))
    if n_ring < 1 or channels < 1:
        raise ValueError(f"samples {n_ring} and channels {channels} must be at least 1")
    if entry.get("scan") and channels != 1:
        raise ValueError(f"scan: true is a LaserScan, one ring: channels must be 1, not {channels}")

    if "horizontal_fov_min" in entry or "horizontal_fov_max" in entry:
        if "fov" in entry:
            raise ValueError("give fov or horizontal_fov_min/horizontal_fov_max, not both")
        if "horizontal_fov_min" not in entry or "horizontal_fov_max" not in entry:
            raise ValueError("horizontal_fov_min and horizontal_fov_max must be given together")
        hmin = math.radians(float(entry["horizontal_fov_min"]))
        hmax = math.radians(float(entry["horizontal_fov_max"]))
        fov = hmax - hmin
        if not 0 < fov <= 2 * math.pi + 1e-9:
            raise ValueError("horizontal_fov_min < horizontal_fov_max with span <= 360 degrees")
        full = fov >= 2 * math.pi - 1e-9
        step = fov / n_ring if full else fov / max(1, n_ring - 1)
        angle_min = hmin
    else:
        fov = math.radians(float(entry.get("fov", 360)))
        if not 0 < fov <= 2 * math.pi + 1e-9:
            raise ValueError("fov must be degrees in (0, 360]")
        full = fov >= 2 * math.pi - 1e-9
        step = fov / n_ring if full else fov / max(1, n_ring - 1)
        angle_min = -math.pi if full else -fov / 2

    if "vertical_fov_min" in entry or "vertical_fov_max" in entry:
        if "vertical_fov" in entry:
            raise ValueError("give vertical_fov or vertical_fov_min/vertical_fov_max, not both")
        if "vertical_fov_min" not in entry or "vertical_fov_max" not in entry:
            raise ValueError("vertical_fov_min and vertical_fov_max must be given together")
        vmin = math.radians(float(entry["vertical_fov_min"]))
        vmax = math.radians(float(entry["vertical_fov_max"]))
        if not -math.pi / 2 - 1e-9 <= vmin < vmax <= math.pi / 2 + 1e-9:
            raise ValueError("vertical_fov_min and vertical_fov_max must satisfy -90 <= min < max <= 90")
        el = np.linspace(vmin, vmax, channels) if channels > 1 else np.array([(vmin + vmax) / 2])
    else:
        vfov = math.radians(float(entry.get("vertical_fov", 30 if channels > 1 else 0)))
        el = np.linspace(-vfov / 2, vfov / 2, channels) if channels > 1 else np.zeros(1)

    az = angle_min + step * np.arange(n_ring)
    dirs = _spherical_grid(az, el)
    downsample = int(entry.get("downsample", 1))
    if downsample < 1:
        raise ValueError(f"downsample {downsample} must be at least 1")
    if downsample > 1:
        if entry.get("scan"):
            raise ValueError("scan: true does not support downsample > 1")
        dirs = np.ascontiguousarray(dirs[::downsample], dtype=np.float32)
    return StaticRayPattern(
        name="grid",
        dirs=dirs,
        angle_min=angle_min,
        angle_inc=step,
        n_ring=n_ring,
        channels=channels,
    )


def build_spinning_pattern(name: str, entry: dict[str, Any]) -> StaticRayPattern:
    if entry.get("scan"):
        raise ValueError(f"scan: true (LaserScan) is only for pattern: grid, not {name}")
    n_ring = int(entry.get("samples", SPINNING_DEFAULT_SAMPLES[name]))
    downsample = int(entry.get("downsample", 1))
    if n_ring < 1 or downsample < 1:
        raise ValueError("samples and downsample must be at least 1")

    if name == "hdl64":
        el = np.deg2rad(np.linspace(-24.9, 2.0, 64))
    elif name == "vlp32":
        el = np.deg2rad(np.asarray(VLP32_ELEVATIONS_DEG, dtype=float))
    elif name == "os128":
        el = np.deg2rad(np.linspace(-22.5, 22.5, 128))
    elif name == "bpearl":
        el = np.deg2rad(np.asarray(BPEARL_ELEVATIONS_DEG, dtype=float))
    else:
        raise ValueError(f"unknown spinning pattern {name!r}")

    step = 2 * math.pi / n_ring
    az = -math.pi + step * np.arange(n_ring)
    dirs = _spherical_grid(az, el)
    if downsample > 1:
        dirs = np.ascontiguousarray(dirs[::downsample], dtype=np.float32)
    return StaticRayPattern(
        name=name,
        dirs=dirs,
        angle_min=-math.pi,
        angle_inc=step,
        n_ring=n_ring,
        channels=len(el),
    )


def build_livox_pattern(
    name: str,
    entry: dict[str, Any],
    *,
    auto_fetch: bool = True,
    cache_dir: Path | str | None = None,
) -> RollingRayPattern:
    if entry.get("scan"):
        raise ValueError(f"scan: true (LaserScan) is only for pattern: grid, not {name}")
    spec = LIVOX_SPECS[name]
    window = int(entry.get("samples", spec.samples))
    downsample = int(entry.get("downsample", 1))
    if window < 1 or downsample < 1:
        raise ValueError("samples and downsample must be at least 1")
    table = load_livox_unit_dirs(name, auto_fetch=auto_fetch, cache_dir=cache_dir)
    window = min(window, int(table.shape[0]))
    return RollingRayPattern(name=name, table_dirs=table, window=window, stride=downsample)


def build_height_scanner_pattern(entry: dict[str, Any]) -> GridOriginPattern:
    if entry.get("scan"):
        raise ValueError("scan: true (LaserScan) is only for pattern: grid, not height_scanner")
    size = entry.get("size", [2.0, 2.0])
    sx, sy = float(size[0]), float(size[1])
    res = float(entry.get("resolution", 0.1))
    if sx <= 0 or sy <= 0 or res <= 0:
        raise ValueError(f"height_scanner size {size} and resolution {res} must be > 0")
    offset = entry.get("offset", [0.0, 0.0])
    ox, oy = float(offset[0]), float(offset[1])
    height = float(entry.get("height", 2.0))
    raw_dir = np.asarray(entry.get("direction", [0.0, 0.0, -1.0]), dtype=np.float32)
    norm = float(np.linalg.norm(raw_dir))
    if norm <= 1e-9:
        raise ValueError("height_scanner direction must be non-zero")
    unit_dir = raw_dir / norm
    align = str(entry.get("align", "yaw"))
    if align not in HEIGHT_ALIGN_MODES:
        raise ValueError(f"height_scanner align must be one of {', '.join(HEIGHT_ALIGN_MODES)}, got {align!r}")

    xs = np.arange(-sx / 2.0, sx / 2.0 + 1e-9, res, dtype=np.float32) + np.float32(ox)
    ys = np.arange(-sy / 2.0, sy / 2.0 + 1e-9, res, dtype=np.float32) + np.float32(oy)
    gx, gy = np.meshgrid(xs, ys, indexing="xy")
    n = int(gx.size)
    origins = np.stack([gx.ravel(), gy.ravel(), np.full(n, height, dtype=np.float32)], axis=1).astype(np.float32)
    dirs = np.broadcast_to(unit_dir[None, :], (n, 3)).astype(np.float32).copy()
    return GridOriginPattern(
        name="height_scanner",
        origins=np.ascontiguousarray(origins, dtype=np.float32),
        dirs=np.ascontiguousarray(dirs, dtype=np.float32),
        align=align,
        grid_shape=(int(gx.shape[0]), int(gx.shape[1])),
    )


def build_lidar_pattern(
    entry: dict[str, Any],
    *,
    auto_fetch: bool = True,
    cache_dir: Path | str | None = None,
) -> RayPattern:
    """Build the ray pattern described by a `kind: lidar` robot.yaml entry."""
    name = normalize_pattern_name(entry.get("pattern"))
    if name == "grid":
        return build_grid_pattern(entry)
    if name in LIVOX_PATTERNS:
        return build_livox_pattern(name, entry, auto_fetch=auto_fetch, cache_dir=cache_dir)
    if name in SPINNING_PATTERNS:
        return build_spinning_pattern(name, entry)
    if name == "height_scanner":
        return build_height_scanner_pattern(entry)
    raise ValueError(f"unsupported lidar pattern {name!r}")
