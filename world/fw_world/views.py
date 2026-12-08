"""Spectator views (plan 2026-11-28-plan-viewer-and-world-folder.md, V-1): what a viewer panel of the extension shows,
H.264 over RTSP (omni.kit.livestream.rtsp, NVENC on the GPU), and only while a panel has it open.

Two kinds:
- a view of world.yaml's `views` (protocol.view_spec): a camera of its own, fixed (position, look_at) or following a
  frame of a robot (follow, link, mode, offset, look_at, smooth). Its render product is made when a panel opens it and
  destroyed when the panel closes: a render product makes every render dearer (V1), and turning its updates off and
  on again leaves every annotator still, the sensors' too (V3).
- a robot's camera or depth ("<instance>/<sensor>"): the frame it published, no render of its own (V9); depth in
  false colour.

Each open view is an RTSP server of its own, rtsp://127.0.0.1:<port>/fw_sim, on the first free one of VIEW_PORTS
ports from the world's --view-port. The server:
- is handed frames by a thread of the view's: a call takes ~1.2 ms and releases the GIL (ctypes);
- is given wall-clock timestamps: its pipeline is live and paces by them (simulated time stalled the stream when it
  ran ahead of the wall);
- raises a side under 256 px to 256 and drops frames of any other size, so a small sensor image is shown enlarged by
  a whole factor (stream_scale);
- answers a client's DESCRIBE only once a frame is in, so a view sends one as it opens (a dark one) and the last one
  again every KEEPALIVE_S while nothing new comes (paused, lockstep waiting, a camera at 1 Hz).

When a view renders (WorldServer):
- realtime: on wall time, at a rate that gives way to the simulation (Pacer: it falls while the world runs slower than
  its rtf target, FPS_MIN to FPS_MAX). A render renders every render product, so the cameras' renders count too.
- lockstep, while it steps: on the simulated-time grid only. With cameras of at least LOCKSTEP_FPS_MIN Hz, never
  between their renders: a render between two of a camera's changes what the camera reads next (V2), so the views
  see the cameras' renders and the images are what they are without a view.
- paused, or lockstep with no fw launch (it does not step): when a view opens or changes, twice (the second render's
  frame is the current scene, V6), at most every IDLE_EVERY_S; nothing at all while nothing changes. A free view the
  mouse is moving (move_view) renders once every DRAG_EVERY_S instead (a frame behind), and twice once it stops.
Nothing here is published on ROS or listed in /fw_sim/world (V5): the views are the extension's.
"""

import math
import socket
import threading
import time

import numpy as np

from . import kinematics as km
from .kinematics import yaw_of, yaw_quat

VIEW_PORTS = 8  # open views at once: one RTSP server (port) each
MOUNT = "/fw_sim"
MIN_SIDE = 256  # the RTSP server's smallest side
FPS_MIN, FPS_MAX, FPS_START, FPS_UNPACED = 5.0, 30.0, 15.0, 10.0  # realtime; FPS_UNPACED: rtf 0 (as fast as it can)
LOCKSTEP_FPS, LOCKSTEP_FPS_MIN = 15.0, 5.0  # Hz of simulated time
KEEPALIVE_S = 1.0  # the last frame again after this long without a new one
ORPHAN_S = 20.0  # a view nobody has watched for this long closes (a panel gone without a word: VS Code closed)
IDLE_EVERY_S = 0.2  # paused: renders for a changed view at most this often
DRAG_EVERY_S = 1.0 / 30.0  # paused: renders for a free view the mouse moves (move_view)
DRAG_HOLD_S = 0.25  # a free view moved this recently is still being moved
SIZES = ((640, 360), (960, 540), (1280, 720))  # a spectator's sizes; the extension picks one by its panel's size
APERTURE = 20.955  # mm, a USD camera's horizontal aperture (focal length from the fov)
VIEWS_PRIM = "/World/fw_sim_views"


# -- the math (numpy only: tests/test_views.py) -----------------------------------------------------------------------
# yaw_of and yaw_quat live in kinematics.py and are re-exported above for callers.


