"""The views of an Isaac Sim world: rendered by RTX, encoded and streamed without leaving the GPU (H.264 over RTSP:
omni.kit.livestream.rtsp, NVENC), and only while a panel has them open."""

from __future__ import annotations

import contextlib
import logging
import math
import threading
import time
from collections.abc import Callable
from typing import Any

import numpy as np
import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]
import warp as wp  # pyright: ignore[reportMissingImports]
from isaacsim.core.utils.extensions import enable_extension  # pyright: ignore[reportMissingImports]
from pxr import Gf, UsdGeom

from ... import protocol
from ...common import reachable
from ...core.sensor_math import DepthColorizer, turbo_lut
from ...core.view_math import (
    DRAG_EVERY_S,
    FPS_MAX,
    IDLE_EVERY_S,
    KEEPALIVE_S,
    SIZES,
    SimRate,
    SmoothRate,
    lockstep_period,
    realtime_grid_rate,
    stream_scale,
)
from ...core.views import OpenView, Views
from . import viewkernels
from .cameras import APERTURE, DEVICE, VIEW_DLSS, Camera, set_render_quality

VIEWS = "/World/fw_sim_views"  # the prim the spectators' cameras are under
MOUNT = "/fw_sim"  # of the RTSP server

IDLE_RENDERS = 6  # paused: from an edit to the first picture that shows it, RTX takes up to five
STAMP_RATE = 2  # nanoseconds of the clock to one of a frame's stamp

logger = logging.getLogger(__name__)


class Stream:
    """One RTSP server and the thread that hands it frames. It has three buffers on the GPU: the last frame (sent again
    after KEEPALIVE_S), one waiting for the thread or being sent, and one to write the next into. A frame still waiting
    when a newer one comes is dropped for it.

    The server sends a frame when its stamp comes, counted from a client's first one, and that is 60 to 110 ms after it
    got it. Stamped with a clock that runs at half speed (STAMP_RATE) every frame is late, and is sent at once;
    extension/src/rtsp.ts undoes it."""

    def __init__(self, port: int, w: int, h: int, host: str = "127.0.0.1") -> None:
        from omni.kit.livestream.core import (  # pyright: ignore[reportMissingImports]  there once RtspViews enabled it
            Server,
            ServerConfig,
        )

        self.port, self.w, self.h = port, w, h
        self.url = f"rtsp://{reachable(host)}:{port}{MOUNT}"  # its server listens on all of them
        self._server = Server("rtsp")
        config = ServerConfig(width=w, height=h, target_fps=int(FPS_MAX), stream_port=port, rtsp_mount_point=MOUNT)
        if not self._server.start(config):
            self._server.close()
            raise ValueError(f"the view's RTSP server did not start on port {port}")
        self.buffers = [wp.zeros((h, w, 4), dtype=wp.uint8, device=DEVICE) for _ in range(3)]
        self._written = [wp.Event(DEVICE, enable_timing=False) for _ in range(3)]  # on the GPU, one for each buffer
        self._sources: list[Any] = [None] * 3  # what a buffer is still being written from
        self._cv = threading.Condition()
        self._waiting: tuple[int, bool, float] | None = (
            None  # (buffer, whether it may still be being written, its time)
        )
        self._busy: set[int] = set()
        self._last: int | None = None
        self._closed = False
        self.pushed_at = 0.0
        self.sent = 0
        self.dropped = 0
        self._thread = threading.Thread(target=self._run, name=f"fw_sim view :{port}", daemon=True)
        self._thread.start()

    def write(self, kernel: Any, inputs: Callable[[Any], list[Any]], source: Any = None) -> int | None:
        """Start writing the next frame: launch `kernel` with inputs(buffer). Returns the buffer; None: none is free,
        and the frame is dropped."""
        with self._cv:
            i = next((i for i in range(3) if i not in self._busy and i != self._last), None)
        if i is not None:
            self._sources[i] = source
            wp.launch(kernel, dim=(self.h, self.w), device=DEVICE, inputs=inputs(self.buffers[i]))
        return i

    def push(self, i: int, now: float) -> None:
        """Buffer i, the picture of time `now`, to the clients, once what was launched to write it is done."""
        wp.get_stream(DEVICE).record_event(self._written[i])
        with self._cv:
            if self._waiting is not None:
                self._busy.discard(self._waiting[0])
                self._sources[self._waiting[0]] = None
                self.dropped += 1
            self._waiting, self._last, self.pushed_at = (i, True, now), i, now
            self._busy.add(i)
            self._cv.notify()

    def again(self, now: float) -> None:
        """The last frame once more, unless one is on its way."""
        with self._cv:
            self.pushed_at = now
            if self._last is None or self._waiting is not None or self._last in self._busy:
                return
            self._waiting = (self._last, False, now)
            self._busy.add(self._last)
            self._cv.notify()

    def watched(self) -> bool:
        return bool(self._server.is_client_connected())

    def _run(self) -> None:
        while True:
            with self._cv:
                while self._waiting is None and not self._closed:
                    self._cv.wait()
                if self._closed or self._waiting is None:
                    return
                (i, fresh, at), self._waiting = self._waiting, None
            if fresh:
                wp.synchronize_event(self._written[i])
            self._sources[i] = None
            t = int(at * 1e9) // STAMP_RATE
            ok = self._server.stream_video_cuda_buffer_timed(self.buffers[i].ptr, self.w * 4, self.w, self.h, t, t)
            with self._cv:
                self._busy.discard(i)
                self.sent += bool(ok)

    def close(self) -> None:
        with self._cv:
            self._closed = True
            self._cv.notify()
        self._thread.join(timeout=2.0)
        self._server.stop()
        self._server.close()
        if not self._thread.is_alive():
            self._sources = [None] * 3


