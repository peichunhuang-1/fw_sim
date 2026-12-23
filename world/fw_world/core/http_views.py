"""The views of a world that runs a `SimBackend`: rendered by the backend on the stepping thread, encoded and streamed
over HTTP by a thread of their own (frame_streamer.py).

A spectator renders at the pacer's rate (in realtime with robot cameras, on a whole multiple of their render grid). A
robot's camera or depth shows the very images its sensor takes, depth in false colour.
"""

from __future__ import annotations

import time
from typing import Any

from .encoders import h264_available
from .frame_streamer import FrameStreamServer
from .interfaces import SensorFrame
from .sensor_math import DepthColorizer
from .view_math import DRAG_EVERY_S, IDLE_EVERY_S, SimRate, realtime_grid_rate
from .views import OpenView, Views


class HttpView(OpenView):
    def __init__(self, name: str, kind: str, width: int, height: int, server: FrameStreamServer) -> None:
        super().__init__(name, kind, width, height)
        self.server = server
        self.render_s = 0.0
        self.shown = float("-inf")  # when it last got a frame (monotonic)
        self.shot: int | None = None  # and that frame's simulated time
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
            self._render(v, time.monotonic(), sync=True)
        except Exception:
            v.close()
            raise
        return v

    def _server(self, port: int) -> FrameStreamServer:
        h264 = "h264_http" in self.world.scene.capabilities().views_stream
        return FrameStreamServer(
            "127.0.0.1",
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

    # -- frames ------------------------------------------------------------------------------------
    def _show(self, v: HttpView, rgb: Any, t_ns: int, now: float, sync: bool = False) -> None:
        v.server.push_rgb(rgb, sync=sync)
        v.sim_rate.note(t_ns)
        v.shot, v.shown, v.dirty = t_ns, now, False
        v.frames += 1

    def _show_sensor(self, v: HttpView, frame: SensorFrame, now: float, sync: bool = False) -> None:
        self._show(v, v.colorize(frame.data) if v.colorize is not None else frame.data, frame.t_ns, now, sync)

    def _render(self, v: HttpView, now: float, sync: bool = False) -> None:
        """A frame of the scene as it is now."""
        w = self.world
        t0 = time.perf_counter()
        if v.sensor is not None:
            frame = w.sampler.render(w.sampler.sensors[v.sensor], w.t_ns)
            if frame is not None:
                self._show_sensor(v, frame, now, sync)
                v.sim_rate = SimRate()  # off the camera's grid: its rate counts the images the sensor takes
        else:
            look = self.look(v)
            v.dirty = False
            if look is not None:
                eye, target, up = (x.tolist() for x in look)
                spec = {"position": eye, "look_at": target, "up": up, "fov": self.spec(v.name)["fov"]}
                frame = w.renderer.view(spec, v.width, v.height, w.t_ns)
                if frame is not None:
                    self._show(v, frame.rgb, w.t_ns, now, sync)
        v.render_s += time.perf_counter() - t0

    def tick(self, now: float) -> None:
        if not self.open:
            return
        self.drop_unwatched(now)
        idle = self.idle()
        grid = None if idle else self._grid_rate()
        for v in list(self.open.values()):
            if v.sensor is not None:
                frame = self.world.sampler.last.get(v.sensor)
                if frame is not None and frame.t_ns != v.shot:
                    self._show_sensor(v, frame, now)
                elif idle and v.dirty:
                    self._render(v, now)
            elif self._due(v, now, idle, grid):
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
        if not v.dirty and (idle or v.shot == w.t_ns):
            return False
        if v.dragged(now):
            return now - v.shown >= DRAG_EVERY_S
        if idle:
            return now - v.shown >= IDLE_EVERY_S
        if grid is None:
            return now - v.shown >= 1.0 / self.pacer.fps
        slot = int(w.k * w.dt * grid + 1e-9)
        if slot == v.slot:
            return False
        v.slot = slot
        return True

    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for name, v in self.open.items():
            encoded, encode_s, size, dropped = v.server.take_encode_stats()
            out[name] = {
                "fps": round(v.frames / window_s, 1) if window_s > 0 else 0.0,
                "sim_hz": v.sim_rate.take(),
                "render_ms": round(1e3 * v.render_s / v.frames, 1) if v.frames else 0.0,
                "encode_ms": round(1e3 * encode_s / encoded, 1) if encoded else 0.0,
                "kib": round(size / encoded / 1024, 1) if encoded else 0.0,
                "dropped": dropped,
            }
            v.frames, v.render_s = 0, 0.0
        return out