def view_pose(spec, frame=None):
    """(eye, target, up, forward) in the world for a view (protocol.view_spec). frame: (p, q) of the followed frame.
    A follow view rides on the frame (mode full), on its position and heading (yaw: level), or on its position only
    (world); offset and look_at are in that frame. forward is the up a view looking straight along its up uses."""
    if spec.get("follow") is None:
        return np.asarray(spec["position"], float), np.asarray(spec["look_at"], float), np.array([0.0, 0.0, 1.0]), np.array([1.0, 0.0, 0.0])
    p, q = np.asarray(frame[0], float), np.asarray(frame[1], float)
    mode = spec["mode"]
    r = q if mode == "full" else yaw_quat(yaw_of(q)) if mode == "yaw" else np.array([0.0, 0.0, 0.0, 1.0])
    up = km.rotate(r, [0.0, 0.0, 1.0]) if mode == "full" else np.array([0.0, 0.0, 1.0])
    return p + km.rotate(r, spec["offset"]), p + km.rotate(r, spec["look_at"]), up, km.rotate(r, [1.0, 0.0, 0.0])


def safe_look(eye, target, up, forward):
    """eye, target, up a look-at can take: a target at the eye moves ahead of it (forward), and an up along the line
    of sight (looking straight down or up) becomes forward."""
    eye, target, up = np.asarray(eye, float), np.asarray(target, float), np.asarray(up, float)
    d = target - eye
    if np.linalg.norm(d) < 1e-6:
        target, d = eye + forward, np.asarray(forward, float)
    if np.linalg.norm(km.cross(d / np.linalg.norm(d), up / np.linalg.norm(up))) < 1e-3:
        up = np.asarray(forward, float)
        if np.linalg.norm(km.cross(d / np.linalg.norm(d), up)) < 1e-3:
            up = np.array([0.0, 1.0, 0.0]) if abs(d[1]) < 0.9 * np.linalg.norm(d) else np.array([1.0, 0.0, 0.0])
    return eye, target, up


class Smoother:
    """A view's eye and target smoothed in simulated time: each moves 1 - exp(-dt / tau) of the way to where it would
    be (tau: the view's smooth, s; 0: not smoothed). The first value, and the first after a reset, is taken as is."""

    def __init__(self, tau):
        self.tau, self.t, self.v = float(tau), None, None

    def __call__(self, t_s, *values):
        values = [np.asarray(v, float) for v in values]
        if self.tau <= 0 or self.v is None or t_s < self.t:
            self.v = values
        elif t_s > self.t:
            a = 1.0 - math.exp(-(t_s - self.t) / self.tau)
            self.v = [old + a * (new - old) for old, new in zip(self.v, values)]
        self.t = t_s
        return self.v

    def reset(self):
        self.t = self.v = None


def stream_scale(w, h):
    """The whole factor a w x h image is shown enlarged by: both sides at least MIN_SIDE, and even (H.264)."""
    s = max(1, math.ceil(MIN_SIDE / min(w, h)))
    if (w * s) % 2 or (h * s) % 2:
        s += 1
    return s


def lockstep_period(dt, grid):
    """lockstep: the steps between a view's renders, or None when the cameras' renders (grid Hz) are often enough."""
    if grid and grid >= LOCKSTEP_FPS_MIN:
        return None
    return max(1, round(1.0 / (LOCKSTEP_FPS * dt)))


class Pacer:
    """The rate the views render at in realtime: they give way to the simulation. Once a second: while the world runs
    slower than its rtf target, the rate drops by a third (down to FPS_MIN); while it keeps up, it climbs 2 fps a
    second (up to FPS_MAX). rtf 0 (as fast as it can): FPS_UNPACED."""

    def __init__(self):
        self.fps = FPS_START

    def update(self, rtf, target):
        if not target:
            self.fps = FPS_UNPACED
        elif rtf < 0.95 * target:
            self.fps = max(FPS_MIN, self.fps * 0.7)
        elif rtf >= 0.98 * target:
            self.fps = min(FPS_MAX, self.fps + 2.0)
        return self.fps


