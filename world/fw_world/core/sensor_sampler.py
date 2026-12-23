"""When the robots' cameras, depths and lidars are sampled, and how.

The cameras render on one shared grid (protocol.render_grid) in simulated time, so a camera at 20 Hz gives 20 images per
simulated second whatever the wall clock does. The last image of each is kept: a viewer panel open on that camera shows
the very image that was published, without rendering it again.
"""

from __future__ import annotations

import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

import numpy as np

from .. import protocol, robot_schema
from ..common import StepMetrics
from ..lidar import Lidar
from .interfaces import PhysicsEngine, SensorFrame
from .renderer import Renderer
from .robot_messages import sensor_rng
from .sensor_math import apply_depth_noise

KINDS = ("camera", "depth", "lidar")


@dataclass
class PerceptionSensor:
    ns: str
    name: str
    kind: str
    entry: dict[str, Any]
    rng: np.random.Generator
    lidar: Any = None  # lidar.Lidar: its rays and ranges

    @property
    def frame_id(self) -> str:
        return self.entry.get("frame") or self.name


@dataclass
class Sample:
    sensor: PerceptionSensor
    t_ns: int
    frame: SensorFrame | None = None  # camera, depth
    ranges: np.ndarray | None = None  # lidar


class SensorSampler:
    def __init__(self, physics: PhysicsEngine, renderer: Renderer | None, cost: StepMetrics) -> None:
        """renderer: of the cameras; None: somebody else takes their pictures."""
        self.physics, self.renderer, self.cost = physics, renderer, cost
        self.sensors: dict[tuple[str, str], PerceptionSensor] = {}
        self.last: dict[tuple[str, str], SensorFrame] = {}
        self._grid: tuple[float, float | None] | None = None  # (dt, grid Hz)

    def rebuild(self) -> None:
        """The sensors the robots have now. One that is still there goes on as it was."""
        old, self.sensors, self._grid = self.sensors, {}, None
        for ns, inst in sorted(self.physics.instances.items()):
            for name in inst.sensors:
                entry = inst.sensor(name)
                if entry["kind"] in KINDS:
                    was = old.get((ns, name))
                    self.sensors[(ns, name)] = was if was and was.entry == entry else self._make(ns, name, entry)
        self.last = {key: frame for key, frame in self.last.items() if key in self.sensors}

    @staticmethod
    def _make(ns: str, name: str, entry: dict[str, Any]) -> PerceptionSensor:
        s = PerceptionSensor(ns, name, entry["kind"], entry, sensor_rng(ns, name))
        if s.kind == "lidar":
            s.lidar = Lidar(name, entry, ns)
        return s

    def reset(self) -> None:
        """A new epoch: the noise and the scan patterns start over."""
        self.last.clear()
        for s in self.sensors.values():
            s.rng = sensor_rng(s.ns, s.name)
            if s.lidar is not None:
                s.lidar.reset()

    def grid(self, dt: float) -> float | None:
        """The shared render grid (Hz) of the cameras and depths, None without any."""
        if self._grid is None or self._grid[0] != dt:
            rates = [s.entry.get("rate") for s in self.sensors.values() if s.kind != "lidar"]
            self._grid = (dt, protocol.render_grid(rates, dt) if rates else None)
        return self._grid[1]

    def is_due(self, s: PerceptionSensor, k: int, dt: float) -> bool:
        rate = s.entry.get("rate")
        return protocol.due(rate, k, dt) if s.kind == "lidar" else protocol.due_on_grid(rate, k, dt, self.grid(dt))

    def render(self, s: PerceptionSensor, t_ns: int, rng: np.random.Generator | None = None) -> SensorFrame | None:
        """Camera or depth `s` now. The noise comes from `rng`; without one it is the first of an epoch, so that a
        picture made for a viewer leaves the noise of the ones to be published as it is."""
        frame = self.renderer.sensor(s.ns, s.name, s.entry, t_ns) if self.renderer is not None else None
        if frame is None or s.kind == "camera":
            return frame
        rmin, rmax = robot_schema.depth_range_bounds(s.entry)
        sigma, scale, dropout = robot_schema.depth_noise(s.entry)
        noisy = apply_depth_noise(
            frame.data,
            rmin=rmin,
            rmax=rmax,
            range_sigma=sigma,
            range_scale=scale,
            dropout=dropout,
            rng=sensor_rng(s.ns, s.name) if rng is None else rng,
        )
        return SensorFrame("depth", noisy, frame.t_ns)

    def _scan(self, s: PerceptionSensor) -> np.ndarray | None:
        t0 = time.perf_counter()
        ranges = self.physics.lidar_ranges(s.ns, s.name, s.lidar, s.rng)
        if ranges is not None:
            ranges = s.lidar.apply_noise(ranges, s.rng)
        self.cost.lidar += time.perf_counter() - t0
        self.cost.scans += 1
        return ranges

    def step(self, k: int, dt: float, t_ns: int, wanted: Iterable[tuple[str, str]] | None = None) -> list[Sample]:
        """The samples of the sensors due at step k (only of those in `wanted`, when given)."""
        out: list[Sample] = []
        for key in list(self.sensors) if wanted is None else wanted:
            s = self.sensors.get(key)
            if s is None or not self.is_due(s, k, dt):
                continue
            if s.kind == "lidar":
                ranges = self._scan(s)
                if ranges is not None:
                    out.append(Sample(s, t_ns, ranges=ranges))
                continue
            frame = self.render(s, t_ns, s.rng)
            if frame is not None:
                self.last[key] = frame
                out.append(Sample(s, t_ns, frame=frame))
        return out