class RtspView(OpenView):
    def __init__(self, name: str, kind: str, width: int, height: int, port: int, host: str = "127.0.0.1") -> None:
        super().__init__(name, kind, width, height)
        self.rtsp = Stream(port, width, height, host)
        self.shown = 0.0  # when it last got a frame (monotonic)
        self._dropped = 0  # by the last take_stats

    def stream(self) -> dict[str, Any]:
        s = self.rtsp
        return {"url": s.url, "port": s.port, "transport": "rtsp_h264", "mount": MOUNT, "width": s.w, "height": s.h}

    def counts(self) -> tuple[int, int]:
        return self.rtsp.sent, self.rtsp.dropped

    def dropped_since(self) -> int:
        dropped, self._dropped = self.rtsp.dropped - self._dropped, self.rtsp.dropped
        return dropped

    def watched(self) -> bool:
        return self.rtsp.watched()

    def close(self) -> None:
        self.rtsp.close()


class Spectator(RtspView):
    """A view of world.yaml's: a USD camera of its own, and its render product."""

    def __init__(self, name: str, width: int, height: int, port: int, stage: Any, host: str = "127.0.0.1") -> None:
        super().__init__(name, "view", width, height, port, host)
        self._stage, self._path = stage, f"{VIEWS}/{name}"
        try:
            self._camera = UsdGeom.Camera.Define(stage, self._path)
            self._camera.CreateHorizontalApertureAttr(APERTURE)
            self._camera.CreateVerticalApertureAttr(APERTURE * height / width)
            self._camera.CreateClippingRangeAttr(Gf.Vec2f(0.05, 1000.0))
            xf = UsdGeom.Xformable(self._camera.GetPrim())
            xf.ClearXformOpOrder()
            self._pose = xf.AddTransformOp(UsdGeom.XformOp.PrecisionDouble)
            self._render_product = rep.create.render_product(self._path, (width, height))
            set_render_quality(stage, self._render_product, VIEW_DLSS)
            self._rgb = rep.AnnotatorRegistry.get_annotator("rgb", device="cuda")
            self._rgb.attach([self._render_product])
        except Exception:
            super().close()
            raise

    def set_fov(self, degrees: float) -> None:
        self._camera.CreateFocalLengthAttr(APERTURE / 2.0 / math.tan(math.radians(degrees) / 2.0))

    def aim(self, *look: Any) -> None:
        """From where, to where, and what is up. Rounded, so that a robot at rest leaves the camera at rest."""
        eye, target, up = (Gf.Vec3d(*np.round(x, 6).tolist()) for x in look)
        self._pose.Set(Gf.Matrix4d().SetLookAt(eye, target, up).GetInverse())

    def write(self) -> int | None:
        """What was rendered last, on its way into the stream's buffer; None: there is nothing yet, or none is free."""
        data = self._rgb.get_data()
        if tuple(getattr(data, "shape", ()))[:2] != (self.height, self.width):
            return None
        return self.rtsp.write(viewkernels.rgba, lambda out: [data, out, 1], data)

    def close(self) -> None:
        super().close()
        with contextlib.suppress(Exception):
            self._rgb.detach([self._render_product])
            self._render_product.destroy()
        self._stage.RemovePrim(self._path)


