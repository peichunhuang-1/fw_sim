"""The views of a world that runs a `SimBackend`: rendered by the backend (renderer.py), encoded and streamed over HTTP by
a thread of their own (frame_streamer.py).

A spectator renders at the pacer's rate (in realtime with robot cameras, on a whole multiple of their render grid). A
robot's camera or depth shows the very images its sensor takes, depth in false colour.
"""

from __future__ import annotations

import threading
import time
from concurrent.futures import Future
from functools import partial
from typing import Any

from .encoders import h264_available
from .frame_streamer import FrameStreamServer
from .interfaces import SensorFrame
from .sensor_math import DepthColorizer
from .sensor_sampler import PerceptionSensor
from .view_math import DRAG_EVERY_S, IDLE_EVERY_S, SimRate, realtime_grid_rate
from .views import OpenView, Views


class HttpView(OpenView):
    def __init__(self, name: str, kind: str, width: int, height: int, server: FrameStreamServer) -> None:
        super().__init__(name, kind, width, height)
        self.server = server
        self._lock = threading.Lock()
        self.render_s = 0.0
        self.picture: Future[None] | None = None  # the last one asked for: there is one at a time in the making
        self.asked = float("-inf")  # when that was (monotonic)
        self.next = float("-inf")  # when the next one is due, at the pacer's rate
        self.shot: int | None = None  # the simulated time of its last frame
        self.slot: int | None = None  # a spectator on the cameras' grid: the slot of its last render
        self.sensor: tuple[str, str] | None = None  # a robot's camera or depth: its (ns, sensor)
        self.colorize = DepthColorizer() if kind == "depth" else None

    def stream(self) -> dict[str, Any]:
        s = self.server
        out = {
            "url": s.url,
            "port": s.port,
            "transport": s.transport,
            "width": s.width or self.width,
            "height": s.height or self.height,
        }
        return {**out, "codec": s.codec} if s.codec else out

    def counts(self) -> tuple[int, int]:
        return self.server.sent, self.server.dropped

    def watched(self) -> bool:
        return self.server.clients > 0

    def close(self) -> None:
        self.server.close()


