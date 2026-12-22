"""Live HTTP view lifecycle, port allocation, adaptive pacing, and free-camera pose tracking for GenericWorldServer.

Two kinds of view: a spectator (world.yaml's views) renders at the Pacer's rate (in realtime, on a whole multiple of
the robot cameras' render grid, as Isaac's views do); a robot camera or depth shows the images its sensor takes at its
own rate in simulated time (SensorSampler.last: the very image published on ROS 2), depth in false colour.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from .. import protocol
from ..common import StepMetrics
from ..views_math import DRAG_EVERY_S, DRAG_HOLD_S, IDLE_EVERY_S, VIEW_PORTS, Pacer, SimRate, realtime_grid_rate
from .frame_streamer import FrameStreamServer, h264_available
from .interfaces import SensorFrame, SimBackend
from .sensor_math import DepthColorizer
from .sensor_sampler import SensorSampler

VIEW_EVERY_S = 1.0 / 30.0  # initial running render period (climbs toward 60 fps via Pacer)


class OpenHttpView:
    def __init__(self, name: str, kind: str, width: int, height: int, server: FrameStreamServer) -> None:
        self.name = name
        self.kind = kind
        self.width = width
        self.height = height
        self.server = server
        self.last_push = 0.0
        self.dirty = True  # paused: something it shows changed since its last frame
        self.moved = 0.0  # when move_view last moved it (monotonic)
        self.frames = 0
        self.render_s = 0.0
        self.sensor: tuple[str, str] | None = None  # a robot camera's (ns, sensor)
        self.shot: int | None = None  # the t_ns of the sensor image it showed last
        self.colorize: DepthColorizer | None = None  # depth: its false colour
        self.grid_idx: int | None = None  # realtime on the cameras' grid: the render slot it rendered last
        self.sim_rate = SimRate()  # its frames per simulated second, from their stamps

    def take_stats(self, window_s: float) -> dict[str, Any]:
        """Where a frame's time goes in the world, over the window: the viewer panel sets it beside its own fps."""
        n = self.frames
        enc_n, enc_s, enc_bytes, dropped = self.server.take_encode_stats()
        out: dict[str, Any] = {
            "fps": round(n / window_s, 1) if window_s > 0 else 0.0,
            "sim_hz": self.sim_rate.take(),
            "render_ms": round(1e3 * self.render_s / n, 1) if n else 0.0,
            "encode_ms": round(1e3 * enc_s / enc_n, 1) if enc_n else 0.0,
            "kib": round(enc_bytes / enc_n / 1024, 1) if enc_n else 0.0,
            "dropped": dropped,
        }
        self.frames, self.render_s = 0, 0.0
        return out