class CameraView(RtspView):
    """A robot's camera or depth: its last picture, enlarged by a whole factor, depth in false colour."""

    def __init__(self, name: str, camera: Camera, port: int, colours: Any, host: str = "127.0.0.1") -> None:
        self.camera, self._scale, self._colours = camera, stream_scale(camera.w, camera.h), colours
        super().__init__(name, camera.kind, camera.w * self._scale, camera.h * self._scale, port, host)
        self.shot: int | None = None
        self._depths = DepthColorizer()

    def write(self) -> int | None:
        """The camera's picture, if it is another than the one shown."""
        c, s = self.camera, self._scale
        if c.shot is None or c.shot == self.shot:
            return None
        if c.kind == "camera":
            i = self.rtsp.write(viewkernels.rgba, lambda out: [c.picture, out, s])
        else:
            wp.synchronize_stream(c._stream)
            far = self._depths.far(c.pixels)
            i = self.rtsp.write(viewkernels.depth, lambda out: [c.picture, self._colours, out, s, far])
        if i is not None:
            self.shot, self.dirty = c.shot, False
        return i


class RtspViews(Views):
    """`world` (IsaacServer) also calls `due` at every step, and `before_render` and `on_render` around its renders."""

    def __init__(self, world: Any, base_port: int, specs: dict[str, Any]) -> None:
        super().__init__(world, base_port, specs)
        self._colours: Any = None  # of a depth's picture, on the GPU
        self._next_render = 0.0
        self._render_started = 0.0
        self._render_s = 0.0  # since the last take_stats
        self._renders = 0
        self._next_idle = 0.0
        self._smooth_rate = SmoothRate()
        self._next_camera = 0.0

    # -- opening -----------------------------------------------------------------------------------
    def _ready(self) -> None:
        if self._colours is None:
            enable_extension("omni.kit.livestream.rtsp")
            wp.init()
            viewkernels.warm_up(DEVICE)
            self._colours = viewkernels.lut(DEVICE, turbo_lut())

    def _start(self, v: RtspView) -> RtspView:
        """With a frame at once, which the encoder needs to answer a client."""
        i = v.rtsp.write(viewkernels.fill, lambda out: [out, wp.uint8(40), wp.uint8(30), wp.uint8(30)])
        if i is not None:
            v.rtsp.push(i, time.monotonic())
        return v

    def _open_spectator(self, name: str, width: int, height: int, port: int) -> OpenView:
        if (width, height) not in SIZES:
            raise ValueError(f"a view is {', '.join(f'{w}x{h}' for w, h in SIZES)}, not {width}x{height}")
        self._ready()
        v = Spectator(name, width, height, port, self.world.scene.stage, self.world.cfg.host)
        self.respec(v)
        return self._start(v)

    def _open_camera(self, name: str, ns: str, sensor: str, port: int) -> OpenView:
        self._ready()
        return self._start(
            CameraView(name, self.world.cameras.by_sensor[(ns, sensor)], port, self._colours, self.world.cfg.host)
        )

    def respec(self, v: Spectator) -> None:
        super().respec(v)
        v.set_fov(self.spec(v.name)["fov"])

    def gone(self, v: RtspView) -> str | None:
        if not isinstance(v, CameraView):
            return None
        s = v.camera.sensor
        return None if self.world.cameras.by_sensor.get((s.ns, s.name)) is v.camera else f"{s.ns} has no {s.name} now"

    # -- the world's renders -----------------------------------------------------------------------
    def due(self, k: int, now: float) -> bool:
        """Whether a spectator wants a render at step k: one render serves all of them, and the cameras."""
        if not self.spectators():
            return False
        w = self.world
        if w.mode == "lockstep":
            if w.cfg.smooth_views and w.render_grid:
                return protocol.due(self._smooth_rate(w.render_grid, w.rtf), k, w.dt)
            period = lockstep_period(w.dt, w.render_grid)
            return period is not None and k % period == 0
        if w.render_grid and w.cfg.rtf > 0:
            rate = realtime_grid_rate(w.render_grid, self.pacer.fps, w.cfg.rtf)
            return rate is not None and protocol.due(rate, k, w.dt)
        return now >= self._next_render

    def _guarded(self, v: RtspView, what: str, do: Callable[[], Any]) -> Any:
        """do() for view v: one that fails is closed with the reason, and does not stop the world."""
        try:
            return do()
        except Exception as e:
            logger.exception("view %s failed while %s", v.name, what)
            self.close_view(v.name, f"it failed ({what}: {type(e).__name__}: {e})")
            return None

    def _aim(self, v: Spectator) -> None:
        look = self.look(v)
        if look is not None:
            v.aim(*look)

    def before_render(self) -> None:
        self._render_started = time.monotonic()
        for v in self.spectators():
            self._guarded(v, "aiming it", lambda v=v: self._aim(v))

    def on_render(self) -> None:
        """Every spectator has a new frame, FPS_MAX at most."""
        start, period = self._render_started, 1.0 / self.pacer.fps
        late = start - self._next_render > 2.0 * period
        self._next_render = start + period if late else self._next_render + period
        self._render_s += time.monotonic() - start
        self._renders += 1
        self._send([v for v in self.spectators() if start - v.shown >= 0.75 / FPS_MAX], start)

    def stepped(self) -> None:
        self._send([v for v in self.open.values() if v.kind != "view"], time.monotonic())

    def _send(self, views: list[Any], now: float) -> list[Any]:
        """The next frame of each that has one. Returns those."""
        written = [(v, i) for v in views if (i := self._guarded(v, "its frame", v.write)) is not None]
        for v, i in written:
            v.rtsp.push(i, now)
            v.shown = now
            v.frames += 1
            v.sim_rate.note(v.shot if isinstance(v, CameraView) else self.world.t_ns)
        return [v for v, _ in written]

    # -- while the world stands still --------------------------------------------------------------
    def tick(self, now: float) -> None:
        if not self.open:
            return
        self.drop_unwatched(now)
        for v in self.open.values():
            if now - v.rtsp.pushed_at > KEEPALIVE_S:
                v.rtsp.again(now)
        if self.idle():
            self._show_cameras(now)
            self._show_spectators(now)

    def _show_spectators(self, now: float) -> None:
        dirty = [v for v in self.spectators() if v.dirty]
        if not dirty or now < self._next_idle:
            return
        if any(v.dragged(now) for v in dirty):
            self._next_idle = now + DRAG_EVERY_S
            self.world.render()
            return
        self._next_idle = now + IDLE_EVERY_S
        for _ in range(IDLE_RENDERS):
            for v in self.spectators():
                v.shown = 0.0  # what it got shows the scene before: the next render's is due whatever the time
            self.world.render()
        for v in self.spectators():
            v.dirty = False

    def _show_cameras(self, now: float) -> None:
        """A robot camera's view that has no picture yet gets one of now: the world publishes none while it stands."""
        want = [v for v in self.open.values() if isinstance(v, CameraView) and v.dirty]
        if not want or now < self._next_camera:
            return
        self._next_camera = now + IDLE_EVERY_S
        self.world.settle()  # its last published one is out of the buffers
        self.world.render()
        self.world.render()  # RTX is one render behind
        for v in want:
            v.shot = None
        seen = [v for v in want if self._guarded(v, "its camera", lambda v=v: v.camera.look(self.world.t_ns))]
        for v in self._send(seen, now):
            v.sim_rate = SimRate()  # off the camera's grid: its rate counts the pictures it publishes

    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        render_ms = round(1e3 * self._render_s / self._renders, 1) if self._renders else 0.0
        self._render_s, self._renders = 0.0, 0
        out: dict[str, dict[str, Any]] = {}
        for name, v in self.open.items():
            out[name] = {
                "fps": round(v.frames / window_s, 1) if window_s > 0 else 0.0,
                "sim_hz": v.sim_rate.take(),
                "render_ms": render_ms,
                "render_scope": "cpu",  # the render call: RTX goes on behind it, on the GPU
                "encode_ms": None,
                "kib": None,
                "dropped": v.dropped_since(),
            }
            v.frames = 0
        return out
