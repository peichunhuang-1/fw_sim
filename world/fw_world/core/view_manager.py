"""Live HTTP view lifecycle, port allocation, throttling, and free-camera pose tracking for GenericWorldServer."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from .. import protocol
from ..common import StepMetrics
from .frame_streamer import FrameStreamServer
from .interfaces import SimBackend

VIEW_PORTS = 8
VIEW_EVERY_S = 1.0 / 15.0  # running: an open view's render period
IDLE_EVERY_S = 0.2  # paused: a view renders only when something changed, at most this often
DRAG_EVERY_S = 1.0 / 30.0  # paused: a free view the mouse moves (move_view) renders this often
DRAG_HOLD_S = 0.25  # a free view moved this recently is still being moved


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
        self.encode_s = 0.0
        self.bytes = 0

    def take_stats(self, window_s: float) -> dict[str, float]:
        """Where a frame's time goes in the world, over the window: the viewer panel sets it beside its own fps."""
        n = self.frames
        out = {
            "fps": round(n / window_s, 1) if window_s > 0 else 0.0,
            "render_ms": round(1e3 * self.render_s / n, 1) if n else 0.0,
            "encode_ms": round(1e3 * self.encode_s / n, 1) if n else 0.0,
            "kib": round(self.bytes / n / 1024) if n else 0,
        }
        self.frames, self.render_s, self.encode_s, self.bytes = 0, 0.0, 0.0, 0
        return out


class ViewManager:
    """Manages open MJPEG/PNG view streams, free-camera mouse moves, and per-view render cadence."""

    def __init__(
        self,
        backend: SimBackend,
        *,
        view_port: int,
        views_spec: dict[str, Any],
        broadcast: Callable[[dict[str, Any]], None],
    ) -> None:
        self._backend = backend
        self._view_port = view_port
        self._broadcast = broadcast
        self.views_spec: dict[str, Any] = dict(views_spec)
        self.view_moves: dict[str, dict[str, Any]] = {}
        self.open_views: dict[str, OpenHttpView] = {}

    def mark_dirty(self) -> None:
        for ov in self.open_views.values():
            ov.dirty = True

    def _allocate_port(self) -> int:
        used = {v.server.port for v in self.open_views.values()}
        for p in range(self._view_port, self._view_port + VIEW_PORTS):
            if p not in used:
                return p
        return 0  # fallback to OS ephemeral port if configured block is full

    def _camera_info(self, name: str) -> tuple[str, dict[str, Any]] | None:
        if "/" not in name:
            return None
        ns, cam = name.split("/", 1)
        for inst in self._backend.instances_summary():
            if inst.get("ns") == ns:
                info = (inst.get("cameras") or {}).get(cam)
                if info is not None:
                    return ns, info
        return None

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
        cam_info: dict[str, Any] | None = None
        if kind == "view":
            if name not in self.views_spec:
                raise ValueError(f"unknown view {name!r}")
        else:
            found = self._camera_info(name)
            if found is None:
                raise ValueError(f"unknown camera {name!r}")
            cam_info = found[1]
        w = int(width or (cam_info.get("width") if cam_info else None) or 640)
        h = int(height or (cam_info.get("height") if cam_info else None) or 360)
        srv = FrameStreamServer("127.0.0.1", self._allocate_port())
        ov = OpenHttpView(name, kind, w, h, srv)
        self.open_views[name] = ov
        try:
            self.push_frame(ov, time.monotonic(), t_ns)
        except Exception:
            self.open_views.pop(name, None)
            srv.close()
            raise
        reply = {"url": srv.url, "transport": "mjpeg_http", "width": w, "height": h, "kind": kind}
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

    def push_frame(self, ov: OpenHttpView, now: float, t_ns: int) -> None:
        if ov.kind == "camera":
            found = self._camera_info(ov.name)
            if found is None:
                return
            ns, cam_info = found
            spec: dict[str, Any] = {
                "follow": ns,
                "link": cam_info.get("frame"),
                "mode": "full",
                "offset": [0.0, 0.0, 0.0],
                "look_at": [1.0, 0.0, 0.0],
                "fov": float(cam_info.get("fov") or 70.0),
            }
        else:
            spec = (
                self.spec_for(ov.name)
                if ov.name in self.views_spec
                else {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5], "fov": 70.0}
            )
        t0 = time.perf_counter()
        state = self._backend.export_state(t_ns)
        self._backend.apply_state(state)
        frame = self._backend.render_view(spec, ov.width, ov.height, t_ns)
        t1 = time.perf_counter()
        ov.dirty = False
        if frame is not None:
            ov.bytes += ov.server.push_rgb(frame.rgb)
            ov.frames += 1
            ov.render_s += t1 - t0
            ov.encode_s += time.perf_counter() - t1
            ov.last_push = now

    def tick(self, now: float, *, paused: bool, t_ns: int, cost: StepMetrics) -> None:
        """Running: every view at VIEW_EVERY_S. Paused: render only when dirty at IDLE_EVERY_S (or DRAG_EVERY_S)."""
        if not self.open_views:
            return
        for ov in list(self.open_views.values()):
            if not paused:
                period = VIEW_EVERY_S
            elif not ov.dirty:
                continue
            else:
                period = DRAG_EVERY_S if now - ov.moved < DRAG_HOLD_S else IDLE_EVERY_S
            if now - ov.last_push >= period:
                t0 = time.perf_counter()
                self.push_frame(ov, now, t_ns)
                cost.render += time.perf_counter() - t0
                cost.renders += 1

    def take_stats(self, window_s: float) -> dict[str, dict[str, float]]:
        return {n: ov.take_stats(window_s) for n, ov in self.open_views.items()}

    def status_dict(self) -> dict[str, dict[str, Any]]:
        return {
            n: {
                "url": v.server.url,
                "transport": "mjpeg_http",
                "kind": v.kind,
                "width": v.width,
                "height": v.height,
                "sent": v.server.sent,
                "dropped": v.server.dropped,
            }
            for n, v in self.open_views.items()
        }