class ViewManager:
    """Manages open H.264/MJPEG view streams, free-camera mouse moves, and adaptive per-view render cadence."""

    def __init__(
        self,
        backend: SimBackend,
        *,
        view_port: int,
        views_spec: dict[str, Any],
        broadcast: Callable[[dict[str, Any]], None],
        sampler: SensorSampler | None = None,
    ) -> None:
        self._backend = backend
        self._view_port = view_port
        self._broadcast = broadcast
        self.sampler = sampler if sampler is not None else SensorSampler(backend)
        self.views_spec: dict[str, Any] = dict(views_spec)
        self.view_moves: dict[str, dict[str, Any]] = {}
        self.open_views: dict[str, OpenHttpView] = {}
        self.pacer = Pacer()
        self._synced: int | None = None  # the t_ns a needs_render_state renderer was last brought to

    def mark_dirty(self) -> None:
        for ov in self.open_views.values():
            ov.dirty = True

    def pace(self, rtf: float, target: float, dt: float = 0.0) -> None:
        """Adapt view render fps to physics headroom (Pacer: gives way while the world falls behind its target).
        With robot cameras (a grid), the rate moves a whole step of their grid at a time, as the spectators render
        on it (grid_rate)."""
        if self.open_views:
            grid = self.sampler.grid(dt) if dt > 0 else None
            self.pacer.update(rtf, target, quantum=grid * target if grid and target > 0 else None)

    def _allocate_port(self) -> int:
        used = {v.server.port for v in self.open_views.values()}
        for p in range(self._view_port, self._view_port + VIEW_PORTS):
            if p not in used:
                return p
        return 0  # fallback to OS ephemeral port if configured block is full

    def _camera(self, name: str) -> tuple[str, str] | None:
        """A robot camera view's (ns, sensor), when the world built that camera or depth."""
        if "/" not in name:
            return None
        ns, cam = name.split("/", 1)
        return (ns, cam) if self.sampler.camera(ns, cam) is not None else None

    def wanted_cameras(self) -> list[tuple[str, str]]:
        """The robot cameras an open view shows (to sample when nothing else, such as ROS 2, does)."""
        return [ov.sensor for ov in self.open_views.values() if ov.sensor is not None]

    def spec_for(self, name: str) -> dict[str, Any]:
        return {**self.views_spec[name], **self.view_moves.get(name, {})}

    def set_specs(self, specs: dict[str, Any]) -> None:
        """world.yaml's views changed: a free view whose spec changed goes back to world.yaml's pose."""
        old, self.views_spec = self.views_spec, dict(specs)
        for name in list(self.view_moves):
            if old.get(name) != self.views_spec.get(name):
                del self.view_moves[name]
        self.mark_dirty()

    def view_camera(self, name: str) -> dict[str, Any]:
        s = self.spec_for(name)
        return {"free": bool(s.get("free")), "position": s.get("position"), "look_at": s["look_at"], "fov": s["fov"]}

    def free_cameras(self) -> dict[str, dict[str, Any]]:
        return {n: self.view_camera(n) for n, s in self.views_spec.items() if s.get("free")}

    def move(self, name: str, req: dict[str, Any]) -> dict[str, Any]:
        """A free view moved by the viewer panel's mouse ({position, look_at}, or {reset: true}); never written back."""
        move = protocol.view_move(self.views_spec.get(name), name, req)
        if move is None:
            self.view_moves.pop(name, None)
        else:
            self.view_moves[name] = move
        ov = self.open_views.get(name)
        if ov is not None:
            ov.dirty = True
            ov.moved = time.monotonic()
        return {"name": name, **self.view_camera(name)}

    def open(self, name: str, width: int | None, height: int | None, t_ns: int) -> dict[str, Any]:
        if name in self.open_views:
            self.close(name, "opened again")
        kind = "camera" if "/" in name else "view"
        sensor: tuple[str, str] | None = None
        if kind == "view":
            if name not in self.views_spec:
                raise ValueError(f"unknown view {name!r}")
            w, h = int(width or 640), int(height or 360)
        else:
            sensor = self._camera(name)
            if sensor is None:
                raise ValueError(f"unknown camera {name!r}")
            # the sensor's own image, at its own size (the very image it publishes)
            entry = self.sampler.sensors[sensor].entry
            m = protocol.camera_model(entry)
            w, h = int(m["width"]), int(m["height"])

        caps = self._backend.capabilities()
        wants_h264 = "h264_http" in caps.views_stream
        transport = "h264_http" if (wants_h264 and h264_available()) else "mjpeg_http"
        image_format = "auto" if wants_h264 else "png"
        srv = FrameStreamServer(
            "127.0.0.1",
            self._allocate_port(),
            transport=transport,
            image_format=image_format,
        )
        ov = OpenHttpView(name, kind, w, h, srv)
        ov.sensor = sensor
        if sensor is not None and self.sampler.sensors[sensor].kind == "depth":
            ov.colorize = DepthColorizer()
        self.open_views[name] = ov
        self._synced = None
        try:
            self.push_frame(ov, time.monotonic(), t_ns, sync=True)
        except Exception:
            self.open_views.pop(name, None)
            srv.close()
            raise
        actual_w = srv.width or w
        actual_h = srv.height or h
        reply: dict[str, Any] = {
            "url": srv.url,
            "transport": srv.transport,
            "width": actual_w,
            "height": actual_h,
            "kind": kind,
        }
        if srv.codec:
            reply["codec"] = srv.codec
        return {**reply, "camera": self.view_camera(name)} if kind == "view" else reply

    def close(self, name: str, why: str = "closed") -> None:
        ov = self.open_views.pop(name, None)
        if ov is None:
            return
        ov.server.close()
        self._broadcast({"event": "view", "name": name, "open": False, "why": why})

    def close_all(self, why: str) -> None:
        for name in list(self.open_views):
            self.close(name, why)

    def _sync_render_state(self, t_ns: int) -> None:
        """A renderer that keeps its own scene (Mock) is brought to the physics' now: once per tick."""
        if getattr(self._backend, "needs_render_state", False) and self._synced != t_ns:
            self._backend.apply_state(self._backend.export_state(t_ns))
            self._synced = t_ns

    def _show(
        self, ov: OpenHttpView, frame: SensorFrame, now: float, *, sync: bool = False, sampled: bool = True
    ) -> None:
        rgb = ov.colorize(frame.data) if ov.colorize is not None else frame.data
        ov.server.push_rgb(rgb, sync=sync)
        # the rate counts the sensor's own samples; a frame rendered on demand (opened, paused) is off its grid
        if sampled:
            ov.sim_rate.note(frame.t_ns)
        else:
            ov.sim_rate = SimRate()
        ov.shot = frame.t_ns
        ov.frames += 1
        ov.last_push = now
        ov.dirty = False

    def push_camera(self, ov: OpenHttpView, now: float, t_ns: int, *, render: bool, sync: bool = False) -> bool:
        """A robot camera view: its sensor's newest image when it took one since the view's last, else (`render`)
        one rendered now. Returns whether it rendered."""
        assert ov.sensor is not None
        frame = self.sampler.last.get(ov.sensor)
        if frame is not None and frame.t_ns != ov.shot:
            self._show(ov, frame, now, sync=sync)
            return False
        s = self.sampler.sensors.get(ov.sensor)
        if not render or s is None:
            return False
        t0 = time.perf_counter()
        self._sync_render_state(t_ns)
        frame = self.sampler.render(s, t_ns)
        if frame is not None:
            ov.render_s += time.perf_counter() - t0
            self._show(ov, frame, now, sync=sync, sampled=False)
        return True

    def push_frame(self, ov: OpenHttpView, now: float, t_ns: int, *, sync: bool = False) -> None:
        if ov.sensor is not None:
            self.push_camera(ov, now, t_ns, render=True, sync=sync)
            return
        spec = (
            self.spec_for(ov.name)
            if ov.name in self.views_spec
            else {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5], "fov": 70.0}
        )
        t0 = time.perf_counter()
        self._sync_render_state(t_ns)
        frame = self._backend.render_view(spec, ov.width, ov.height, t_ns)
        t1 = time.perf_counter()
        ov.dirty = False
        if frame is not None:
            ov.server.push_rgb(frame.rgb, sync=sync)
            ov.sim_rate.note(t_ns)
            ov.frames += 1
            ov.render_s += t1 - t0
            ov.last_push = now

    def grid_rate(self, dt: float, rtf_target: float) -> float | None:
        """Realtime with robot cameras: the spectators' render rate (sim Hz), a whole multiple of the cameras' grid
        (realtime_grid_rate; the grid itself when the Pacer's rate is not above it). None: no cameras, or not
        realtime (`rtf_target` 0)."""
        grid = self.sampler.grid(dt) if dt > 0 else None
        if grid is None or rtf_target <= 0:
            return None
        return realtime_grid_rate(grid, self.pacer.fps, rtf_target) or grid

    def tick(
        self,
        now: float,
        *,
        paused: bool,
        t_ns: int,
        cost: StepMetrics,
        k: int = 0,
        dt: float = 0.0,
        rtf_target: float = 0.0,
    ) -> None:
        """Robot cameras: their sensor's newest image (paused and something changed: one rendered now).
        Spectators: running, paced (realtime with cameras: on their grid);
        dragging, DRAG_EVERY_S; paused, when dirty."""
        if not self.open_views:
            return
        self._synced = None
        grid_rate = None if paused else self.grid_rate(dt, rtf_target)
        for ov in list(self.open_views.values()):
            if ov.sensor is not None:
                t0 = time.perf_counter()
                if self.push_camera(ov, now, t_ns, render=paused and ov.dirty):
                    cost.render += time.perf_counter() - t0
                    cost.renders += 1
                continue
            dragging = now - ov.moved < DRAG_HOLD_S
            if dragging and (not paused or ov.dirty):
                due = now - ov.last_push >= DRAG_EVERY_S
            elif grid_rate is not None:
                slot = int(k * dt * grid_rate + 1e-9)
                due = slot != ov.grid_idx
                if due:
                    ov.grid_idx = slot
            elif not paused:
                due = now - ov.last_push >= 1.0 / self.pacer.fps
            elif not ov.dirty:
                continue
            else:
                due = now - ov.last_push >= IDLE_EVERY_S
            if due:
                t0 = time.perf_counter()
                self.push_frame(ov, now, t_ns)
                cost.render += time.perf_counter() - t0
                cost.renders += 1

    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        return {n: ov.take_stats(window_s) for n, ov in self.open_views.items()}

    def status_dict(self) -> dict[str, dict[str, Any]]:
        return {
            n: {
                "url": v.server.url,
                "transport": v.server.transport,
                "kind": v.kind,
                "width": v.server.width or v.width,
                "height": v.server.height or v.height,
                "sent": v.server.sent,
                "dropped": v.server.dropped,
            }
            for n, v in self.open_views.items()
        }
