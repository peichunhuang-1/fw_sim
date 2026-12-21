"""Spectator views (plan 2026-11-28-plan-viewer-and-world-folder.md, V-1): what a viewer panel of the extension shows,
H.264 over RTSP (omni.kit.livestream.rtsp, NVENC on the GPU), and only while a panel has it open.

Pure math helpers live in `views_math.py` and are re-exported here for backwards compatibility.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from collections.abc import Callable
from typing import Any, cast

import numpy as np

from . import protocol
from .views_math import (
    APERTURE,
    DRAG_EVERY_S,
    DRAG_HOLD_S,
    FPS_MAX,
    FPS_MIN,
    FPS_START,
    FPS_UNPACED,
    IDLE_EVERY_S,
    KEEPALIVE_S,
    LOCKSTEP_FPS,
    LOCKSTEP_FPS_MIN,
    MIN_SIDE,
    MOUNT,
    ORPHAN_S,
    SIZES,
    VIEW_DLSS,
    VIEW_PORTS,
    VIEWS_PRIM,
    Pacer,
    SimRate,
    Smoother,
    km,
    lockstep_period,
    port_free,
    realtime_grid_rate,
    safe_look,
    set_render_quality,
    stream_scale,
    turbo,
    view_pose,
    yaw_of,
    yaw_quat,
)

__all__ = [
    "APERTURE",
    "CameraView",
    "DRAG_EVERY_S",
    "DRAG_HOLD_S",
    "FPS_MAX",
    "FPS_MIN",
    "FPS_START",
    "FPS_UNPACED",
    "IDLE_EVERY_S",
    "KEEPALIVE_S",
    "LOCKSTEP_FPS",
    "LOCKSTEP_FPS_MIN",
    "MIN_SIDE",
    "MOUNT",
    "ORPHAN_S",
    "Open",
    "Pacer",
    "SIZES",
    "Smoother",
    "Spectator",
    "Stream",
    "VIEWS_PRIM",
    "VIEW_PORTS",
    "Views",
    "km",
    "lockstep_period",
    "port_free",
    "realtime_grid_rate",
    "safe_look",
    "stream_scale",
    "turbo",
    "view_pose",
    "yaw_of",
    "yaw_quat",
]

logger = logging.getLogger(__name__)


# -- streaming ---------------------------------------------------------------------------------------------------------


class Stream:
    """One RTSP server and the thread that hands it frames. Three BGRA buffers on the GPU: the last frame (kept for
    KEEPALIVE_S), one waiting for the thread or being sent, one to write the next into (target); a frame still waiting
    when a newer one comes is dropped for it."""

    def __init__(self, wp: Any, device: Any, port: int, w: int, h: int) -> None:
        from omni.kit.livestream.core import Server, ServerConfig  # pyright: ignore[reportMissingImports]

        self.wp, self.port, self.w, self.h = wp, port, w, h
        self.srv = Server("rtsp")
        if not self.srv.start(
            ServerConfig(width=w, height=h, target_fps=int(FPS_MAX), stream_port=port, rtsp_mount_point=MOUNT)
        ):
            self.srv.close()
            raise ValueError(f"the view's RTSP server did not start on port {port}")
        self.bufs = [wp.zeros((h, w, 4), dtype=wp.uint8, device=device) for _ in range(3)]
        self.events = [wp.Event(device, enable_timing=False) for _ in range(3)]
        self.hold: list[Any] = [None, None, None]  # keeps temp GPU inputs alive until events[i] completes
        self.cv = threading.Condition()
        self.pending: tuple[int, bool] | None = None
        self.busy: set[int] = set()
        self.last: int | None = None
        self.pushed_at = 0.0
        self.sent = 0
        self.dropped = 0
        self.closed = False
        self.thread = threading.Thread(target=self.run, name=f"fw_sim view :{port}", daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"rtsp://127.0.0.1:{self.port}{MOUNT}"

    def target(self) -> int | None:
        """The buffer to write the next frame into, or None (then the frame is dropped)."""
        with self.cv:
            for i in range(len(self.bufs)):
                if i not in self.busy and i != self.last:
                    return i
        return None

    def push(self, i: int, now: float, *, sync_event: bool = False) -> None:
        """Buffer i to the clients; when sync_event is True, the worker awaits events[i] before encoding."""
        with self.cv:
            if self.pending is not None:
                old_i, _ = self.pending
                self.busy.discard(old_i)
                self.hold[old_i] = None
                self.dropped += 1
            self.pending, self.last, self.pushed_at = (i, sync_event), i, now
            self.busy.add(i)
            self.cv.notify()

    def again(self, now: float) -> None:
        """The last frame once more, unless one is on its way."""
        with self.cv:
            self.pushed_at = now
            if self.last is None or self.pending is not None or self.last in self.busy:
                return
            self.pending = (self.last, False)
            self.busy.add(self.last)
            self.cv.notify()

    def clients(self) -> bool:
        return bool(self.srv.is_client_connected())

    def stats(self) -> tuple[int, int, float]:
        """Thread-safe snapshot of (sent, dropped, pushed_at)."""
        with self.cv:
            return self.sent, self.dropped, self.pushed_at

    def run(self) -> None:
        while True:
            with self.cv:
                while self.pending is None and not self.closed:
                    self.cv.wait()
                pending = self.pending
                if self.closed or pending is None:  # the wait ends on one or the other: None only when closed
                    return
                i, sync_event = pending
                self.pending = None
            if sync_event:
                self.wp.synchronize_event(self.events[i])
            self.hold[i] = None
            t = time.monotonic_ns()
            ok = self.srv.stream_video_cuda_buffer_timed(self.bufs[i].ptr, self.w * 4, self.w, self.h, t, t)
            with self.cv:
                self.busy.discard(i)
                self.sent += bool(ok)

    def close(self) -> None:
        with self.cv:
            self.closed = True
            self.cv.notify()
        self.thread.join(timeout=2.0)
        self.hold = [None, None, None]
        self.srv.stop()
        self.srv.close()


# -- what a view shows -------------------------------------------------------------------------------------------------


class Spectator:
    """A view of world.yaml's: a USD camera of its own and a render product with an rgb annotator on the GPU."""

    kind = "view"

    def __init__(self, name: str, spec: dict[str, Any], size: tuple[int, int], stage: Any) -> None:
        import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]
        from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

        self.name = name
        self.spec = spec
        self.w, self.h = size
        self.path = f"{VIEWS_PRIM}/{name}"
        self.cam = UsdGeom.Camera.Define(stage, self.path)
        self.cam.CreateHorizontalApertureAttr(APERTURE)
        self.cam.CreateVerticalApertureAttr(APERTURE * self.h / self.w)
        self.cam.CreateClippingRangeAttr(Gf.Vec2f(0.05, 1000.0))
        self.cam.CreateFocalLengthAttr(1.0)
        xf = UsdGeom.Xformable(self.cam.GetPrim())
        xf.ClearXformOpOrder()
        self.op = xf.AddTransformOp(UsdGeom.XformOp.PrecisionDouble)
        self.smoother = Smoother(spec["smooth"])
        self.respec(spec)
        self.rp = rep.create.render_product(self.path, (self.w, self.h))
        set_render_quality(stage, self.rp, VIEW_DLSS)
        self.rgb = rep.AnnotatorRegistry.get_annotator("rgb", device="cuda")
        self.rgb.attach([self.rp])
        self.dirty = True
        self.where: tuple[tuple[float, ...], tuple[float, ...], tuple[float, ...]] | None = None
        self.warned: str | None = None

    def respec(self, spec: dict[str, Any]) -> None:
        self.spec = spec
        self.cam.GetFocalLengthAttr().Set(APERTURE / 2.0 / math.tan(math.radians(spec["fov"]) / 2.0))
        self.smoother = Smoother(spec["smooth"])
        self.dirty = True

    def place(self, frame_of: Callable[[str, str | None], Any], t_ns: int) -> str | None:
        """Where the camera is for the coming render. frame_of(ns, link): the followed frame's (p, q), or a reason."""
        from pxr import Gf  # pyright: ignore[reportMissingImports]

        frame = None
        if self.spec.get("follow") is not None:
            frame = frame_of(self.spec["follow"], self.spec.get("link"))
            if isinstance(frame, str):
                if frame != self.warned:
                    self.warned = frame
                    return f"view {self.name}: {frame}: it stays where it is"
                return None
            self.warned = None
        eye, target, up, forward = view_pose(self.spec, frame)
        eye, target = self.smoother(t_ns / 1e9, eye, target)
        eye, target, up = safe_look(eye, target, up, forward)
        key = (tuple(np.round(eye, 6)), tuple(np.round(target, 6)), tuple(np.round(up, 6)))
        if key != self.where:
            self.where = key
            self.op.Set(Gf.Matrix4d().SetLookAt(Gf.Vec3d(*eye), Gf.Vec3d(*target), Gf.Vec3d(*up)).GetInverse())
        return None

    def frame(self, kernels: Any, stream: Stream) -> int | None:
        d = self.rgb.get_data()
        if d is None or not hasattr(d, "shape") or len(d.shape) != 3 or d.shape[0] != self.h or d.shape[1] != self.w:
            return None
        i = stream.target()
        if i is None:
            return None
        wp = stream.wp
        src = d if isinstance(d, wp.array) else wp.array(d, dtype=wp.uint8, device=stream.bufs[i].device)
        stream.hold[i] = src
        wp.launch(kernels.rgba, dim=(self.h, self.w), inputs=[src, stream.bufs[i], 1], device=stream.bufs[i].device)
        return i

    def gone(self, _world: Any) -> str | None:
        return None

    def destroy(self, stage: Any) -> None:
        try:
            self.rgb.detach([self.rp])
            self.rp.destroy()
        except Exception:
            pass
        stage.RemovePrim(self.path)


