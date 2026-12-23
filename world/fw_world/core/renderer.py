"""A backend's pictures of the scene as the physics has it now."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any, TypeVar

from ..common import StepMetrics
from .interfaces import SensorFrame, SimBackend, ViewFrame

T = TypeVar("T")


class Renderer:
    """Brings a renderer that keeps a scene of its own to the physics' state before each picture, and counts them."""

    def __init__(self, backend: SimBackend, cost: StepMetrics) -> None:
        self.backend, self.cost = backend, cost

    def _picture(self, t_ns: int, render: Callable[[], T]) -> T:
        t0 = time.perf_counter()
        if self.backend.needs_render_state:
            self.backend.apply_state(self.backend.export_state(t_ns))
        out = render()
        self.cost.render += time.perf_counter() - t0
        self.cost.renders += 1
        return out

    def view(self, spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        return self._picture(t_ns, lambda: self.backend.render_view(spec, width, height, t_ns))

    def sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        return self._picture(t_ns, lambda: self.backend.render_sensor(ns, name, entry, t_ns))
