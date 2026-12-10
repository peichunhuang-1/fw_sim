"""When and how the generic world samples its robots' cameras, depths and lidars (MuJoCo, Genesis, Mock).

Isaac renders every camera on one shared render grid (protocol.render_grid / due_on_grid); this does the same in
simulated time, so a camera at 20 Hz gives 20 images per simulated second whatever the wall clock does. The last
image of each camera is kept: CoreRosBridge publishes it, and a viewer panel open on that camera shows the very same
image (ViewManager), without rendering it again.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any

import numpy as np

from .. import protocol
from .interfaces import SceneState, SensorFrame, SimBackend
from .sensor_math import camera_k

PERCEPTION = ("camera", "depth", "lidar")


def _sensor_seed(epoch: int, ns: str, name: str) -> int:
    return int.from_bytes(hashlib.sha256(f"{epoch}:{ns}/{name}".encode()).digest()[:8], "little")


@dataclass
class PerceptionSensor:
    ns: str
    name: str
    kind: str  # camera | depth | lidar
    entry: dict[str, Any]
    rate: float | None
    k: list[float] | None = None  # camera/depth: CameraInfo.k
    lidar: Any = None  # lidar: perception.Lidar (its dirs, angles and ranges)

    @property
    def key(self) -> tuple[str, str]:
        return (self.ns, self.name)

    @property
    def frame_id(self) -> str:
        return self.entry.get("frame") or self.name


@dataclass
class Sample:
    sensor: PerceptionSensor
    t_ns: int
    frame: SensorFrame | None = None  # camera / depth
    ranges: np.ndarray | None = None  # lidar


class SensorSampler:
    """The world's camera, depth and lidar sensors: which are due at a step, their samples, and the last image."""

    def __init__(self, backend: SimBackend) -> None:
        self.backend = backend
        self.sensors: dict[tuple[str, str], PerceptionSensor] = {}
        self.last: dict[tuple[str, str], SensorFrame] = {}
        self._grid: tuple[float, float | None] | None = None  # (dt, grid Hz)
        self.epoch = 0
        self.rngs: dict[tuple[str, str], np.random.Generator] = {}

    def rebuild(self) -> None:
        from ..perception import Lidar

        self.sensors = {}
        self.last = {}
        self._grid = None
        for desc in self.backend.instances_describe():
            ns = desc["ns"]
            entries = self.backend.sensor_entries(ns)
            for name, info in desc.get("sensors", {}).items():
                kind = info["kind"]
                entry = entries.get(name)
                if kind not in PERCEPTION or entry is None:
                    continue
                s = PerceptionSensor(ns, name, kind, entry, entry.get("rate"))
                if kind == "lidar":
                    s.lidar = Lidar(name, entry, ns, None)
                else:
                    s.k = camera_k(entry)
                self.sensors[s.key] = s

    def reset(self, epoch: int | None = None) -> None:
        self.last.clear()
        self.rngs.clear()
        if epoch is not None:
            self.epoch = epoch
        for s in self.sensors.values():
            if s.lidar is not None and hasattr(s.lidar, "reset"):
                s.lidar.reset()

    def rng(self, ns: str, name: str) -> np.random.Generator:
        key = (ns, name)
        gen = self.rngs.get(key)
        if gen is None:
            gen = np.random.default_rng(_sensor_seed(self.epoch, ns, name))
            self.rngs[key] = gen
        return gen

    def grid(self, dt: float) -> float | None:
        """The shared render grid (Hz) of the cameras and depths (the fastest of them), None without any."""
        if self._grid is None or self._grid[0] != dt:
            rates = [s.rate for s in self.sensors.values() if s.kind != "lidar"]
            self._grid = (dt, protocol.render_grid(rates, dt) if rates else None)
        return self._grid[1]

    def is_due(self, s: PerceptionSensor, k: int, dt: float) -> bool:
        if s.kind == "lidar":
            return protocol.due(s.rate, k, dt)
        return protocol.due_on_grid(s.rate, k, dt, self.grid(dt))

    def camera(self, ns: str, name: str) -> PerceptionSensor | None:
        s = self.sensors.get((ns, name))
        return s if s is not None and s.kind in ("camera", "depth") else None

    def render(self, s: PerceptionSensor, t_ns: int) -> SensorFrame | None:
        """Render camera/depth `s` now (the backend's scene must be where it should be) and keep it as its last."""
        from .sensor_math import apply_depth_noise

        frame = self.backend.render_sensor(s.ns, s.name, s.entry, t_ns)
        if frame is not None:
            if s.kind == "depth":
                rmin, rmax = protocol.depth_range_bounds(s.entry)
                rsig, rscale, drop = protocol.depth_noise(s.entry)
                data = apply_depth_noise(
                    frame.data,
                    rmin=rmin,
                    rmax=rmax,
                    range_sigma=rsig,
                    range_scale=rscale,
                    dropout=drop,
                    rng=self.rng(s.ns, s.name),
                )
                frame = SensorFrame("depth", data, frame.t_ns)
            self.last[s.key] = frame
        return frame

    def step(
        self,
        k: int,
        dt: float,
        t_ns: int,
        state: SceneState | Callable[[], SceneState],
        wanted: Iterable[tuple[str, str]] | None = None,
    ) -> list[Sample]:
        """The samples of the sensors due at step k (only those in `wanted`, when given). `state` (or a function
        giving it, called only when something is due) brings a renderer that needs it to this step's scene."""
        keys = self.sensors.keys() if wanted is None else [w for w in wanted if w in self.sensors]
        due = [self.sensors[key] for key in keys if self.is_due(self.sensors[key], k, dt)]
        if not due:
            return []
        if getattr(self.backend, "needs_render_state", False) and any(s.kind != "lidar" for s in due):
            self.backend.apply_state(state() if callable(state) else state)
        out: list[Sample] = []
        for s in due:
            if s.kind == "lidar":
                gen = self.rng(s.ns, s.name)
                try:
                    ranges = self.backend.lidar_ranges(s.ns, s.name, s.lidar, rng=gen)  # type: ignore[call-arg]
                except TypeError:
                    ranges = self.backend.lidar_ranges(s.ns, s.name, s.lidar)
                if ranges is not None:
                    if hasattr(s.lidar, "apply_noise"):
                        ranges = s.lidar.apply_noise(ranges, gen)
                    out.append(Sample(s, t_ns, ranges=ranges))
            else:
                frame = self.render(s, t_ns)
                if frame is not None:
                    out.append(Sample(s, t_ns, frame=frame))
        return out