def turbo(n=256):
    """The turbo colour map (Google's polynomial fit): n RGB colours, uint8, near (dark blue) to far (dark red)."""
    t = np.linspace(0.0, 1.0, n)
    r = 0.13572138 + t * (4.61539260 + t * (-42.66032258 + t * (132.13108234 + t * (-152.94239396 + t * 59.28637943))))
    g = 0.09140261 + t * (2.19418839 + t * (4.84296658 + t * (-14.18503333 + t * (4.27729857 + t * 2.82956604))))
    b = 0.10667330 + t * (12.64194608 + t * (-60.58204836 + t * (110.36276771 + t * (-89.90310912 + t * 27.34824973))))
    return (np.clip(np.stack([r, g, b], axis=1), 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def port_free(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


# -- streaming ---------------------------------------------------------------------------------------------------------

class Stream:
    """One RTSP server and the thread that hands it frames. Three BGRA buffers on the GPU: the last frame (kept for
    KEEPALIVE_S), one waiting for the thread or being sent, one to write the next into (target); a frame still waiting
    when a newer one comes is dropped for it."""

    def __init__(self, wp, device, port, w, h):
        from omni.kit.livestream.core import Server, ServerConfig

        self.wp, self.port, self.w, self.h = wp, port, w, h
        self.srv = Server("rtsp")
        if not self.srv.start(ServerConfig(width=w, height=h, target_fps=int(FPS_MAX), stream_port=port, rtsp_mount_point=MOUNT)):
            self.srv.close()
            raise ValueError(f"the view's RTSP server did not start on port {port}")
        self.bufs = [wp.zeros((h, w, 4), dtype=wp.uint8, device=device) for _ in range(3)]
        self.cv = threading.Condition()
        self.pending = None  # the buffer waiting for the thread
        self.busy = set()  # buffers waiting or being sent
        self.last = None  # the buffer last handed over
        self.pushed_at = 0.0  # monotonic
        self.sent = self.dropped = 0
        self.closed = False
        self.thread = threading.Thread(target=self.run, name=f"fw_sim view :{port}", daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"rtsp://127.0.0.1:{self.port}{MOUNT}"

    def target(self):
        """The buffer to write the next frame into, or None (then the frame is dropped)."""
        with self.cv:
            for i in range(len(self.bufs)):
                if i not in self.busy and i != self.last:
                    return i
        return None

    def push(self, i, now):
        """Buffer i (written, and its writes finished) to the clients."""
        with self.cv:
            if self.pending is not None:
                self.busy.discard(self.pending)
                self.dropped += 1
            self.pending, self.last, self.pushed_at = i, i, now
            self.busy.add(i)
            self.cv.notify()

    def again(self, now):
        """The last frame once more, unless one is on its way."""
        with self.cv:
            self.pushed_at = now
            if self.last is None or self.pending is not None or self.last in self.busy:
                return
            self.pending = self.last
            self.busy.add(self.last)
            self.cv.notify()

    def clients(self):
        return self.srv.is_client_connected()

    def run(self):
        while True:
            with self.cv:
                while self.pending is None and not self.closed:
                    self.cv.wait()
                if self.closed:
                    return
                i, self.pending = self.pending, None
            t = time.monotonic_ns()
            ok = self.srv.stream_video_cuda_buffer_timed(self.bufs[i].ptr, self.w * 4, self.w, self.h, t, t)
            with self.cv:
                self.busy.discard(i)
                self.sent += bool(ok)

    def close(self):
        with self.cv:
            self.closed = True
            self.cv.notify()
        self.thread.join(timeout=2.0)
        self.srv.stop()
        self.srv.close()


# -- what a view shows -------------------------------------------------------------------------------------------------

class Spectator:
    """A view of world.yaml's: a USD camera of its own and a render product with an rgb annotator on the GPU."""

    kind = "view"

    def __init__(self, name, spec, size, stage):
        import omni.replicator.core as rep
        from pxr import Gf, UsdGeom

        self.name, self.spec, (self.w, self.h) = name, spec, size
        self.path = f"{VIEWS_PRIM}/{name}"
        self.cam = UsdGeom.Camera.Define(stage, self.path)
        self.cam.CreateHorizontalApertureAttr(APERTURE)
        self.cam.CreateVerticalApertureAttr(APERTURE * self.h / self.w)
        self.cam.CreateClippingRangeAttr(Gf.Vec2f(0.05, 1000.0))
        self.cam.CreateFocalLengthAttr(1.0)
        xf = UsdGeom.Xformable(self.cam.GetPrim())
        xf.ClearXformOpOrder()
        self.op = xf.AddTransformOp(UsdGeom.XformOp.PrecisionDouble)
        self.respec(spec)
        self.rp = rep.create.render_product(self.path, (self.w, self.h))
        self.rgb = rep.AnnotatorRegistry.get_annotator("rgb", device="cuda")
        self.rgb.attach([self.rp])
        self.dirty = True  # paused: render it (the views' idle renders)
        self.where = None  # (eye, target, up) last set
        self.warned = None

    def respec(self, spec):
        self.spec = spec
        self.cam.GetFocalLengthAttr().Set(APERTURE / 2.0 / math.tan(math.radians(spec["fov"]) / 2.0))
        self.smoother = Smoother(spec["smooth"])
        self.dirty = True

    def place(self, frame_of, t_ns):
        """Where the camera is for the coming render. frame_of(ns, link): the followed frame's (p, q), or a reason."""
        from pxr import Gf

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
        if key != self.where:  # a USD write only when it moved (paused, a fixed view: never again)
            self.where = key
            self.op.Set(Gf.Matrix4d().SetLookAt(Gf.Vec3d(*eye), Gf.Vec3d(*target), Gf.Vec3d(*up)).GetInverse())
        return None

    def frame(self, kernels, stream):
        d = self.rgb.get_data()
        if d is None or not hasattr(d, "shape") or len(d.shape) != 3 or d.shape[0] != self.h or d.shape[1] != self.w:
            return None
        i = stream.target()
        if i is None:
            return None
        wp = stream.wp
        src = d if isinstance(d, wp.array) else wp.array(d, dtype=wp.uint8, device=stream.bufs[i].device)
        wp.launch(kernels.rgba, dim=(self.h, self.w), inputs=[src, stream.bufs[i], 1], device=stream.bufs[i].device)
        return i

    def gone(self, world):
        return None

    def destroy(self, stage):
        try:
            self.rgb.detach([self.rp])
            self.rp.destroy()
        except Exception:
            pass
        stage.RemovePrim(self.path)


class CameraView:
    """A robot's camera or depth: the frame it last published (perception.Camera.last, .shot), enlarged by a whole
    factor; depth in false colour, from 0 to the far end of what it sees (smoothed: it does not flicker)."""

    def __init__(self, name, ns, sensor, cam):
        self.name, self.ns, self.sensor, self.cam = name, ns, sensor, cam
        self.kind = cam.entry["kind"]
        self.s = stream_scale(cam.w, cam.h)
        self.w, self.h = cam.w * self.s, cam.h * self.s
        self.shot = None  # the t_ns of the frame last shown
        self.far = None
        self.dirty = False

    def gone(self, world):
        s = world.sensors.get(self.ns)
        if s is None or s.cameras.get(self.sensor) is not self.cam:
            return f"{self.ns} has no {self.sensor} any more"
        return None

    def frame(self, kernels, stream, lut):
        c = self.cam
        if c.shot is None or c.shot == self.shot or c.last is None:
            return None
        i = stream.target()
        if i is None:
            return None
        self.shot = c.shot
        wp, dev = stream.wp, stream.bufs[i].device
        if self.kind == "depth":
            d = np.asarray(c.last, dtype=np.float32)
            seen = d[::4, ::4]
            seen = seen[np.isfinite(seen) & (seen > 0)]
            far = float(seen.max()) if seen.size else 10.0
            self.far = far if self.far is None else self.far + 0.2 * (far - self.far)
            wp.launch(kernels.depth, dim=(self.h, self.w), device=dev,
                      inputs=[wp.array(d, dtype=wp.float32, device=dev), lut, stream.bufs[i], self.s, max(0.5, self.far)])
        else:
            img = np.ascontiguousarray(c.last, dtype=np.uint8)
            if img.shape[2] == 3:
                img = np.concatenate([img, np.full(img.shape[:2] + (1,), 255, np.uint8)], axis=2)
            wp.launch(kernels.rgba, dim=(self.h, self.w), device=dev, inputs=[wp.array(img, dtype=wp.uint8, device=dev), stream.bufs[i], self.s])
        return i

    def destroy(self, stage):
        pass


class Open:
    def __init__(self, name, source, stream, now):
        self.name, self.source, self.stream = name, source, stream
        self.opened = self.seen = now  # when it opened; when a client was last there
        self.pushed = 0.0  # when a frame of its own last went out (monotonic)
        self.moved = 0.0  # when move_view last moved it (monotonic)
        self.frames = 0  # new frames pushed in this measurement window (take_stats)
        self.dropped0 = 0  # the stream's dropped count at the window's start


class Views:
    """The world's views (world.yaml's) and the open ones. The world calls: due() and before_render() / on_render()
    around its renders, after_publish() after its sensors', tick() every pass of its loop, pace() once a second."""

    def __init__(self, world, base_port, specs):
        self.world, self.base_port = world, base_port
        self.specs = dict(specs)  # name -> protocol.view_spec
        self.moves = {}  # name -> {position, look_at}: a free view where the mouse put it (move_view), not world.yaml
        self.open = {}  # name -> Open
        self.pacer = Pacer()
        self.last_render = 0.0  # monotonic: the world's last render of any kind
        self.render_t0 = 0.0  # perf_counter at before_render
        self.render_s, self.renders = 0.0, 0  # this measurement window's renders with a view open (take_stats)
        self.next_idle = self.next_check = 0.0
        self.wp = self.device = self.kernels = self.lut = None

    # -- the control channel ---------------------------------------------------------------------------------------------
    def describe(self):
        """What the extension shows: the views of world.yaml, and the open ones (any kind)."""
        return {"views": self.specs,
                "open_views": {n: {"url": v.stream.url, "kind": v.source.kind, "width": v.stream.w, "height": v.stream.h,
                                   "sent": v.stream.sent, "dropped": v.stream.dropped} for n, v in sorted(self.open.items())},
                "view_fps": round(self.pacer.fps, 1),
                "cameras": {n: self.pose_of(n) for n, s in sorted(self.specs.items()) if s.get("free")}}

    def spec(self, name):
        """View `name` as it is now: world.yaml's, where the mouse moved it if it is free."""
        return {**self.specs[name], **self.moves.get(name, {})}

    def set_specs(self, specs):
        """world.yaml's views changed: they are no simulation, so they change at once, running or not. A free view
        whose spec changed goes back to world.yaml's pose."""
        old, self.specs = self.specs, dict(specs)
        for name in list(self.moves):
            if old.get(name) != self.specs.get(name):
                del self.moves[name]
        for name in list(self.open):
            v = self.open[name]
            if v.source.kind != "view":
                continue
            if name not in self.specs:
                self.shut(name, "it is no longer in world.yaml")
            elif self.spec(name) != v.source.spec:
                v.source.respec(self.spec(name))

    def move_view(self, name, req):
        """A free view moved by the viewer panel's mouse ({position, look_at}, or {reset: true}): kept until the world
        stops or world.yaml changes the view, never written back."""
        from . import protocol

        move = protocol.view_move(self.specs.get(name), name, req)
        if move is None:
            self.moves.pop(name, None)
        else:
            self.moves[name] = move
        v = self.open.get(name)
        if v is not None:
            v.source.spec = self.spec(name)  # the same fov: no respec (it resets the smoother, a focal length write)
            v.source.dirty = True
            v.moved = time.monotonic()
        return {"name": name, **self.pose_of(name)}

    def pose_of(self, name):
        s = self.spec(name)
        return {"free": bool(s.get("free")), "position": s.get("position"), "look_at": s["look_at"], "fov": s["fov"]}

    def open_view(self, name, width=None, height=None):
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
        import isaacsim.core.experimental.utils.stage as stage_utils

        stage = stage_utils.get_current_stage()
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
        port = next((p for p in range(self.base_port, self.base_port + VIEW_PORTS)
                     if p not in {v.stream.port for v in self.open.values()} and port_free(p)), None)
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
        i = stream.target()  # a frame at once: a client's DESCRIBE waits for one
        self.wp.launch(self.kernels.fill, dim=(stream.h, stream.w), device=self.device,
                       inputs=[stream.bufs[i], self.wp.uint8(40), self.wp.uint8(30), self.wp.uint8(30)])
        self.wp.synchronize_stream(self.wp.get_stream(self.device))
        stream.push(i, now)
        self.world.log(f"view {name} open: {stream.url}, {stream.w}x{stream.h}"
                       + (f" ({source.cam.w}x{source.cam.h} x{source.s})" if source.kind != "view" else ""))
        return self.reply(v)

    def reply(self, v):
        r = {"name": v.name, "url": v.stream.url, "port": v.stream.port, "mount": MOUNT, "kind": v.source.kind,
             "width": v.stream.w, "height": v.stream.h}
        return {**r, "camera": self.pose_of(v.name)} if v.source.kind == "view" else r

    def close_view(self, name):
        if name in self.open:
            self.shut(name, "closed", quiet=True)

    def shut(self, name, why, quiet=False):
        import isaacsim.core.experimental.utils.stage as stage_utils

        v = self.open.pop(name)
        try:
            v.stream.close()
            v.source.destroy(stage_utils.get_current_stage())
        except Exception as e:  # closed as far as it goes
            self.world.log(f"view {name}: closing it: {type(e).__name__}: {e}", "warn")
        self.world.log(f"view {name} {why}" if quiet else f"view {name} closed: {why}")
        self.world.control.broadcast({"event": "view", "name": name, "open": False, "why": why})

    def close_all(self):
        for name in list(self.open):
            self.shut(name, "the world stops", quiet=True)

    def ready(self):
        """warp, the kernels and the false-colour table, made at the first view."""
        if self.wp is not None:
            return
        import warp as wp
        from isaacsim.core.utils.extensions import enable_extension

        from . import viewkernels

        enable_extension("omni.kit.livestream.rtsp")
        wp.init()
        self.wp, self.device, self.kernels = wp, "cuda:0", viewkernels
        viewkernels.warm_up(self.device)
        self.lut = viewkernels.lut(self.device, turbo())

    # -- the world's loop ------------------------------------------------------------------------------------------------
    def spectators(self):
        return [v for v in self.open.values() if v.source.kind == "view"]

    def due(self, k, now):
        """Whether the views want a render at step k (the world renders once for them and the cameras)."""
        if not self.spectators():
            return False
        w = self.world
        if w.mode == "lockstep":
            period = lockstep_period(w.dt, w.render_grid)
            return period is not None and k % period == 0
        return now - self.last_render >= 1.0 / self.pacer.fps

    def guarded(self, v, what, f, *args):
        """f(*args) for view v; a view that fails is closed with the reason, and never stops the world."""
        try:
            return f(*args)
        except Exception as e:  # a view's trouble is the view's
            import traceback

            traceback.print_exc()
            if v.name in self.open:
                self.shut(v.name, f"it failed ({what}: {type(e).__name__}: {e})")
            return None

    def before_render(self):
        """The following views where their frames are now (the coming render's scene)."""
        self.render_t0 = time.perf_counter()
        for v in self.spectators():
            line = self.guarded(v, "placing it", v.source.place, self.frame_of, self.world.t_ns)
            if line:
                self.world.log(line, "warn")

    def frame_of(self, ns, link):
        s = self.world.sensors.get(ns)
        if s is None:
            return f"{ns} is not in the world"
        try:
            pose = s.frame_pose(link)
        except ValueError as e:
            return str(e)
        except Exception as e:  # the physics view while it is loaded again (a reset): no pose now
            return f"{ns}'s pose is not readable now ({type(e).__name__})"
        return pose if pose is not None else f"{ns} is not in the physics yet"

    def on_render(self, now):
        """After any render: every open view of world.yaml's has a new frame (FPS_MAX at most)."""
        self.last_render = now
        self.render_s += time.perf_counter() - self.render_t0
        self.renders += 1
        pushed = []
        for v in self.spectators():
            if now - v.pushed < 0.9 / FPS_MAX:
                continue
            i = self.guarded(v, "its frame", v.source.frame, self.kernels, v.stream)
            if i is not None:
                pushed.append((v, i))
        self.send(pushed, now)

    def after_publish(self):
        """After the sensors published: a robot camera's new frame to its open view."""
        now, pushed = time.monotonic(), []
        for v in list(self.open.values()):
            if v.source.kind != "view":
                i = self.guarded(v, "its frame", v.source.frame, self.kernels, v.stream, self.lut)
                if i is not None:
                    pushed.append((v, i))
        self.send(pushed, now)

    def send(self, pushed, now):
        pushed = [(v, i) for v, i in pushed if v.name in self.open]
        if not pushed:
            return
        self.wp.synchronize_stream(self.wp.get_stream(self.device))  # the kernels' writes are done
        for v, i in pushed:
            v.stream.push(i, now)
            v.pushed = now
            v.frames += 1

    def idle(self):
        """Not stepping, and nothing it waits for minds a render: paused, or lockstep with no fw launch."""
        w = self.world
        return not w.reset_wait.pending and (w.paused or (w.mode == "lockstep" and not w.participants.launches))

    def tick(self, now):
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
            if now - v.stream.pushed_at > KEEPALIVE_S:
                v.stream.again(now)
        dirty = [v for v in self.spectators() if v.source.dirty]
        if not dirty or not self.idle():
            return
        if any(now - v.moved < DRAG_HOLD_S for v in dirty):
            # the mouse is moving a free view: one render (its frame is a step behind, V6), and the view stays dirty
            # for the two renders that show where it stopped
            if now >= self.next_idle:
                self.next_idle = now + DRAG_EVERY_S
                self.world.render()
            return
        if now >= self.next_idle:
            self.next_idle = now + IDLE_EVERY_S
            self.world.render()
            for v in self.spectators():
                v.pushed = 0.0  # the second render's frame is the one to show: not held back by FPS_MAX
            self.world.render()
            for v in self.spectators():
                v.source.dirty = False

    def take_stats(self, window_s):
        """Where an open view's frames go in the world over the window (the world's tick): new frames per second, the
        ms of a render (every render product: the views' and the cameras'), and the frames the encoder dropped. The
        encoding is NVENC's, off this thread: encode_ms None. The viewer panel sets these beside its own fps."""
        render_ms = round(1e3 * self.render_s / self.renders, 1) if self.renders else 0.0
        self.render_s, self.renders = 0.0, 0
        out = {}
        for name, v in self.open.items():
            out[name] = {"fps": round(v.frames / window_s, 1) if window_s > 0 else 0.0, "render_ms": render_ms,
                         "encode_ms": None, "kib": None, "dropped": v.stream.dropped - v.dropped0}
            v.frames, v.dropped0 = 0, v.stream.dropped
        return out

    def pace(self, rtf, target):
        if self.spectators() and self.world.mode == "realtime" and not self.world.paused:
            self.pacer.update(rtf, target)

    def reset(self):
        """A new epoch: the following views jump to where they are, not glide there."""
        for v in self.spectators():
            v.source.smoother.reset()
            v.source.dirty = True
