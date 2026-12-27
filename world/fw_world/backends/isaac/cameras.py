"""The robots' cameras and depths: a USD camera on each one's frame, rendered by RTX, its picture made and fetched on
the GPU.

RTX works one render behind: what is there after a render shows the scene of the render before it. So a picture is
published when it is there, stamped with the time it shows.
"""

from __future__ import annotations

import array
import contextlib
import math
import os
from collections.abc import Callable
from typing import Any

import numpy as np
import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]
import warp as wp  # pyright: ignore[reportMissingImports]
from pxr import Gf, Sdf, Usd, UsdGeom

from ... import robot_schema
from ...core import ros_msgs
from ...core.sensor_math import camera_k, camera_optics
from ...core.sensor_sampler import PerceptionSensor, SensorSampler
from . import camkernels
from .physics import IsaacPhysics

DEVICE = os.environ.get("FW_SIM_CUDA_DEVICE", "cuda:0")
APERTURE = 20.955  # mm: the width of a USD camera's film

# DLSS mode of the robots' cameras and of the views, each render product its own. Measured on room_world, RTX 5070 Ti,
# a 960x540 view and two 752x480 cameras at 20 Hz:
#   cameras quality, views performance: views 60 fps, camera frames 30 ms late (max 46), 1 of 2323 skipped
#   cameras auto (native), views performance: views 40 fps, 46 ms (max 96), 5 of 2306 skipped (the GPU is full)
#   everything quality: views 56-60 fps, 30 ms
# Native cameras are sharper (ORB keypoints +7%), but a full GPU drops frames: worse for SLAM than a softer image.
# The views are for people: performance. Neither changes the other's images.
CAMERA_DLSS = "quality"
VIEW_DLSS = "performance"

# CameraInfo.d, in its order (plumb_bob is the first five of rational_polynomial)
FISHEYE_COEFFICIENTS = ("k1", "k2", "k3", "k4")
PINHOLE_COEFFICIENTS = ("k1", "k2", "p1", "p2", "k3", "k4", "k5", "k6", "s1", "s2", "s3", "s4")


def set_render_quality(stage: Usd.Stage, render_product: Any, dlss: str) -> None:
    """The DLSS mode (performance, balanced, quality, auto) of one render product."""
    prim = stage.GetPrimAtPath(render_product.path)
    if not prim.IsValid():
        return
    with Usd.EditContext(stage, stage.GetSessionLayer()):
        prim.AddAppliedSchema("OmniRtxSettingsRtAPI_1")
        prim.CreateAttribute("omni:rtx:post:dlss:execMode", Sdf.ValueTypeNames.Token, custom=False).Set(dlss)


def _set_lens(prim: Usd.Prim, m: dict[str, float], w: int, h: int, model: str, d: list[float]) -> None:
    """RTX's own OpenCV lens, for what USD's film camera cannot do: distortion, and pixels that are not square."""
    if model == "equidistant":
        lens, names = "Fisheye", FISHEYE_COEFFICIENTS
    elif any(d) or abs(m["fx"] - m["fy"]) > 1e-6 * m["fx"]:
        lens, names = "Pinhole", PINHOLE_COEFFICIENTS
    else:
        return
    prim.AddAppliedSchema(f"OmniLensDistortionOpenCv{lens}API")
    prim.CreateAttribute("omni:lensdistortion:model", Sdf.ValueTypeNames.Token, custom=False).Set(f"opencv{lens}")
    prefix = f"omni:lensdistortion:opencv{lens}"
    for name, value in (
        *((name, m[name]) for name in ("fx", "fy", "cx", "cy")),
        *((name, d[i] if i < len(d) else 0.0) for i, name in enumerate(names)),
    ):
        prim.CreateAttribute(f"{prefix}:{name}", Sdf.ValueTypeNames.Float, custom=False).Set(float(value))
    prim.CreateAttribute(f"{prefix}:imageSize", Sdf.ValueTypeNames.Int2, custom=False).Set(Gf.Vec2i(w, h))


