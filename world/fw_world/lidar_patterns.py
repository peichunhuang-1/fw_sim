"""Where a lidar's rays go, in numpy alone; the patterns are those of aCodeDog/OmniPerception:

- `grid`: rings of evenly spaced rays, within a horizontal and a vertical field of view.
- `mid360`, `avia`, `horizon`, `hap`, `mid40`, `mid70`, `tele`: Livox's non-repetitive scans, from tables measured on the
  real ones (omniperception_store.py).
- `hdl64`, `vlp32`, `os128`, `bpearl`: spinning lidars, each with the elevations of its rings.
- `height_scanner`: parallel rays down from a grid of points around the robot.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from . import robot_schema
from .omniperception_store import LIVOX_SPECS, load_livox_unit_dirs

# fmt: off
_VLP32_DEG = (  # closer together around the horizon
    -25.0, -22.5, -20.0, -15.0, -13.0, -10.0, -5.0, -3.0, -2.333, -1.0, -0.667,
    -0.333, 0.0, 0.0, 0.333, 0.667, 1.0, 1.333, 1.667, 2.0, 2.333, 2.667,
    3.0, 3.333, 3.667, 4.0, 5.0, 7.0, 10.0, 15.0, 17.0, 20.0,
)
# fmt: on
SPINNING_ELEVATIONS_DEG: dict[str, np.ndarray] = {
    "hdl64": np.linspace(-24.9, 2.0, 64),  # Velodyne HDL-64
    "vlp32": np.array(_VLP32_DEG),  # Velodyne VLP-32
    "os128": np.linspace(-22.5, 22.5, 128),  # Ouster OS-128
    "bpearl": np.linspace(2.3125, 89.5, 32),  # RoboSense RS-Bpearl: the hemisphere above it
}
SPINNING_SAMPLES = {"hdl64": 1024, "vlp32": 1024, "os128": 1024, "bpearl": 360}  # rays per ring


@dataclass
class RayPattern:
    """The rays of a lidar's scans: a table of directions, of which each scan takes the next `window`, round and round.
    For every pattern but Livox's non-repetitive ones, that is the whole table every time."""

    name: str
    table: np.ndarray  # (M, 3) float32 unit vectors, in the lidar's frame
    window: int
    stride: int = 1  # of a window, one ray in this many is cast
    origins: np.ndarray | None = None  # (M, 3) float32: where each ray starts (height_scanner); None: all at the lidar
    align: str = "full"  # how much of the lidar's rotation the rays take on (robot_schema.HEIGHT_ALIGN_MODES)
    angle_min: float = -math.pi  # of a ring's first ray
    angle_inc: float = 0.0  # between two rays of a ring
    channels: int = 1  # rings
    cursor: int = 0

    @property
    def n(self) -> int:
        """Rays per scan."""
        return (self.window + self.stride - 1) // self.stride

    def advance(self) -> int:
        """Where in the table the next scan starts; the one after it follows on."""
        offset, self.cursor = self.cursor, (self.cursor + self.window) % len(self.table)
        return offset

    def dirs(self, offset: int = 0) -> np.ndarray:
        """The (n, 3) directions of the scan that starts at `offset`."""
        if offset + self.window <= len(self.table):
            return np.ascontiguousarray(self.table[offset : offset + self.window : self.stride])
        return self.table[(offset + np.arange(0, self.window, self.stride)) % len(self.table)]

    def reset(self) -> None:
        self.cursor = 0


def _spherical_grid(azimuths: np.ndarray, elevations: np.ndarray) -> np.ndarray:
    ce, se = np.cos(elevations)[:, None], np.sin(elevations)[:, None]
    dirs = np.stack(
        [ce * np.cos(azimuths), ce * np.sin(azimuths), np.broadcast_to(se, (len(elevations), len(azimuths)))],
        axis=2,
    ).reshape(-1, 3)
    return dirs / np.linalg.norm(dirs, axis=1, keepdims=True)


