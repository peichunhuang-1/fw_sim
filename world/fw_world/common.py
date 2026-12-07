"""Shared helpers, mixins, and structured metrics for fw_world (pure Python, no Isaac/ROS)."""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


class WarnOnceMixin:
    """Logs each distinct warning key at most once per instance."""

    warned: set[Any]
    log: Callable[[str, str], None]

    def warn_once(self, key: Any, text: str) -> None:
        if key not in self.warned:
            self.warned.add(key)
            self.log(text, "warn")


def is_finite_number(x: Any) -> bool:
    """True for finite int/float values (excluding bool)."""
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def parse_vec3(v: Any, what: str, positive: bool = False) -> list[float]:
    """Validate and convert a 3-element numeric sequence to [x, y, z] floats."""
    if not (isinstance(v, list) and len(v) == 3 and all(is_finite_number(x) for x in v)) or (positive and min(v) <= 0):
        suffix = ", each above 0" if positive else ""
        raise ValueError(f"{what} must be [x, y, z]{suffix}, got {v!r}")
    return [float(x) for x in v]


@dataclass
class StepMetrics:
    """Wall-time accumulators over one status measurement window."""

    apply: float = 0.0
    step: float = 0.0
    publish: float = 0.0
    steps: int = 0
    render: float = 0.0
    renders: int = 0

    def per_step_ms(self, total_s: float) -> float:
        return 1e3 * total_s / self.steps if self.steps else 0.0

    def render_ms(self) -> float:
        return 1e3 * self.render / self.renders if self.renders else 0.0

    def reset(self) -> None:
        self.apply = 0.0
        self.step = 0.0
        self.publish = 0.0
        self.steps = 0
        self.render = 0.0
        self.renders = 0
