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

    def read(self, rng: np.random.Generator | None = None) -> tuple[str, int, bytes] | None:
        """The last rendered frame: (encoding, row step, bytes), or None while nothing is rendered yet."""
        data = self.annotator.get_data()
        if data is None or not hasattr(data, "shape") or data.size == 0:
            return None
        if self.entry["kind"] == "camera":
            self.last = data
            img = np.ascontiguousarray(data[:, :, :3], dtype=np.uint8)
            return "rgb8", self.w * 3, img.tobytes()
        from . import protocol
        from .core.sensor_math import apply_depth_noise

        rmin, rmax = protocol.depth_range_bounds(self.entry)
        rsig, rscale, drop = protocol.depth_noise(self.entry)
        img = np.ascontiguousarray(
            apply_depth_noise(data, rmin=rmin, rmax=rmax, range_sigma=rsig, range_scale=rscale, dropout=drop, rng=rng),
            dtype=np.float32,
        )
        self.last = img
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
    def __init__(
        self,
        name: str,
        entry: dict[str, Any],
        ns: str,
        scene: Callable[[], Any] | None,
        *,
        auto_fetch: bool = True,
        cache_dir: str | None = None,
    ) -> None:
        from . import protocol
        from .lidar_patterns import GridOriginPattern, RollingRayPattern, StaticRayPattern, build_lidar_pattern

        self.name, self.entry, self.ns, self.scene = name, entry, ns, scene
        self.pattern_name = protocol.lidar_pattern_name(entry)
        self.rmin, self.rmax = protocol.lidar_range_bounds(entry)
        if not 0 <= self.rmin < self.rmax:
            raise ValueError(f"range_min {self.rmin} and range_max {self.rmax}: need 0 <= range_min < range_max")
        self.self_occlusion = bool(entry.get("self_occlusion", False))
        self.noise_range, self.noise_range_scale, self.noise_angle_deg, self.noise_dropout = protocol.lidar_noise(entry)
        self.pattern = build_lidar_pattern(entry, auto_fetch=auto_fetch, cache_dir=cache_dir)
        self.n = self.pattern.n
        if isinstance(self.pattern, StaticRayPattern):
            self.n_ring = self.pattern.n_ring
            self.channels = self.pattern.channels
            self.angle_min = self.pattern.angle_min
            self.angle_inc = self.pattern.angle_inc
        else:
            self.n_ring = self.n
            self.channels = 1
            self.angle_min = -math.pi
            self.angle_inc = 0.0
        self.is_rolling = isinstance(self.pattern, RollingRayPattern)
        self.is_height_scanner = isinstance(self.pattern, GridOriginPattern)
        self.align = self.pattern.align
        self.rays: Any = None
        self.last_dirs: np.ndarray | None = None
        self.last_origins: np.ndarray | None = None
        self.last_frame_q: np.ndarray | None = None

    @property
    def dirs(self) -> np.ndarray:
        """Current scan's unit ray directions `(N, 3)` in the sensor/aligned frame."""
        return self.pattern.dirs

    @property
    def origins(self) -> np.ndarray | None:
        """Per-ray local origins `(N, 3)` for `height_scanner`, or None when rays start at `(0, 0, 0)`."""
        return self.pattern.origins

    def reset(self) -> None:
        """Reset deterministic pattern state (e.g. Livox rolling cursor) on world reset."""
        self.pattern.reset()
        self.last_dirs = None
        self.last_origins = None
        self.last_frame_q = None

    def next_cpu_rays(self, rng: np.random.Generator | None = None) -> tuple[np.ndarray | None, np.ndarray]:
        """Advance rolling pattern (if any), apply optional angular noise, and return `(origins_or_None, dirs)`."""
        from .core.sensor_math import perturb_ray_dirs
        from .lidar_patterns import RollingRayPattern

        if isinstance(self.pattern, RollingRayPattern):
            offset, _, _ = self.pattern.next_window()
            dirs = self.pattern.slice_dirs(offset)
            origins = None
        else:
            dirs = self.pattern.dirs
            origins = self.pattern.origins
        if self.noise_angle_deg > 0.0 and rng is not None:
            dirs = perturb_ray_dirs(dirs, self.noise_angle_deg, rng)
        self.last_origins = origins
        self.last_dirs = dirs
        return origins, dirs

    def apply_noise(self, ranges: np.ndarray, rng: np.random.Generator | None = None) -> np.ndarray:
        """Apply configured range Gaussian noise and random dropout to raw ray ranges."""
        from .core.sensor_math import apply_lidar_noise

        return apply_lidar_noise(
            ranges,
            self.rmin,
            self.rmax,
            range_sigma=self.noise_range,
            range_scale=self.noise_range_scale,
            dropout=self.noise_dropout,
            rng=rng,
        )

    def ranges_to_points(
        self,
        ranges: np.ndarray,
        frame_q: np.ndarray | None = None,
    ) -> np.ndarray:
        """Convert finite hit ranges `(N,)` to `(K, 3)` float32 points in the sensor's `frame_id` coordinates."""
        from .core.sensor_math import align_quat, inverse_rotate_many, rotate_many

        hit = np.isfinite(ranges)
        dirs = self.last_dirs if self.last_dirs is not None else self.dirs
        origins = self.last_origins if self.last_origins is not None else self.origins
        if not hit.any():
            return np.zeros((0, 3), dtype=np.float32)
        if origins is None:
            return (dirs[hit] * ranges[hit, None]).astype(np.float32)
        pts = (origins[hit] + dirs[hit] * ranges[hit, None]).astype(np.float32)
        q = frame_q if frame_q is not None else self.last_frame_q
        if self.align != "full" and q is not None:
            q_align = align_quat(q, self.align)
            pts = inverse_rotate_many(q, rotate_many(q_align, pts)).astype(np.float32)
        return np.ascontiguousarray(pts, dtype=np.float32)

    def ensure_warp_rays(self, scene: Any) -> Any:
        """Upload this lidar's ray table once onto `scene`'s Warp device."""
        from .lidar_patterns import RollingRayPattern
        from .rayscene import Rays

        if self.rays is None or getattr(self, "_rays_device", None) != getattr(scene, "device", None):
            if isinstance(self.pattern, RollingRayPattern):
                self.rays = Rays(scene, self.pattern.table_dirs, n_out=self.n)
            else:
                self.rays = Rays(scene, self.pattern.dirs, origins=self.pattern.origins, align=self.align)
            self._rays_device = getattr(scene, "device", None)
        return self.rays

    def cast_on_rayscene(
        self,
        scene: Any,
        p: np.ndarray,
        q: np.ndarray,
        k: int,
        *,
        rng: np.random.Generator | None = None,
    ) -> np.ndarray:
        """Cast raw ranges on a Warp `RayScene` (shared by Isaac Sim and Genesis), advancing any rolling pattern."""
        from .lidar_patterns import RollingRayPattern

        rays = self.ensure_warp_rays(scene)
        scene.move(k)
        offset = 0
        stride = 1
        if isinstance(self.pattern, RollingRayPattern):
            offset, stride, _ = self.pattern.next_window()
            self.last_dirs = self.pattern.slice_dirs(offset)
            self.last_origins = None
        else:
            self.last_dirs = self.pattern.dirs
            self.last_origins = self.pattern.origins
        self.last_frame_q = np.asarray(q, dtype=float)
        noise_seed = int(rng.integers(1, 2**31 - 1)) if (rng is not None and self.noise_angle_deg > 0.0) else 0
        angle_rad = math.radians(self.noise_angle_deg) if noise_seed else 0.0
        return scene.cast(
            rays,
            p,
            q,
            self.rmin,
            self.rmax,
            self.ns,
            self_occlusion=self.self_occlusion,
            offset=offset,
            stride=stride,
            angle_sigma=angle_rad,
            noise_seed=noise_seed,
        )

    def scan(
        self,
        p: np.ndarray,
        q: np.ndarray,
        k: int,
        *,
        rng: np.random.Generator | None = None,
    ) -> np.ndarray:
        """Ranges (inf: nothing within range_max) along every ray, from a frame at world pose (p, q) at step k."""
        assert self.scene is not None
        ranges = self.cast_on_rayscene(self.scene(), p, q, k, rng=rng)
        return self.apply_noise(ranges, rng)