class CameraView:
    """A robot's camera or depth: the frame it last published (perception.Camera.last, .shot), enlarged by a whole
    factor; depth in false colour, from 0 to the far end of what it sees (smoothed: it does not flicker)."""

    def __init__(self, name: str, ns: str, sensor: str, cam: Any) -> None:
        self.name, self.ns, self.sensor, self.cam = name, ns, sensor, cam
        self.kind: str = cam.entry["kind"]
        self.s = stream_scale(cam.w, cam.h)
        self.w, self.h = cam.w * self.s, cam.h * self.s
        self.shot: int | None = None
        self.far: float | None = None
        # no frame of the camera's in the view yet (just opened, or a new epoch): while the world is idle, it renders
        # once for it (as MuJoCo's and Genesis's views do), else the next published frame comes
        self.dirty = True

    def gone(self, world: Any) -> str | None:
        s = world.sensors.get(self.ns)
        if s is None or s.cameras.get(self.sensor) is not self.cam:
            return f"{self.ns} has no {self.sensor} any more"
        return None

    def frame(self, kernels: Any, stream: Stream, lut: Any) -> int | None:
        c = self.cam
        gpu_src = getattr(c, "last_gpu", None)
        if c.shot is None or c.shot == self.shot or (c.last is None and gpu_src is None):
            return None
        i = stream.target()
        if i is None:
            return None
        self.shot, self.dirty = c.shot, False
        wp, dev = stream.wp, stream.bufs[i].device
        if self.kind == "depth":
            # gpu_src is there when c.last is not: a frame with neither returned above
            d = np.asarray(c.last, dtype=np.float32) if c.last is not None else cast(Any, gpu_src).numpy()
            seen = d[::4, ::4]
            seen = seen[np.isfinite(seen) & (seen > 0)]
            far = float(seen.max()) if seen.size else 10.0
            self.far = far if self.far is None else self.far + 0.2 * (far - self.far)
            src = gpu_src if gpu_src is not None else wp.array(d, dtype=wp.float32, device=dev)
            stream.hold[i] = src
            wp.launch(
                kernels.depth,
                dim=(self.h, self.w),
                device=dev,
                inputs=[src, lut, stream.bufs[i], self.s, max(0.5, self.far)],
            )
        else:
            if gpu_src is not None:
                src = gpu_src
            else:
                img = np.ascontiguousarray(c.last, dtype=np.uint8)
                if img.shape[2] == 3:
                    img = np.concatenate([img, np.full(img.shape[:2] + (1,), 255, np.uint8)], axis=2)
                src = wp.array(img, dtype=wp.uint8, device=dev)
            stream.hold[i] = src
            wp.launch(
                kernels.rgba,
                dim=(self.h, self.w),
                device=dev,
                inputs=[src, stream.bufs[i], self.s],
            )
        return i

    def destroy(self, _stage: Any) -> None:
        return