class HttpViews(Views):
    def _open(self, v: HttpView) -> HttpView:
        """With its first frame: the stream's size and codec are known from it."""
        try:
            self._render(v, time.monotonic(), first=True)
            if self.world.renderer.unable:
                raise ValueError(f"view {v.name}: {self.world.renderer.unable}")
        except Exception:
            v.close()
            raise
        return v

    def _server(self, port: int) -> FrameStreamServer:
        h264 = "h264_http" in self.world.scene.capabilities().views_stream
        return FrameStreamServer(
            self.world.cfg.host,
            port,
            transport="h264_http" if h264 and h264_available() else "mjpeg_http",
            image_format="auto" if h264 else "png",
        )

    def _open_spectator(self, name: str, width: int, height: int, port: int) -> OpenView:
        v = HttpView(name, "view", width, height, self._server(port))
        self.respec(v)
        return self._open(v)

    def _open_camera(self, name: str, ns: str, sensor: str, port: int) -> OpenView:
        about = self.world.scene.instance(ns).cameras()[sensor]
        v = HttpView(name, about["kind"], about["width"], about["height"], self._server(port))
        v.sensor = (ns, sensor)
        return self._open(v)

    def gone(self, v: HttpView) -> str | None:
        if v.sensor is not None and v.sensor not in self.world.sampler.sensors:
            return f"{v.sensor[0]} has no {v.sensor[1]} any more"
        return None

    def cameras_shown(self) -> list[tuple[str, str]]:
        """The robot cameras an open view shows."""
        return [v.sensor for v in self.open.values() if v.sensor is not None]

    # -- frames, in jobs of the renderer -----------------------------------------------------------
    def _show(self, v: HttpView, rgb: Any, t_ns: int, sync: bool = False, at: float | None = None) -> None:
        v.server.push_rgb(rgb, sync=sync, at=at)
        with v._lock:
            v.sim_rate.note(t_ns)
            v.shot = t_ns
            v.frames += 1

    def _show_sensor(self, v: HttpView, frame: SensorFrame, sync: bool = False) -> None:
        self._show(v, v.colorize(frame.data) if v.colorize is not None else frame.data, frame.t_ns, sync)

    def taken(self, s: PerceptionSensor, frame: SensorFrame) -> None:
        """A robot's camera or depth took an image."""
        for v in list(self.open.values()):  # the world's loop may open one meanwhile
            if v.sensor == (s.ns, s.name):
                self._show_sensor(v, frame)

    def _draw(self, v: HttpView, what: PerceptionSensor | dict[str, Any], t_ns: int, sync: bool) -> None:
        """A frame of a robot's camera or depth, or of what the view spec `what` looks at."""
        t0 = time.perf_counter()
        if isinstance(what, PerceptionSensor):
            image = self.world.sampler.render(what, t_ns)
            if image is not None:
                self._show_sensor(v, image, sync)
                with v._lock:
                    v.sim_rate = SimRate()  # off the camera's grid: its rate counts the images the sensor takes
        else:
            frame = self.world.renderer.view(what, v.width, v.height, t_ns)
            if frame is not None:
                self._show(v, frame.rgb, t_ns, sync, v.asked)
        with v._lock:
            v.render_s += time.perf_counter() - t0

    # -- when --------------------------------------------------------------------------------------
    def _render(self, v: HttpView, now: float, first: bool = False) -> None:
        """Have a frame made of the scene as it is now. The `first` one is waited for, until it is encoded."""
        w, t_ns = self.world, self.world.t_ns
        v.dirty = False
        if v.sensor is not None:
            what = w.sampler.sensors[v.sensor]
        else:
            look = self.look(v)
            if look is None:
                return
            eye, target, up = (x.tolist() for x in look)
            what = {"position": eye, "look_at": target, "up": up, "fov": self.spec(v.name)["fov"]}
        v.asked, draw = now, partial(self._draw, v, what, t_ns, first)
        if first:
            w.renderer.now(t_ns, draw)
        else:
            v.picture = w.renderer.do(t_ns, draw)

    def tick(self, now: float) -> None:
        if not self.open:
            return
        self.drop_unwatched(now)
        idle = self.idle()
        grid = None if idle else self._grid_rate()
        for v in list(self.open.values()):
            if v.picture is not None and not v.picture.done():
                continue
            # A robot's camera shows the images it takes (`taken`): only while the world stands still it needs its own
            due = self._due(v, now, idle, grid) if v.sensor is None else idle and v.dirty
            if due:
                self._render(v, now)

    def _grid_rate(self) -> float | None:
        """Realtime with robot cameras: the rate (sim Hz) the spectators render at, a whole multiple of the cameras'."""
        w = self.world
        grid, target = w.render_grid, w.cfg.rtf if w.mode == "realtime" else 0.0
        if grid is None or target <= 0:
            return None
        return realtime_grid_rate(grid, self.pacer.fps, target) or grid

    def _due(self, v: HttpView, now: float, idle: bool, grid: float | None) -> bool:
        w = self.world
        with v._lock:
            shot = v.shot
        if not v.dirty and (idle or shot == w.t_ns):
            return False
        if v.dragged(now):
            return now - v.asked >= DRAG_EVERY_S
        if idle:
            return now - v.asked >= IDLE_EVERY_S
        if grid is None:
            if now < v.next:
                return False
            # A schedule, not so long after the last one: steps of 2 ms would make 18 ms of every 16.7
            period = 1.0 / self.pacer.fps
            v.next = max(v.next, now - period) + period
            return True
        slot = int(w.k * w.dt * grid + 1e-9)
        if slot == v.slot:
            return False
        v.slot = slot
        return True

    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for name, v in self.open.items():
            encoded, encode_s, size, dropped = v.server.take_encode_stats()
            with v._lock:
                frames, render_s, sim_hz = v.frames, v.render_s, v.sim_rate.take()
                v.frames, v.render_s = 0, 0.0
            out[name] = {
                "fps": round(frames / window_s, 1) if window_s > 0 else 0.0,
                "sim_hz": sim_hz,
                "render_ms": round(1e3 * render_s / frames, 1) if frames else 0.0,
                "encode_ms": round(1e3 * encode_s / encoded, 1) if encoded else 0.0,
                "kib": round(size / encoded / 1024, 1) if encoded else 0.0,
                "dropped": dropped,
            }
        return out
