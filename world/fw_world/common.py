"""Small helpers used across fw_world (no Isaac, no ROS)."""

from __future__ import annotations

import ctypes
import gc
import math
import os
import platform
import struct
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass, field, fields
from typing import Any


class WarnOnceMixin:
    """Logs each distinct warning key at most once per instance."""

    warned: set[Any]
    log: Callable[..., None]

    def warn_once(self, key: Any, text: str) -> None:
        if key not in self.warned:
            self.warned.add(key)
            self.log(text, "warn")


PR_SET_TIMERSLACK = 29  # linux/prctl.h
SCHED_SETATTR = {"x86_64": 314, "aarch64": 274}  # the system call: glibc has a function for it only since 2.41
SCHED_FLAG_RESET_ON_FORK = 1  # linux/sched.h: the threads it starts are not to have it


def punctual() -> None:
    """Have this thread, and those it starts from now on, go on when they should: a world that steps every 2 ms notices
    each of these. What is there by now is no garbage: looking through it all again takes several ms. A thread that
    wants to run Python waits 0.1 ms for the one that does, not 5. And a sleep ends when it was told to, where Linux lets
    it take 50 us longer."""
    gc.collect()
    gc.freeze()
    sys.setswitchinterval(1e-4)
    if sys.platform.startswith("linux"):
        libc = ctypes.CDLL(None)
        libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
        libc.prctl.restype = ctypes.c_int
        libc.prctl(PR_SET_TIMERSLACK, 1, 0, 0, 0)  # ns
        _go_first(libc)


def _go_first(libc: Any) -> None:
    """Where threads wait for a processor, Linux goes by the length of the turn each has asked for, the shortest first
    (since 6.12: docs.kernel.org/scheduler/sched-eevdf.html; before, this changes nothing). This thread sleeps most of the
    time and does not mind to be interrupted, but on a machine full of others' work it would wait for their turns of
    3 ms to end. It gets no more of the processor for it, and needs no privilege."""
    number, policy = SCHED_SETATTR.get(platform.machine()), os.sched_getscheduler(0)
    if number is None or policy != os.SCHED_OTHER:  # who started it with another policy meant that one
        return
    nice, turn_ns = os.getpriority(os.PRIO_PROCESS, 0), 100_000
    attr = struct.pack("=IIQiIQQQ", 48, policy, SCHED_FLAG_RESET_ON_FORK, nice, 0, turn_ns, 0, 0)  # struct sched_attr
    libc.syscall.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    libc.syscall.restype = ctypes.c_long
    libc.syscall(number, 0, attr, 0)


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
    unrated: int = 0  # those fw was told of for no more than sensors without a `rate`, in lockstep
    late: float = 0.0  # how long after its time the latest of them began, in realtime
    apply: float = 0.0  # giving the simulator the commands
    step: float = 0.0  # its physics
    publish: float = 0.0  # the sensors and the truth of the step
    renders: int = 0
    render: float = 0.0
    scans: int = 0
    lidar: float = 0.0
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False, compare=False)

    def record_render(self, seconds: float) -> None:
        with self._lock:
            self.render += seconds
            self.renders += 1

    def record_scan(self, seconds: float) -> None:
        with self._lock:
            self.lidar += seconds
            self.scans += 1

    def record_publish(self, seconds: float) -> None:
        with self._lock:
            self.publish += seconds

    def _means_unlocked(self, window_s: float) -> dict[str, float]:
        def ms(total: float, n: int) -> float:
            return 1e3 * total / n if n else 0.0

        return {
            "late_ms": round(1e3 * self.late, 3),
            "step_ms": round(ms(self.step, self.steps), 3),
            "apply_ms": round(ms(self.apply, self.steps), 3),
            "publish_ms": round(ms(self.publish, self.steps), 3),
            "lidar_ms": round(ms(self.lidar, self.scans), 3),
            "render_ms": round(ms(self.render, self.renders), 2),
            "renders_per_s": round(self.renders / window_s, 1) if window_s > 0 else 0.0,
        }

    def _reset_unlocked(self) -> None:
        for f in fields(self):
            if f.init:
                setattr(self, f.name, f.default)

    def means(self, window_s: float) -> dict[str, float]:
        """As `status` tells them (spec/control-protocol-v2.md)."""
        with self._lock:
            return self._means_unlocked(window_s)

    def take_means(self, window_s: float) -> dict[str, float]:
        """Atomically snapshot `means(window_s)` and reset all counters."""
        with self._lock:
            out = self._means_unlocked(window_s)
            self._reset_unlocked()
            return out

    def reset(self) -> None:
        with self._lock:
            self._reset_unlocked()


def reachable(host: str) -> str:
    """Where a client reaches what listens on `host`: one that listens on every address is reached on this machine's."""
    return "127.0.0.1" if host in ("", "0.0.0.0", "::") else host
