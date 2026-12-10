"""S4: camera, depth and lidar.

camera / depth: a USD camera under the entry's frame, looking along the frame's +x (REP-103: x
forward, z up), with a replicator render product of the entry's width x height and the annotator
"rgb" or "distance_to_image_plane".

lidar: rays cast on the GPU (warp) against the collision shapes, at the step it is due (rayscene.py).
"""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any

import numpy as np

from .views_math import CAMERA_DLSS, set_render_quality


class Camera:
    def __init__(self, name: str, entry: dict[str, Any], frame_path: str, stage: Any) -> None:
        import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]
        from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

        from . import protocol

        self.name, self.entry = name, entry
        pin = protocol.camera_model(entry)
        self.w, self.h = int(pin["width"]), int(pin["height"])
        path = f"{frame_path}/fw_sim_{name}"
        cam = UsdGeom.Camera.Define(stage, path)
        # The entry's pinhole (fx, fy, cx, cy in pixels) as USD's film: focal length and horizontal aperture in mm,
        # the principal point off the image's centre as aperture offsets (the film window moves; x right, y up). RTX
        # takes the vertical aperture from the horizontal one and the image's aspect (square pixels; measured): with
        # fx != fy it projects through the OpenCV pinhole lens schema instead (no distortion).
        aperture = 20.955
        focal = pin["fx"] * aperture / self.w
        cam.CreateHorizontalApertureAttr(aperture)
        cam.CreateVerticalApertureAttr(aperture * self.h / self.w)
        cam.CreateFocalLengthAttr(focal)
        cam.CreateHorizontalApertureOffsetAttr((self.w / 2 - pin["cx"]) * aperture / self.w)
        cam.CreateVerticalApertureOffsetAttr((pin["cy"] - self.h / 2) * aperture / self.w)
        if abs(pin["fx"] - pin["fy"]) > 1e-6 * pin["fx"]:
            from pxr import Sdf  # pyright: ignore[reportMissingImports]

            prim = cam.GetPrim()
            prim.AddAppliedSchema("OmniLensDistortionOpenCvPinholeAPI")
            ns = "omni:lensdistortion:opencvPinhole"
            lens = {"fx": pin["fx"], "fy": pin["fy"], "cx": pin["cx"], "cy": pin["cy"]}
            lens.update({k: 0.0 for k in ("k1", "k2", "k3", "k4", "k5", "k6", "p1", "p2", "s1", "s2", "s3", "s4")})
            for k, v in lens.items():
                prim.CreateAttribute(f"{ns}:{k}", Sdf.ValueTypeNames.Float, custom=False).Set(float(v))
            prim.CreateAttribute(f"{ns}:imageSize", Sdf.ValueTypeNames.Int2, custom=False).Set(Gf.Vec2i(self.w, self.h))
        cam.CreateClippingRangeAttr(Gf.Vec2f(0.01, 1000.0))
        m = Gf.Matrix3d(0, -1, 0, 0, 0, 1, -1, 0, 0)
        xf = UsdGeom.Xformable(cam.GetPrim())
        xf.ClearXformOpOrder()
        xf.AddOrientOp(UsdGeom.XformOp.PrecisionDouble).Set(Gf.Quatd(m.ExtractRotation().GetQuat()))
        self.prim_path = path
        self.rp = rep.create.render_product(path, (self.w, self.h))
        set_render_quality(stage, self.rp, CAMERA_DLSS)
        kind = entry["kind"]
        self.annotator = rep.AnnotatorRegistry.get_annotator("rgb" if kind == "camera" else "distance_to_image_plane")
        self.annotator.attach([self.rp])
        self.ref = rep.AnnotatorRegistry.get_annotator("ReferenceTime")
        self.ref.attach([self.rp])
        self.k = [pin["fx"], 0.0, pin["cx"], 0.0, pin["fy"], pin["cy"], 0.0, 0.0, 1.0]
        self.last: Any = None
        self.shot: int | None = None

    def read(self) -> tuple[str, int, bytes] | None:
        """The last rendered frame: (encoding, row step, bytes), or None while nothing is rendered yet."""
        data = self.annotator.get_data()
        if data is None or not hasattr(data, "shape") or data.size == 0:
            return None
        self.last = data
        if self.entry["kind"] == "camera":
            img = np.ascontiguousarray(data[:, :, :3], dtype=np.uint8)
            return "rgb8", self.w * 3, img.tobytes()
        img = np.ascontiguousarray(data, dtype=np.float32)
        return "32FC1", self.w * 4, img.tobytes()

    def frame_time(self) -> float | None:
        """The simulated time (s) of the frame the annotators hold, or None."""
        r = self.ref.get_data()
        if isinstance(r, dict) and r.get("referenceTimeDenominator"):
            return float(r["referenceTimeNumerator"]) / float(r["referenceTimeDenominator"])
        return None

    def destroy(self) -> None:
        try:
            self.annotator.detach([self.rp])
            self.ref.detach([self.rp])
            self.rp.destroy()
        except Exception:
            pass


class Lidar:
    def __init__(self, name: str, entry: dict[str, Any], ns: str, scene: Callable[[], Any] | None) -> None:
        self.name, self.entry, self.ns, self.scene = name, entry, ns, scene
        self.n_ring = int(entry.get("samples", 360))
        self.channels = int(entry.get("channels", 1))
        if self.n_ring < 1 or self.channels < 1:
            raise ValueError(f"samples {self.n_ring} and channels {self.channels} must be at least 1")
        if entry.get("scan") and self.channels != 1:
            raise ValueError(f"scan: true is a LaserScan, one ring: channels must be 1, not {self.channels}")
        fov = math.radians(float(entry.get("fov", 360)))
        vfov = math.radians(float(entry.get("vertical_fov", 30 if self.channels > 1 else 0)))
        self.rmin, self.rmax = float(entry.get("range_min", 0.1)), float(entry.get("range_max", 30.0))
        if not 0 <= self.rmin < self.rmax:
            raise ValueError(f"range_min {self.rmin} and range_max {self.rmax}: need 0 <= range_min < range_max")
        full = fov >= 2 * math.pi - 1e-9
        step = fov / self.n_ring if full else fov / max(1, self.n_ring - 1)
        self.angle_min, self.angle_inc = (-math.pi if full else -fov / 2), step
        a = self.angle_min + step * np.arange(self.n_ring)
        el = np.linspace(-vfov / 2, vfov / 2, self.channels) if self.channels > 1 else np.zeros(1)
        ce, se = np.cos(el)[:, None], np.sin(el)[:, None]
        self.dirs = np.stack(
            [ce * np.cos(a), ce * np.sin(a), np.broadcast_to(se, (self.channels, self.n_ring))], axis=2
        ).reshape(-1, 3)
        self.n = len(self.dirs)
        self.rays: Any = None

    def scan(self, p: np.ndarray, q: np.ndarray, k: int) -> np.ndarray:
        """Ranges (inf: nothing within range_max) along every ray, from a frame at world pose (p, q) at step k."""
        from .rayscene import Rays

        assert self.scene is not None
        scene = self.scene()
        if self.rays is None:
            self.rays = Rays(scene, self.dirs)
        scene.move(k)
        return scene.cast(self.rays, p, q, self.rmin, self.rmax, self.ns)
