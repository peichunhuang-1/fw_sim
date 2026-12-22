"""Pure-NumPy camera math, smoothing, pacing, and port helpers for spectator views (zero Isaac/Warp imports)."""

from __future__ import annotations

import math
import socket
from typing import Any

import numpy as np

from . import kinematics as km
from .core.sensor_math import turbo_lut
from .kinematics import yaw_of, yaw_quat

__all__ = [
    "APERTURE",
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
    "Pacer",
    "SimRate",
    "CAMERA_DLSS",
    "VIEW_DLSS",
    "set_render_quality",
    "SIZES",
    "Smoother",
    "VIEWS_PRIM",
    "VIEW_PORTS",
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

VIEW_PORTS = 8  # open views at once: one RTSP server (port) each
MOUNT = "/fw_sim"
MIN_SIDE = 256  # the RTSP server's smallest side
FPS_MIN, FPS_MAX, FPS_START, FPS_UNPACED = 5.0, 60.0, 30.0, 15.0  # realtime; FPS_UNPACED: rtf 0 (as fast as it can)
LOCKSTEP_FPS, LOCKSTEP_FPS_MIN = 15.0, 5.0  # Hz of simulated time
KEEPALIVE_S = 1.0  # the last frame again after this long without a new one
ORPHAN_S = 20.0  # a view nobody has watched for this long closes (a panel gone without a word: VS Code closed)
IDLE_EVERY_S = 0.2  # paused: renders for a changed view at most this often
DRAG_EVERY_S = 1.0 / 60.0  # paused: renders for a free view the mouse moves (move_view)
DRAG_HOLD_S = 0.25  # a free view moved this recently is still being moved
SIZES = ((640, 360), (960, 540), (1280, 720))  # a spectator's sizes; the extension picks one by its panel's size
APERTURE = 20.955  # mm, a USD camera's horizontal aperture (focal length from the fov)
VIEWS_PRIM = "/World/fw_sim_views"


def view_pose(
    spec: dict[str, Any],
    frame: tuple[Any, Any] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """(eye, target, up, forward) in the world for a view (protocol.view_spec). frame: (p, q) of the followed frame.
    A follow view rides on the frame (mode full), on its position and heading (yaw: level), or on its position only
    (world); offset and look_at are in that frame. forward is the up a view looking straight along its up uses."""
    if spec.get("follow") is None:
        return (
            np.asarray(spec["position"], float),
            np.asarray(spec["look_at"], float),
            np.array([0.0, 0.0, 1.0]),
            np.array([1.0, 0.0, 0.0]),
        )
    if frame is None:
        raise ValueError("follow view requires a frame pose (p, q)")
    p, q = np.asarray(frame[0], float), np.asarray(frame[1], float)
    mode = spec["mode"]
    r = q if mode == "full" else yaw_quat(yaw_of(q)) if mode == "yaw" else np.array([0.0, 0.0, 0.0, 1.0])
    up = km.rotate(r, [0.0, 0.0, 1.0]) if mode == "full" else np.array([0.0, 0.0, 1.0])
    return p + km.rotate(r, spec["offset"]), p + km.rotate(r, spec["look_at"]), up, km.rotate(r, [1.0, 0.0, 0.0])


def safe_look(eye: Any, target: Any, up: Any, forward: Any) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """eye, target, up a look-at can take: a target at the eye moves ahead of it (forward), and an up along the line
    of sight (looking straight down or up) becomes forward."""
    eye_a, target_a, up_a = np.asarray(eye, float), np.asarray(target, float), np.asarray(up, float)
    d = target_a - eye_a
    if np.linalg.norm(d) < 1e-6:
        target_a, d = eye_a + forward, np.asarray(forward, float)
    if np.linalg.norm(km.cross(d / np.linalg.norm(d), up_a / np.linalg.norm(up_a))) < 1e-3:
        up_a = np.asarray(forward, float)
        if np.linalg.norm(km.cross(d / np.linalg.norm(d), up_a)) < 1e-3:
            up_a = np.array([0.0, 1.0, 0.0]) if abs(d[1]) < 0.9 * np.linalg.norm(d) else np.array([1.0, 0.0, 0.0])
    return eye_a, target_a, up_a


class Smoother:
    """A view's eye and target smoothed in simulated time: each moves 1 - exp(-dt / tau) of the way to where it would
    be (tau: the view's smooth, s; 0: not smoothed). The first value, and the first after a reset, is taken as is."""

    def __init__(self, tau: float) -> None:
        self.tau = float(tau)
        self.t: float | None = None
        self.v: list[np.ndarray] | None = None

    def __call__(self, t_s: float, *values: Any) -> list[np.ndarray]:
        arrs = [np.asarray(v, float) for v in values]
        if self.tau <= 0 or self.v is None or self.t is None or t_s < self.t:
            self.v = arrs
        elif t_s > self.t:
            a = 1.0 - math.exp(-(t_s - self.t) / self.tau)
            self.v = [old + a * (new - old) for old, new in zip(self.v, arrs)]
        self.t = t_s
        return self.v

    def reset(self) -> None:
        self.t = None
        self.v = None


def stream_scale(w: int, h: int) -> int:
    """The whole factor a w x h image is shown enlarged by: both sides at least MIN_SIDE, and even (H.264)."""
    s = max(1, math.ceil(MIN_SIDE / min(w, h)))
    if (w * s) % 2 or (h * s) % 2:
        s += 1
    return s


def lockstep_period(dt: float, grid: float | None) -> int | None:
    """lockstep: the steps between a view's renders, or None when the cameras' renders (grid Hz) are often enough."""
    if grid and grid >= LOCKSTEP_FPS_MIN:
        return None
    return max(1, round(1.0 / (LOCKSTEP_FPS * dt)))


def realtime_grid_rate(grid: float | None, target_fps: float, rtf_target: float) -> float | None:
    """Realtime with sensor cameras on a shared `grid` Hz: returns `m * grid` (sim Hz, `m >= 2`) so spectator renders
    subdivide the camera grid evenly without beating against it or exceeding `target_fps`, or None when spectators
    should ride purely on the camera grid (`m == 1`, zero extra renders)."""
    if grid is None or grid <= 0 or rtf_target <= 0:
        return None
    wall_grid = grid * rtf_target
    m = max(1, int(min(target_fps, FPS_MAX) // wall_grid))
    return m * grid if m > 1 else None


class Pacer:
    """The rate the views render at in realtime: they give way to the simulation. Once a second (update):
    - the world runs slower than its rtf target: the rate drops by a third (on a camera grid, `quantum`: one step of
      it, 60 -> 40), down to FPS_MIN. If it had only just climbed to that rate (within PROBE_S), the rate was too
      much: it becomes a ceiling, tried again only after a hold (HOLD_START s, doubling at each failure up to HOLD_MAX),
      so the views do not climb into it every few seconds and stutter. A rate it had kept for longer fell behind for
      a moment (a view opened, a shader compiled): it climbs back at once;
    - it keeps up: the rate climbs 5 fps a second (on a grid: one step of it), up to FPS_MAX; below a ceiling while
      that is held. Kept up STABLE_S s at the ceiling: forgotten.
    rtf 0 (as fast as it can): FPS_UNPACED."""

    HOLD_START, HOLD_MAX, STABLE_S, PROBE_S = 10, 120, 30, 3

    def __init__(self) -> None:
        self.fps = FPS_START
        self.ceiling: float | None = None  # the rate it last failed to keep after climbing to it
        self.hold = 0  # updates left before it tries the ceiling again
        self.backoff = self.HOLD_START  # the next hold
        self.kept = 0  # updates in a row it kept up at the ceiling
        self.at_rate = 0  # updates since the rate last went up

    def update(self, rtf: float, target: float, quantum: float | None = None) -> float:
        if not target:
            self.fps = FPS_UNPACED
            return self.fps
        q = quantum if quantum and quantum > 0 else None
        if rtf < 0.95 * target:
            self.kept = 0
            if self.at_rate <= self.PROBE_S:  # it had just climbed here: this rate is too much for now
                self.ceiling = self.fps
                self.hold, self.backoff = self.backoff, min(self.HOLD_MAX, 2 * self.backoff)
            lower = (math.floor(self.fps / q + 1e-9) - 1) * q if q else self.fps * 0.7
            self.fps = max(FPS_MIN, lower)
            self.at_rate = self.PROBE_S + 1  # a drop is no climb: falling further is not a new failure
        elif rtf >= 0.97 * target:
            if self.ceiling is not None and self.fps >= self.ceiling:  # it holds the rate it once failed at
                self.kept += 1
                if self.kept >= self.STABLE_S:
                    self.ceiling, self.backoff, self.kept = None, self.HOLD_START, 0
            nxt = (math.floor(self.fps / q + 1e-9) + 1) * q if q else self.fps + 5.0
            if self.hold > 0:
                self.hold -= 1
                if self.ceiling is not None:
                    nxt = min(nxt, max(self.fps, self.ceiling - (q or 5.0)))
            nxt = min(FPS_MAX, nxt)
            self.at_rate = 0 if nxt > self.fps else self.at_rate + 1
            self.fps = nxt
        else:
            self.at_rate += 1
        return self.fps


# Isaac's DLSS mode, each render product its own (set_render_quality). Measured on room_world, RTX 5070 Ti, a 960x540
# view and two 752x480 cameras at 20 Hz:
#   cameras quality, views performance: views 60 fps, camera frames 30 ms late (max 46), 1 of 2323 skipped
#   cameras auto (native), views performance: views 40 fps, 46 ms (max 96), 5 of 2306 skipped (the GPU is full)
#   everything quality: views 56-60 fps, 30 ms
# Native cameras are sharper (ORB keypoints +7%), but a full GPU drops frames: worse for SLAM than a softer image.
# The views are for people: performance. Neither changes the other's images (cameras measured the same, views open
# or not).
CAMERA_DLSS = "quality"
VIEW_DLSS = "performance"


def set_render_quality(stage: Any, rp: Any, dlss: str) -> None:
    """RTX's settings for one render product, on its UsdRender.Product prim (OmniRtxSettingsRtAPI_1): `dlss` is its
    DLSS mode (performance, balanced, quality, auto). Each render product renders with its own, so a view can be
    cheaper than the robots' cameras without changing their images."""
    from pxr import Sdf, Usd  # pyright: ignore[reportMissingImports]

    prim = stage.GetPrimAtPath(rp.path)
    if not prim.IsValid():
        return
    with Usd.EditContext(stage, stage.GetSessionLayer()):
        prim.AddAppliedSchema("OmniRtxSettingsRtAPI_1")
        prim.CreateAttribute("omni:rtx:post:dlss:execMode", Sdf.ValueTypeNames.Token, custom=False).Set(dlss)


class SimRate:
    """The rate (Hz of simulated time) of the frames a view showed over a window, measured from their stamps:
    (frames - 1) / (last stamp - first stamp). A camera on a 20 Hz grid reads 20.0 whatever the wall clock does (its
    wall fps counts how many of them landed in a wall second, 19 to 21). None: fewer than two stamps apart."""

    def __init__(self) -> None:
        self.first: int | None = None
        self.last: int | None = None
        self.n = 0

    def note(self, t_ns: int | None) -> None:
        if t_ns is None or t_ns == self.last:
            return
        if self.first is None or self.last is None or t_ns < self.last:  # a reset: the clock went back
            self.first, self.n = t_ns, 0
        self.last = t_ns
        self.n += 1

    def take(self) -> float | None:
        """The window's rate, and a new window from the last stamp on."""
        rate = None
        if self.n >= 2 and self.first is not None and self.last is not None and self.last > self.first:
            rate = round((self.n - 1) * 1e9 / (self.last - self.first), 2)
        self.first, self.n = self.last, (1 if self.last is not None else 0)
        return rate


def turbo(n: int = 256) -> np.ndarray:
    """The turbo colour map (Google's polynomial fit): n RGB colours, uint8, near (dark blue) to far (dark red)."""
    return turbo_lut(n)


def port_free(port: int) -> bool:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(("0.0.0.0", port))
        return True
    except OSError:
        return False
    finally:
        s.close()
