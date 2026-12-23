"""Small helpers used across fw_world (no Isaac, no ROS)."""

from __future__ import annotations

import ctypes
import gc
import math
import sys
from collections.abc import Callable
from dataclasses import dataclass, fields
from typing import Any


class WarnOnceMixin:
    """Logs each distinct warning key at most once per instance."""

    warned: set[Any]
    log: Callable[[str, str], None]

    def warn_once(self, key: Any, text: str) -> None:
        if key not in self.warned:
            self.warned.add(key)
            self.log(text, "warn")


PR_SET_TIMERSLACK = 29  # linux/prctl.h


def punctual() -> None:
    """Have this thread, and those it starts from now on, go on when they should: a world that steps every 2 ms notices
    each of these. What is there by now is no garbage: looking through it all again takes several ms. A thread that
    wants to run Python waits 0.1 ms for the one that does, not 5. And a sleep ends when it was told to, where Linux lets
    it take 50 us longer."""
    gc.collect()
    gc.freeze()
    sys.setswitchinterval(1e-4)
    if sys.platform.startswith("linux"):
        ctypes.CDLL(None).prctl(PR_SET_TIMERSLACK, 1, 0, 0, 0)  # ns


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
    """Wall time (s) the world spent, and on how many of what, since the last reset."""

    steps: int = 0
    apply: float = 0.0  # giving the simulator the commands
    step: float = 0.0  # its physics
    publish: float = 0.0  # the sensors and the truth of the step
    renders: int = 0
    render: float = 0.0
    scans: int = 0
    lidar: float = 0.0

    def means(self, window_s: float) -> dict[str, float]:
        """As `status` tells them (spec/control-protocol-v2.md)."""

        def ms(total: float, n: int) -> float:
            return 1e3 * total / n if n else 0.0

        return {
            "step_ms": round(ms(self.step, self.steps), 3),
            "apply_ms": round(ms(self.apply, self.steps), 3),
            "publish_ms": round(ms(self.publish, self.steps), 3),
            "lidar_ms": round(ms(self.lidar, self.scans), 3),
            "render_ms": round(ms(self.render, self.renders), 2),
            "renders_per_s": round(self.renders / window_s, 1) if window_s > 0 else 0.0,
        }

    def reset(self) -> None:
        for f in fields(self):
            setattr(self, f.name, f.default)