class Eye:
    """A USD camera and its render product, shared by the sensors that see the same: an RGB-D camera, a camera and a
    depth on one frame with one lens, costs one render."""

    def __init__(self, stage: Usd.Stage, path: str, entry: dict[str, Any]) -> None:
        self._stage = stage
        self._path = path
        self.users = 0
        self._annotators: dict[str, tuple[Any, int]] = {}  # name -> (it, its users)
        m = robot_schema.camera_model(entry)
        w, h = int(m["width"]), int(m["height"])
        camera = UsdGeom.Camera.Define(stage, path)
        mm = APERTURE / w  # of the film, per pixel
        camera.CreateHorizontalApertureAttr(APERTURE)
        camera.CreateVerticalApertureAttr(h * mm)
        camera.CreateFocalLengthAttr(m["fx"] * mm)
        camera.CreateHorizontalApertureOffsetAttr((w / 2 - m["cx"]) * mm)
        camera.CreateVerticalApertureOffsetAttr((m["cy"] - h / 2) * mm)
        camera.CreateClippingRangeAttr(Gf.Vec2f(0.01, 1000.0))
        _set_lens(camera.GetPrim(), m, w, h, *robot_schema.camera_distortion(entry))
        # USD's camera looks along -z with y up; the frame's x is forward and its z up (REP-103)
        turn = Gf.Matrix3d(0, -1, 0, 0, 0, 1, -1, 0, 0).ExtractRotation().GetQuat()
        xf = UsdGeom.Xformable(camera.GetPrim())
        xf.ClearXformOpOrder()
        xf.AddOrientOp(UsdGeom.XformOp.PrecisionDouble).Set(Gf.Quatd(turn))
        self.render_product = rep.create.render_product(path, (w, h))
        set_render_quality(stage, self.render_product, robot_schema.camera_dlss(entry) or CAMERA_DLSS)
        self._time = rep.AnnotatorRegistry.get_annotator("ReferenceTime")
        self._time.attach([self.render_product])

    def attach(self, name: str) -> Any:
        """The annotator that gives picture `name` of what it sees."""
        self.users += 1
        annotator, users = self._annotators.get(name, (None, 0))
        if annotator is None:
            annotator = rep.AnnotatorRegistry.get_annotator(name, device="cuda")
            annotator.attach([self.render_product])
        self._annotators[name] = annotator, users + 1
        return annotator

    def detach(self, name: str) -> None:
        self.users -= 1
        annotator, users = self._annotators.pop(name)
        if users > 1:
            self._annotators[name] = annotator, users - 1
        else:
            with contextlib.suppress(Exception):  # its robot, and it with it, may be gone from the stage
                annotator.detach([self.render_product])
        if self.users == 0:
            with contextlib.suppress(Exception):
                self._time.detach([self.render_product])
            with contextlib.suppress(Exception):
                self.render_product.destroy()
            with contextlib.suppress(Exception):
                self._stage.RemovePrim(self._path)

    def sees(self) -> float | None:
        """The simulated time (s) of the scene its pictures show; None: there is none yet."""
        t = self._time.get_data()
        if isinstance(t, dict) and t.get("referenceTimeDenominator"):
            return float(t["referenceTimeNumerator"]) / float(t["referenceTimeDenominator"])
        return None


class Camera:
    """One camera or depth sensor's pictures: on the GPU (`picture`), and fetched from it (`pixels`)."""

    def __init__(self, sensor: PerceptionSensor, eye: Eye, stream: Any) -> None:
        self.sensor, self.eye, self.kind = sensor, eye, sensor.kind
        m = robot_schema.camera_model(sensor.entry)
        self.w, self.h = int(m["width"]), int(m["height"])
        self._stream = stream
        self._annotator_name = "rgb" if self.kind == "camera" else "distance_to_image_plane"
        self._annotator = eye.attach(self._annotator_name)
        shape, dtype = ((self.h, self.w, 3), wp.uint8) if self.kind == "camera" else ((self.h, self.w), wp.float32)
        self._pictures = [wp.empty(shape, dtype=dtype, device=DEVICE) for _ in range(2)]  # a view may still read one
        self.picture: Any = None  # the last one
        self.shot: int | None = None  # the simulated time (ns) it shows
        self.published = -1  # and of the last one that was published
        self._pinned = wp.empty(shape, dtype=dtype, device="cpu", pinned=True)
        self.pixels: np.ndarray = self._pinned.numpy()
        self._data = array.array("B", bytes(self.pixels.nbytes))  # the Image's: rclpy takes an array.array as it is
        self._into = np.frombuffer(self._data, dtype=self.pixels.dtype).reshape(shape)
        self._image: Any = None
        self._info: Any = None
        self._limits = robot_schema.depth_range_bounds(sensor.entry)
        self._noise = robot_schema.depth_noise(sensor.entry)

    def make(self, noise: bool = True) -> bool:
        """Start making the picture of what was rendered last; False: there is nothing yet."""
        data = self._annotator.get_data()
        if tuple(getattr(data, "shape", ()))[:2] != (self.h, self.w):
            return False
        self._pictures.reverse()
        self.picture = out = self._pictures[0]
        if self.kind == "camera":
            kernel, inputs = camkernels.rgba_to_rgb, [data, out]
        else:
            seed = int(self.sensor.rng.integers(1, 2**31 - 1)) if noise and any(self._noise) else 0
            rmin, rmax = self._limits
            limits = float(rmin), -1.0 if rmax is None else float(rmax)
            kernel, inputs = camkernels.depth_process, [data, out, self.w, *limits, *self._noise, seed, math.inf]
        wp.launch(kernel, dim=(self.h, self.w), inputs=inputs, device=DEVICE, stream=self._stream)
        return True

    def fetch(self) -> None:
        """Start fetching it from the GPU."""
        wp.copy(self._pinned, self.picture, stream=self._stream)

    def look(self, t_ns: int) -> bool:
        """The picture there is now, of time t_ns, for a view of it while the world stands still: it is not published,
        and takes none of the published ones' noise."""
        if not self.make(noise=False):
            return False
        self.fetch()
        wp.synchronize_stream(self._stream)
        self.shot = t_ns
        return True

    def messages(self, stamp: Any) -> tuple[Any, Any]:
        """The fetched picture as (CameraInfo, Image)."""
        np.copyto(self._into, self.pixels)
        frame, encoding = self.sensor.frame_id, "rgb8" if self.kind == "camera" else "32FC1"
        if self._info is None:
            model, d = robot_schema.camera_distortion(self.sensor.entry)
            k = camera_k(self.sensor.entry)
            self._info = ros_msgs.camera_info_msg(stamp, frame, self.w, self.h, k, distortion_model=model, d=d)
        self._info.header.stamp = stamp
        self._image = ros_msgs.image_msg(
            stamp, frame, self.w, self.h, encoding, self.pixels.strides[0], self._data, m=self._image
        )
        return self._info, self._image

    def close(self) -> None:
        self.eye.detach(self._annotator_name)