class Open:
    def __init__(self, name: str, source: Spectator | CameraView, stream: Stream, now: float) -> None:
        self.name, self.source, self.stream = name, source, stream
        self.opened = self.seen = now
        self.pushed = 0.0
        self.moved = 0.0
        self.frames = 0
        self.dropped0 = 0
        self.sim_rate = SimRate()  # its frames per simulated second, from their stamps


class Views:
    """The world's views (world.yaml's) and the open ones. The world calls: due() and before_render() / on_render()
    around its renders, after_publish() after its sensors', tick() every pass of its loop, pace() once a second."""

    def __init__(self, world: Any, base_port: int, specs: dict[str, Any]) -> None:
        self.world, self.base_port = world, base_port
        self.specs: dict[str, Any] = dict(specs)
        self.moves: dict[str, dict[str, Any]] = {}
        self.open: dict[str, Open] = {}
        self.pacer = Pacer()
        self.last_render = 0.0
        self.next_render = 0.0
        self.render_start = 0.0
        self.render_t0 = 0.0
        self.render_s = 0.0
        self.renders = 0
        self.next_idle = 0.0
        self.next_camera = 0.0
        self.next_check = 0.0
        self.wp: Any = None
        self.device: Any = None
        self.kernels: Any = None
        self.lut: Any = None

    # -- the control channel ---------------------------------------------------------------------------------------------
    def describe(self) -> dict[str, Any]:
        """What the extension shows: the views of world.yaml, and the open ones (any kind)."""
        open_views: dict[str, dict[str, Any]] = {}
        for n, v in sorted(self.open.items()):
            sent, dropped, _ = v.stream.stats()
            open_views[n] = {
                "url": v.stream.url,
                "kind": v.source.kind,
                "width": v.stream.w,
                "height": v.stream.h,
                "sent": sent,
                "dropped": dropped,
            }
        return {
            "views": self.specs,
            "open_views": open_views,
            "view_fps": round(self.pacer.fps, 1),
            "cameras": {n: self.pose_of(n) for n, s in sorted(self.specs.items()) if s.get("free")},
        }

    def spec(self, name: str) -> dict[str, Any]:
        """View `name` as it is now: world.yaml's, where the mouse moved it if it is free."""
        return {**self.specs[name], **self.moves.get(name, {})}

    def set_specs(self, specs: dict[str, Any]) -> None:
        """world.yaml's views changed: they are no simulation, so they change at once, running or not. A free view
        whose spec changed goes back to world.yaml's pose."""
        old, self.specs = self.specs, dict(specs)
        for name in list(self.moves):
            if old.get(name) != self.specs.get(name):
                del self.moves[name]
        for name in list(self.open):
            v = self.open[name]
            if not isinstance(v.source, Spectator):
                continue
            if name not in self.specs:
                self.shut(name, "it is no longer in world.yaml")
            elif self.spec(name) != v.source.spec:
                v.source.respec(self.spec(name))

    def move_view(self, name: str, req: dict[str, Any]) -> dict[str, Any]:
        """A free view moved by the viewer panel's mouse ({position, look_at}, or {reset: true}): kept until the world
        stops or world.yaml changes the view, never written back."""
        from . import protocol

        move = protocol.view_move(self.specs.get(name), name, req)
        if move is None:
            self.moves.pop(name, None)
        else:
            self.moves[name] = move
        v = self.open.get(name)
        if v is not None and isinstance(v.source, Spectator):
            v.source.spec = self.spec(name)
            v.source.dirty = True
            v.moved = time.monotonic()
        return {"name": name, **self.pose_of(name)}

    def pose_of(self, name: str) -> dict[str, Any]:
        s = self.spec(name)
        return {"free": bool(s.get("free")), "position": s.get("position"), "look_at": s["look_at"], "fov": s["fov"]}

    def open_view(self, name: str, width: int | None = None, height: int | None = None) -> dict[str, Any]:
        """Opens view `name` (world.yaml's, or "<instance>/<camera>") for a panel; a spectator at width x height (one
        of SIZES). Open already: the same one, or opened again at the new size."""
        size = (int(width or SIZES[0][0]), int(height or SIZES[0][1]))
        v = self.open.get(name)
        if v is not None:
            if v.source.kind != "view" or (v.stream.w, v.stream.h) == size:
                v.seen = time.monotonic()
                return self.reply(v)
            self.shut(name, f"opened again at {size[0]}x{size[1]}", quiet=True)
        if len(self.open) >= VIEW_PORTS:
            raise ValueError(f"{VIEW_PORTS} views are open already: close one first")
        self.ready()
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        stage = stage_utils.get_current_stage()
        source: Spectator | CameraView
        if "/" in name:
            ns, sensor = name.split("/", 1)
            s = self.world.sensors.get(ns)
            if s is None:
                raise ValueError(f"no robot {ns!r} in the world")
            if sensor not in s.cameras:
                have = sorted(s.cameras)
                raise ValueError(f"{ns} has no camera or depth {sensor!r} built (it has: {', '.join(have) or 'none'})")
            source = CameraView(name, ns, sensor, s.cameras[sensor])
        else:
            if name not in self.specs:
                raise ValueError(f"no view {name!r} in world.yaml (it has: {', '.join(sorted(self.specs)) or 'none'})")
            if size not in SIZES:
                raise ValueError(f"a view is {', '.join(f'{w}x{h}' for w, h in SIZES)}, not {size[0]}x{size[1]}")
            source = Spectator(name, self.spec(name), size, stage)
        port = next(
            (
                p
                for p in range(self.base_port, self.base_port + VIEW_PORTS)
                if p not in {ov.stream.port for ov in self.open.values()} and port_free(p)
            ),
            None,
        )
        if port is None:
            source.destroy(stage)
            raise ValueError(f"no free port for the view in {self.base_port}-{self.base_port + VIEW_PORTS - 1}")
        try:
            stream = Stream(self.wp, self.device, port, source.w, source.h)
        except Exception:
            source.destroy(stage)
            raise
        now = time.monotonic()
        v = self.open[name] = Open(name, source, stream, now)
        i = stream.target()
        if i is not None:
            self.wp.launch(
                self.kernels.fill,
                dim=(stream.h, stream.w),
                device=self.device,
                inputs=[stream.bufs[i], self.wp.uint8(40), self.wp.uint8(30), self.wp.uint8(30)],
            )
            self.wp.get_stream(self.device).record_event(stream.events[i])
            stream.push(i, now, sync_event=True)
        extra = f" ({source.cam.w}x{source.cam.h} x{source.s})" if isinstance(source, CameraView) else ""
        self.world.log(f"view {name} open: {stream.url}, {stream.w}x{stream.h}{extra}")
        return self.reply(v)

    def reply(self, v: Open) -> dict[str, Any]:
        r: dict[str, Any] = {
            "name": v.name,
            "url": v.stream.url,
            "port": v.stream.port,
            "mount": MOUNT,
            "kind": v.source.kind,
            "width": v.stream.w,
            "height": v.stream.h,
        }
        return {**r, "camera": self.pose_of(v.name)} if v.source.kind == "view" else r

    def close_view(self, name: str) -> None:
        if name in self.open:
            self.shut(name, "closed", quiet=True)

    def shut(self, name: str, why: str, quiet: bool = False) -> None:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        v = self.open.pop(name)
        try:
            v.stream.close()
            v.source.destroy(stage_utils.get_current_stage())
        except Exception as e:
            self.world.log(f"view {name}: closing it: {type(e).__name__}: {e}", "warn")
        self.world.log(f"view {name} {why}" if quiet else f"view {name} closed: {why}")
        self.world.control.broadcast({"event": "view", "name": name, "open": False, "why": why})

    def close_all(self) -> None:
        for name in list(self.open):
            self.shut(name, "the world stops", quiet=True)

    def ready(self) -> None:
        """warp, the kernels and the false-colour table, made at the first view."""
        if self.wp is not None:
            return
        import warp as wp  # pyright: ignore[reportMissingImports]
        from isaacsim.core.utils.extensions import enable_extension  # pyright: ignore[reportMissingImports]

        from . import viewkernels

        enable_extension("omni.kit.livestream.rtsp")
        wp.init()
        self.wp, self.device, self.kernels = wp, "cuda:0", viewkernels
        viewkernels.warm_up(self.device)
        self.lut = viewkernels.lut(self.device, turbo())

    # -- the world's loop ------------------------------------------------------------------------------------------------
    def spectators(self) -> list[Open]:
        return [v for v in self.open.values() if isinstance(v.source, Spectator)]

    def due(self, k: int, now: float) -> bool:
        """Whether the views want a render at step k (the world renders once for them and the cameras)."""
        if not self.spectators():
            return False
        w = self.world
        if w.mode == "lockstep":
            period = lockstep_period(w.dt, w.render_grid)
            return period is not None and k % period == 0
        if w.render_grid and w.args.rtf > 0:
            rate = realtime_grid_rate(w.render_grid, self.pacer.fps, w.args.rtf)
            return rate is not None and protocol.due(rate, k, w.dt)
        return now >= self.next_render

    def guarded(self, v: Open, what: str, f: Callable[..., Any], *args: Any) -> Any:
        """f(*args) for view v; a view that fails is closed with the reason, and never stops the world."""
        try:
            return f(*args)
        except Exception as e:
            logger.exception("view %s failed while %s", v.name, what)
            if v.name in self.open:
                self.shut(v.name, f"it failed ({what}: {type(e).__name__}: {e})")
            return None

    def before_render(self) -> None:
        """The following views where their frames are now (the coming render's scene)."""
        self.render_t0 = time.perf_counter()
        self.render_start = time.monotonic()
        for v in self.spectators():
            if not isinstance(v.source, Spectator):
                continue
            line = self.guarded(v, "placing it", v.source.place, self.frame_of, self.world.t_ns)
            if line:
                self.world.log(line, "warn")

    def frame_of(self, ns: str, link: str | None) -> Any:
        s = self.world.sensors.get(ns)
        if s is None:
            return f"{ns} is not in the world"
        try:
            pose = s.frame_pose(link)
        except ValueError as e:
            return str(e)
        except Exception as e:
            return f"{ns}'s pose is not readable now ({type(e).__name__})"
        return pose if pose is not None else f"{ns} is not in the physics yet"

    def on_render(self, now: float) -> None:
        """After any render: every open view of world.yaml's has a new frame (FPS_MAX at most)."""
        start = self.render_start or now
        self.last_render = start
        period = 1.0 / self.pacer.fps
        if self.next_render <= 0.0 or start - self.next_render > 2.0 * period:
            self.next_render = start + period
        else:
            self.next_render += period
        self.render_s += time.perf_counter() - self.render_t0
        self.renders += 1
        pushed: list[tuple[Open, int]] = []
        for v in self.spectators():
            if start - v.pushed < 0.75 / FPS_MAX:
                continue
            i = self.guarded(v, "its frame", v.source.frame, self.kernels, v.stream)
            if i is not None:
                pushed.append((v, i))
        self.send(pushed, start)

    def after_publish(self) -> None:
        """After the sensors published: a robot camera's new frame to its open view."""
        now = time.monotonic()
        pushed: list[tuple[Open, int]] = []
        for v in list(self.open.values()):
            if isinstance(v.source, CameraView):
                i = self.guarded(v, "its frame", v.source.frame, self.kernels, v.stream, self.lut)
                if i is not None:
                    pushed.append((v, i))
        self.send(pushed, now)

    def send(self, pushed: list[tuple[Open, int]], now: float) -> None:
        live = [(v, i) for v, i in pushed if v.name in self.open]
        if not live:
            return
        cu_stream = self.wp.get_stream(self.device)
        for v, i in live:
            cu_stream.record_event(v.stream.events[i])
            v.stream.push(i, now, sync_event=True)
            v.pushed = now
            v.frames += 1
            # the frame's simulated time: a camera's image is stamped with its shot, a spectator's is this render's
            v.sim_rate.note(v.source.shot if isinstance(v.source, CameraView) else self.world.t_ns)

    def idle(self) -> bool:
        """Not stepping, and nothing it waits for minds a render: paused, or lockstep with no fw launch."""
        w = self.world
        return not w.reset_wait.pending and (w.paused or (w.mode == "lockstep" and not w.participants.launches))

    def tick(self, now: float) -> None:
        if not self.open:
            return
        if now >= self.next_check:
            self.next_check = now + 0.5
            for name in list(self.open):
                v = self.open[name]
                why = v.source.gone(self.world)
                if why:
                    self.shut(name, why)
                elif self.guarded(v, "its clients", v.stream.clients):
                    v.seen = now
                elif name in self.open and now - v.seen > ORPHAN_S:
                    self.shut(name, f"nobody watched it for {ORPHAN_S:g} s")
        for v in self.open.values():
            _, _, pushed_at = v.stream.stats()
            if now - pushed_at > KEEPALIVE_S:
                v.stream.again(now)
        if self.idle():
            self.show_cameras(now)
        dirty = [v for v in self.spectators() if v.source.dirty]
        if not dirty or not self.idle():
            return
        if any(now - v.moved < DRAG_HOLD_S for v in dirty):
            if now >= self.next_idle:
                self.next_idle = now + DRAG_EVERY_S
                self.world.render()
            return
        if now >= self.next_idle:
            self.next_idle = now + IDLE_EVERY_S
            self.world.render()
            for v in self.spectators():
                v.pushed = 0.0
            self.world.render()
            for v in self.spectators():
                v.source.dirty = False

    def show_cameras(self, now: float) -> None:
        """While idle: a robot camera's view with no frame of it yet gets one rendered now (the world does not step,
        so nothing would publish one), stamped with the world's simulated time."""
        want = [v for v in self.open.values() if isinstance(v.source, CameraView) and v.source.dirty]
        if not want or now < self.next_camera:
            return
        self.next_camera = now + IDLE_EVERY_S
        # twice: the annotators hold the frame one render behind
        self.world.render()
        self.world.render()
        pushed: list[tuple[Open, int]] = []
        for v in want:
            src = v.source
            if not isinstance(src, CameraView):  # want holds only these: said again for the type checker
                continue
            c = src.cam
            if self.guarded(v, "reading its camera", c.read) is None:
                continue
            c.shot = self.world.t_ns
            if src.shot == c.shot:
                src.shot = None
            i = self.guarded(v, "its frame", src.frame, self.kernels, v.stream, self.lut)
            if i is not None:
                pushed.append((v, i))
        self.send(pushed, now)
        for v, _ in pushed:
            v.sim_rate = SimRate()  # off the camera's grid: its rate counts the samples it publishes, not this one

    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        """Where an open view's frames go in the world over the window (the world's tick)."""
        render_ms = round(1e3 * self.render_s / self.renders, 1) if self.renders else 0.0
        self.render_s, self.renders = 0.0, 0
        out: dict[str, dict[str, Any]] = {}
        for name, v in self.open.items():
            _, dropped, _ = v.stream.stats()
            out[name] = {
                "fps": round(v.frames / window_s, 1) if window_s > 0 else 0.0,
                "sim_hz": v.sim_rate.take(),
                "render_ms": render_ms,
                "render_scope": "cpu",  # the render call's time: RTX renders on the GPU behind it
                "encode_ms": None,
                "kib": None,
                "dropped": dropped - v.dropped0,
            }
            v.frames, v.dropped0 = 0, dropped
        return out

    def pace(self, rtf: float, target: float) -> None:
        if self.spectators() and self.world.mode == "realtime" and not self.world.paused:
            # on the cameras' render grid (due): the rate moves a whole step of it at a time (40 <-> 60, not 45, 50)
            grid = self.world.render_grid
            self.pacer.update(rtf, target, quantum=grid * target if grid and target > 0 else None)

    def reset(self) -> None:
        """A new epoch: the following views jump to where they are, not glide there."""
        for v in self.open.values():
            if isinstance(v.source, Spectator):
                v.source.smoother.reset()
            v.source.dirty = True