def _rings(name: str, azimuths: np.ndarray, elevations: np.ndarray, downsample: int) -> RayPattern:
    """One ring of rays at `azimuths` per elevation (radians)."""
    dirs = np.ascontiguousarray(_spherical_grid(azimuths, elevations)[::downsample], dtype=np.float32)
    step = float(azimuths[1] - azimuths[0]) if len(azimuths) > 1 else 0.0
    return RayPattern(name, dirs, len(dirs), angle_min=float(azimuths[0]), angle_inc=step, channels=len(elevations))


def _grid(entry: dict[str, Any]) -> RayPattern:
    n = int(entry.get("samples", 360))
    if "horizontal_fov_min" in entry:
        start, end = math.radians(entry["horizontal_fov_min"]), math.radians(entry["horizontal_fov_max"])
    else:
        end = math.radians(entry.get("fov", 360)) / 2
        start = -end
    full = end - start >= 2 * math.pi - 1e-9  # the last ray is a step short of the first
    azimuths = start + (end - start) / (n if full else max(1, n - 1)) * np.arange(n)

    channels = int(entry.get("channels", 1))
    if "vertical_fov_min" in entry:
        low, high = math.radians(entry["vertical_fov_min"]), math.radians(entry["vertical_fov_max"])
    else:
        high = math.radians(entry.get("vertical_fov", 30 if channels > 1 else 0)) / 2
        low = -high
    elevations = np.linspace(low, high, channels) if channels > 1 else np.array([(low + high) / 2])
    return _rings("grid", azimuths, elevations, int(entry.get("downsample", 1)))


def _spinning(name: str, entry: dict[str, Any]) -> RayPattern:
    n = int(entry.get("samples", SPINNING_SAMPLES[name]))
    azimuths = -math.pi + 2 * math.pi / n * np.arange(n)
    return _rings(name, azimuths, np.deg2rad(SPINNING_ELEVATIONS_DEG[name]), int(entry.get("downsample", 1)))


def _livox(name: str, entry: dict[str, Any], auto_fetch: bool, cache_dir: Path | str | None) -> RayPattern:
    table = load_livox_unit_dirs(name, auto_fetch=auto_fetch, cache_dir=cache_dir)
    window = min(int(entry.get("samples", LIVOX_SPECS[name].samples)), len(table))
    return RayPattern(name, table, window, stride=int(entry.get("downsample", 1)))


def _height_scanner(entry: dict[str, Any]) -> RayPattern:
    (sx, sy), (ox, oy) = entry.get("size", (2.0, 2.0)), entry.get("offset", (0.0, 0.0))
    step = float(entry.get("resolution", 0.1))
    xs = np.arange(-sx / 2, sx / 2 + 1e-9, step) + ox
    ys = np.arange(-sy / 2, sy / 2 + 1e-9, step) + oy
    gx, gy = np.meshgrid(xs, ys, indexing="xy")
    n = gx.size
    origins = np.stack([gx.ravel(), gy.ravel(), np.full(n, float(entry.get("height", 2.0)))], axis=1)
    down = np.asarray(entry.get("direction", (0.0, 0.0, -1.0)), dtype=float)
    dirs = np.tile(down / np.linalg.norm(down), (n, 1)).astype(np.float32)
    return RayPattern(
        "height_scanner", dirs, n, origins=origins.astype(np.float32), align=str(entry.get("align", "yaw"))
    )


def build_lidar_pattern(
    entry: dict[str, Any], *, auto_fetch: bool = True, cache_dir: Path | str | None = None
) -> RayPattern:
    """The rays of a checked `kind: lidar` entry (robot_schema.check_lidar). Raises FileNotFoundError when a Livox pattern's
    scan table is neither here nor can be fetched."""
    entry = {key: v for key, v in entry.items() if v is not None}
    name = robot_schema.lidar_pattern_name(entry)
    if name == "grid":
        return _grid(entry)
    if name == "height_scanner":
        return _height_scanner(entry)
    if name in SPINNING_ELEVATIONS_DEG:
        return _spinning(name, entry)
    return _livox(name, entry, auto_fetch, cache_dir)
