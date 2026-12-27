"""What takes long beside the physics: a backend's pictures and lidar scans, and what is made of them. Each shows the
scene as it was when it was asked for. Where the backend can (`draws_beside`), a thread of its own makes them while the
physics steps on; elsewhere they are made at once.
"""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import Executor, Future, ThreadPoolExecutor
from typing import Any, TypeVar

from ..common import StepMetrics
from .interfaces import CannotDraw, SensorFrame, SimBackend, ViewFrame

T = TypeVar("T")

MOST = 4  # jobs that may wait: with more to do the physics waits, so that no picture is left out or comes ages late


class _AtOnce(Executor):
    """Does each job as it is told."""

    def submit(self, fn: Callable[..., T], /, *args: Any, **kwargs: Any) -> Future[T]:
        done: Future[T] = Future()
        done.set_result(fn(*args, **kwargs))
        return done


class Renderer:
    """Its jobs are done one after the other, all on one thread: an OpenGL context belongs to the thread that made it."""

    def __init__(self, backend: SimBackend, cost: StepMetrics) -> None:
        self.backend, self.cost = backend, cost
        self._thread = ThreadPoolExecutor(1, "fw_sim draw") if backend.draws_beside else _AtOnce()
        self._jobs: deque[Future[Any]] = deque()
        self._closed = False
        self.unable = ""  # why the last picture could not be drawn (CannotDraw)

    # -- on the thread that steps the world --------------------------------------------------------
    def do(self, t_ns: int, job: Callable[[], T]) -> Future[T]:
        """Have `job` done with the scene as it is now, at `t_ns`: `view`, `sensor` and the backend's `lidar_ranges`
        show it so. What it raises is raised to who asks for the next, or waits."""
        self.wait(MOST)
        self._jobs.append(self._submit(t_ns, job))
        return self._jobs[-1]

    def now(self, t_ns: int, job: Callable[[], T]) -> T:
        """`do` it and wait for it. What it raises is raised here, and to nobody else."""
        return self._submit(t_ns, job).result()

    def _submit(self, t_ns: int, job: Callable[[], T]) -> Future[T]:
        frozen = self.backend.freeze(t_ns)

        def run() -> T:
            self.backend.thaw(frozen)
            return job()

        return self._thread.submit(run)

    def wait(self, leave: int = 0) -> None:
        """Until no more than `leave` jobs are to be done: 0 before the scene is changed other than by a step."""
        while self._jobs and (len(self._jobs) > leave or self._jobs[0].done()):
            self._jobs.popleft().result()

    def close(self) -> None:
        """Do what is left, and shut the backend down."""
        if self._closed:
            return
        self._closed = True
        try:
            self.wait()
        finally:
            try:
                self._thread.submit(self.backend.shutdown).result()
            finally:
                self._thread.shutdown()

    # -- in a job ----------------------------------------------------------------------------------
    def _picture(self, render: Callable[[], T | None]) -> T | None:
        t0, was = time.perf_counter(), self.unable
        try:
            out, self.unable = render(), ""
        except CannotDraw as e:
            self.unable = str(e)
            if not was:
                self.backend.log(f"cameras and views have no pictures, and the world goes on without: {e}", "warn")
            return None
        self.cost.render += time.perf_counter() - t0
        self.cost.renders += 1
        return out

    def view(self, spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        return self._picture(lambda: self.backend.render_view(spec, width, height, t_ns))

    def sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        return self._picture(lambda: self.backend.render_sensor(ns, name, entry, t_ns))