class Cameras:
    """The cameras of all the robots."""

    def __init__(self, physics: IsaacPhysics, sampler: SensorSampler) -> None:
        self.physics, self.sampler = physics, sampler
        self.by_sensor: dict[tuple[str, str], Camera] = {}  # (ns, sensor)
        self._eyes: dict[tuple[Any, ...], Eye] = {}
        self._stream: Any = None

    def rebuild(self) -> None:
        """A camera for each of the sampler's sensors that is one. One that is still there goes on as it was."""
        wanted = {key: s for key, s in self.sampler.sensors.items() if s.kind != "lidar"}
        for key, camera in list(self.by_sensor.items()):
            if wanted.get(key) is not camera.sensor:
                self._close(key)
        for key, sensor in wanted.items():
            if key not in self.by_sensor:
                self.by_sensor[key] = self._open(sensor)

    def _open(self, s: PerceptionSensor) -> Camera:
        if self._stream is None:
            wp.init()
            camkernels.warm_up(DEVICE)
            # Replicator's annotators write on the device's default stream: work put on it comes after them
            self._stream = wp.get_stream(DEVICE)
        robot = self.physics.robots[s.ns]
        frame = s.entry.get("frame")
        on = robot.find(frame) if frame else None
        path = str(on.GetPath()) if on is not None else robot.links[0]
        optics = (path, *camera_optics(s.entry))
        eye = self._eyes.get(optics)
        if eye is None:
            eye = self._eyes[optics] = Eye(self.physics.stage, f"{path}/fw_sim_{s.name}", s.entry)
        return Camera(s, eye, self._stream)

    def _close(self, key: tuple[str, str]) -> None:
        self.by_sensor.pop(key).close()
        self._eyes = {optics: eye for optics, eye in self._eyes.items() if eye.users}

    def close(self, ns: str | None = None) -> None:
        """Close those of robot `ns`, or all."""
        for key in list(self.by_sensor):
            if ns is None or key[0] == ns:
                self._close(key)

    def reset(self) -> None:
        """A new epoch: the clock starts over."""
        for camera in self.by_sensor.values():
            camera.published = -1

    def due(self, k: int, dt: float) -> bool:
        """Whether one of them is due a render at step k."""
        return any(self.sampler.is_due(c.sensor, k, dt) for c in self.by_sensor.values())

    def take(self, time_of: Callable[[float | None], int | None], dt: float) -> list[Camera]:
        """After a render: those with a picture to publish, on its way from the GPU (`wait`). It is one when the scene it
        shows is of a step the sensor is due at: a view may have had the world render in between. `time_of`: the
        simulated time (ns) the world gave a render, from what the render itself says it shows (s)."""
        taken: list[Camera] = []
        for camera in self.by_sensor.values():
            shot = time_of(camera.eye.sees())
            if shot is None or shot <= camera.published:
                continue
            if self.sampler.is_due(camera.sensor, round(shot / (dt * 1e9)), dt) and camera.make():
                camera.shot = camera.published = shot
                taken.append(camera)
        # All kernels, then all copies, then one wait: taking turns, each copy waited for a render on the GPU
        for camera in taken:
            camera.fetch()
        return taken

    def wait(self) -> None:
        """Until what was taken is here."""
        wp.synchronize_stream(self._stream)  # not the device: that would wait for the render that goes on
