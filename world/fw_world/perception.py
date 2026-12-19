"""S4: camera, depth and lidar.

camera / depth: a USD camera under the entry's frame, looking along the frame's +x (REP-103: x
forward, z up), with a replicator render product of the entry's width x height and CUDA annotators
("rgb" / "distance_to_image_plane"). Co-located RGB + depth cameras with identical optics share a
single USD camera and render product. Warp kernels strip RGBA -> RGB and apply depth clamping/noise
on the GPU, keeping frames resident in VRAM for zero-upload CameraView streaming while copying into
pinned host memory and reused ROS Image buffers.

lidar: rays cast on the GPU (warp) against the collision shapes, at the step it is due (rayscene.py).
"""

from __future__ import annotations

import array
import math
from collections.abc import Callable
from typing import Any

import numpy as np

from .views_math import CAMERA_DLSS, set_render_quality

_CAM_DEVICE = "cuda:0"
_CAM_STREAM: Any = None
_INF = float("inf")


def _cam_warp() -> tuple[Any, Any, Any]:
    """Lazily initialize Warp and warm up camera kernels on `_CAM_DEVICE`'s default CUDA stream.

    Running batched Warp kernels + pinned DMAs on the default stream guarantees strict GPU ordering
    after Replicator's CUDA annotator writes (preventing stale-frame races), while calling
    `wp.synchronize_stream` instead of `wp.synchronize_device` avoids stalling on background RTX
    rendering of the next pipelined frame.
    """
    global _CAM_STREAM
    import warp as wp  # pyright: ignore[reportMissingImports]

    from . import camkernels

    wp.init()
    camkernels.warm_up(_CAM_DEVICE)
    if _CAM_STREAM is None:
        _CAM_STREAM = wp.get_stream(_CAM_DEVICE)
    return wp, camkernels, _CAM_STREAM


def sync_cameras() -> None:
    """Synchronize only the camera post-processing/DMA stream (never stalls RTX rendering)."""
    if _CAM_STREAM is None:
        return
    import warp as wp  # pyright: ignore[reportMissingImports]

    wp.synchronize_stream(_CAM_STREAM)


def _apply_lens_distortion(
    prim: Any,
    pin: dict[str, float],
    w: int,
    h: int,
    dist_model: str,
    dist_d: list[float],
) -> None:
    """Apply native RTX ray-traced OpenCV pinhole or fisheye distortion schema to a USD Camera prim."""
    from pxr import Gf, Sdf  # pyright: ignore[reportMissingImports]

    if dist_model == "equidistant":
        prim.AddAppliedSchema("OmniLensDistortionOpenCvFisheyeAPI")
        prim.CreateAttribute("omni:lensdistortion:model", Sdf.ValueTypeNames.Token, custom=False).Set("opencvFisheye")
        ns = "omni:lensdistortion:opencvFisheye"
        lens = {
            "fx": pin["fx"],
            "fy": pin["fy"],
            "cx": pin["cx"],
            "cy": pin["cy"],
            "k1": dist_d[0],
            "k2": dist_d[1],
            "k3": dist_d[2],
            "k4": dist_d[3],
        }
        for k, v in lens.items():
            prim.CreateAttribute(f"{ns}:{k}", Sdf.ValueTypeNames.Float, custom=False).Set(float(v))
        prim.CreateAttribute(f"{ns}:imageSize", Sdf.ValueTypeNames.Int2, custom=False).Set(Gf.Vec2i(w, h))
        return

    has_coeff = any(abs(c) > 0.0 for c in dist_d)
    if not has_coeff and abs(pin["fx"] - pin["fy"]) <= 1e-6 * pin["fx"]:
        return

    prim.AddAppliedSchema("OmniLensDistortionOpenCvPinholeAPI")
    prim.CreateAttribute("omni:lensdistortion:model", Sdf.ValueTypeNames.Token, custom=False).Set("opencvPinhole")
    ns = "omni:lensdistortion:opencvPinhole"
    # ROS CameraInfo.d order: [k1, k2, p1, p2, k3, k4, k5, k6, s1, s2, s3, s4]
    coeff_names = ("k1", "k2", "p1", "p2", "k3", "k4", "k5", "k6", "s1", "s2", "s3", "s4")
    lens = {"fx": pin["fx"], "fy": pin["fy"], "cx": pin["cx"], "cy": pin["cy"]}
    for idx, cname in enumerate(coeff_names):
        lens[cname] = dist_d[idx] if idx < len(dist_d) else 0.0
    for k, v in lens.items():
        prim.CreateAttribute(f"{ns}:{k}", Sdf.ValueTypeNames.Float, custom=False).Set(float(v))
    prim.CreateAttribute(f"{ns}:imageSize", Sdf.ValueTypeNames.Int2, custom=False).Set(Gf.Vec2i(w, h))


class CameraTarget:
    """Ref-counted USD Camera + Replicator RenderProduct + ReferenceTime shared by co-located sensors
    (for example an RGB-D camera pair on the same frame with identical resolution and optics)."""

    def __init__(
        self,
        key: tuple[Any, ...],
        prim_path: str,
        pin: dict[str, float],
        w: int,
        h: int,
        dist_model: str,
        dist_d: list[float],
        dlss: str,
        stage: Any,
        registry: dict[tuple[Any, ...], CameraTarget] | None = None,
    ) -> None:
        import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]
        from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

        self.key = key
        self.prim_path = prim_path
        self._registry = registry
        self._refs = 0
        self._annotators: dict[str, tuple[Any, int]] = {}

        cam = UsdGeom.Camera.Define(stage, prim_path)
        # Pinhole (fx, fy, cx, cy in pixels) as USD's film: focal length and horizontal aperture in mm,
        # principal point off image centre as aperture offsets. Non-square pixels or lens distortion
        # are ray-traced natively via OmniLensDistortion schemas.
        aperture = 20.955
        focal = pin["fx"] * aperture / w
        cam.CreateHorizontalApertureAttr(aperture)
        cam.CreateVerticalApertureAttr(aperture * h / w)
        cam.CreateFocalLengthAttr(focal)
        cam.CreateHorizontalApertureOffsetAttr((w / 2 - pin["cx"]) * aperture / w)
        cam.CreateVerticalApertureOffsetAttr((pin["cy"] - h / 2) * aperture / w)
        _apply_lens_distortion(cam.GetPrim(), pin, w, h, dist_model, dist_d)
        cam.CreateClippingRangeAttr(Gf.Vec2f(0.01, 1000.0))
        m = Gf.Matrix3d(0, -1, 0, 0, 0, 1, -1, 0, 0)
        xf = UsdGeom.Xformable(cam.GetPrim())
        xf.ClearXformOpOrder()
        xf.AddOrientOp(UsdGeom.XformOp.PrecisionDouble).Set(Gf.Quatd(m.ExtractRotation().GetQuat()))

        self.rp = rep.create.render_product(prim_path, (w, h))
        set_render_quality(stage, self.rp, dlss)
        self.ref = rep.AnnotatorRegistry.get_annotator("ReferenceTime")
        self.ref.attach([self.rp])

    def acquire_annotator(self, annotator_name: str) -> Any:
        import omni.replicator.core as rep  # pyright: ignore[reportMissingImports]

        self._refs += 1
        entry = self._annotators.get(annotator_name)
        if entry is not None:
            ann, cnt = entry
            self._annotators[annotator_name] = (ann, cnt + 1)
            return ann
        ann = rep.AnnotatorRegistry.get_annotator(annotator_name, device="cuda")
        ann.attach([self.rp])
        self._annotators[annotator_name] = (ann, 1)
        return ann

    def release_annotator(self, annotator_name: str) -> None:
        entry = self._annotators.get(annotator_name)
        if entry is not None:
            ann, cnt = entry
            if cnt <= 1:
                del self._annotators[annotator_name]
                try:
                    ann.detach([self.rp])
                except Exception:
                    pass
            else:
                self._annotators[annotator_name] = (ann, cnt - 1)
        self._refs = max(0, self._refs - 1)
        if self._refs == 0:
            if self._registry is not None and self._registry.get(self.key) is self:
                del self._registry[self.key]
            try:
                self.ref.detach([self.rp])
                self.rp.destroy()
            except Exception:
                pass

    def frame_time(self) -> float | None:
        """The simulated time (s) of the frame the annotators hold, or None."""
        r = self.ref.get_data()
        if isinstance(r, dict) and r.get("referenceTimeDenominator"):
            return float(r["referenceTimeNumerator"]) / float(r["referenceTimeDenominator"])
        return None


def _target_key(
    frame_path: str,
    pin: dict[str, float],
    dist_model: str,
    dist_d: list[float],
    dlss: str,
) -> tuple[Any, ...]:
    return (
        frame_path,
        int(pin["width"]),
        int(pin["height"]),
        round(float(pin["fx"]), 6),
        round(float(pin["fy"]), 6),
        round(float(pin["cx"]), 6),
        round(float(pin["cy"]), 6),
        dist_model,
        tuple(round(float(x), 8) for x in dist_d),
        dlss,
    )


class Camera:
    def __init__(
        self,
        name: str,
        entry: dict[str, Any],
        frame_path: str,
        stage: Any,
        *,
        targets: dict[tuple[Any, ...], CameraTarget] | None = None,
    ) -> None:
        from . import protocol

        self.name, self.entry = name, entry
        self.kind: str = entry["kind"]
        pin = protocol.camera_model(entry)
        self.w, self.h = int(pin["width"]), int(pin["height"])
        self.distortion_model, self.distortion_d = protocol.camera_distortion(entry)
        dlss = protocol.camera_dlss(entry) or CAMERA_DLSS

        key = _target_key(frame_path, pin, self.distortion_model, self.distortion_d, dlss)
        target = targets.get(key) if targets is not None else None
        if target is None:
            path = f"{frame_path}/fw_sim_{name}"
            target = CameraTarget(
                key,
                path,
                pin,
                self.w,
                self.h,
                self.distortion_model,
                self.distortion_d,
                dlss,
                stage,
                registry=targets,
            )
            if targets is not None:
                targets[key] = target

        self.target = target
        self.prim_path = target.prim_path
        self.rp = target.rp
        self.ref = target.ref
        self._annotator_name = "rgb" if self.kind == "camera" else "distance_to_image_plane"
        self.annotator = target.acquire_annotator(self._annotator_name)
        self.k = [pin["fx"], 0.0, pin["cx"], 0.0, pin["fy"], pin["cy"], 0.0, 0.0, 1.0]

        self._wp, self._kernels, self._stream = _cam_warp()
        self._device = _CAM_DEVICE
        self._gpu_idx = 0
        if self.kind == "camera":
            self._gpu_bufs = [
                self._wp.empty((self.h, self.w, 3), dtype=self._wp.uint8, device=self._device) for _ in range(2)
            ]
            self.pinned = self._wp.empty((self.h, self.w, 3), dtype=self._wp.uint8, device="cpu", pinned=True)
            self.pinned_np: np.ndarray = self.pinned.numpy()
            self._ros_buf = array.array("B", bytes(self.h * self.w * 3))
            self._ros_view: np.ndarray = np.frombuffer(self._ros_buf, dtype=np.uint8).reshape(self.h, self.w, 3)
            self._encoding, self._step = "rgb8", self.w * 3
            self.rmin, self.rmax = 0.0, -1.0
            self.rsig, self.rscale, self.drop = 0.0, 0.0, 0.0
        else:
            rmin, rmax = protocol.depth_range_bounds(entry)
            self.rmin = float(rmin)
            self.rmax = -1.0 if rmax is None else float(rmax)
            self.rsig, self.rscale, self.drop = protocol.depth_noise(entry)
            self._gpu_bufs = [
                self._wp.empty((self.h, self.w), dtype=self._wp.float32, device=self._device) for _ in range(2)
            ]
            self.pinned = self._wp.empty((self.h, self.w), dtype=self._wp.float32, device="cpu", pinned=True)
            self.pinned_np = self.pinned.numpy()
            self._ros_buf = array.array("B", bytes(self.h * self.w * 4))
            self._ros_view = np.frombuffer(self._ros_buf, dtype=np.float32).reshape(self.h, self.w)
            self._encoding, self._step = "32FC1", self.w * 4

        self.last: Any = None
        self.last_gpu: Any = None
        self.shot: int | None = None
        self._ros_msg: Any = None
        self._info_msg: Any = None
        self._destroyed = False

    def stage_kernel(self, rng: np.random.Generator | None = None) -> bool:
        """Launch GPU post-processing kernel for the current annotator frame (without DMA copy yet).

        Batch all cameras' `stage_kernel()` calls first, then all `stage_dma()` calls, then one
        `sync_cameras()` call: avoiding interleaved Compute<->DMA handoffs on the same stream cuts
        multi-camera GPU sync latency by ~15x while RTX renders concurrently.
        """
        data = self.annotator.get_data()
        if data is None or not hasattr(data, "shape") or len(data.shape) < 2 or data.size == 0:
            return False
        if data.shape[0] != self.h or data.shape[1] != self.w:
            return False
        wp = self._wp
        gpu_out = self._gpu_bufs[self._gpu_idx]
        self._gpu_idx ^= 1
        if self.kind == "camera":
            src = data if isinstance(data, wp.array) else wp.array(data, dtype=wp.uint8, device=self._device)
            if len(src.shape) == 3 and src.shape[2] >= 4:
                wp.launch(
                    self._kernels.rgba_to_rgb,
                    dim=(self.h, self.w),
                    inputs=[src, gpu_out],
                    device=self._device,
                    stream=self._stream,
                )
            else:
                wp.copy(gpu_out, src, stream=self._stream)
        else:
            src = data if isinstance(data, wp.array) else wp.array(data, dtype=wp.float32, device=self._device)
            has_noise = self.rsig > 0.0 or self.rscale > 0.0 or self.drop > 0.0
            seed = int(rng.integers(1, 2**31 - 1)) if (rng is not None and has_noise) else 0
            wp.launch(
                self._kernels.depth_process,
                dim=(self.h, self.w),
                inputs=[
                    src,
                    gpu_out,
                    self.w,
                    self.rmin,
                    self.rmax,
                    self.rsig,
                    self.rscale,
                    self.drop,
                    seed,
                    _INF,
                ],
                device=self._device,
                stream=self._stream,
            )
        self.last_gpu = gpu_out
        return True

    def stage_dma(self) -> None:
        """Enqueue async GPU->pinned-host DMA for the last staged GPU buffer."""
        if self.last_gpu is not None:
            self._wp.copy(self.pinned, self.last_gpu, stream=self._stream)

    def finish_ros_msgs(self, stamp: Any, frame: str) -> tuple[Any, Any]:
        """After `sync_cameras()`: copy pinned DMA result into the reused ROS `Image` buffer and return
        `(CameraInfo, Image)` ready for immediate publication."""
        from .core.ros_msgs import camera_info_msg, image_msg

        self.last = self.pinned_np
        np.copyto(self._ros_view, self.pinned_np)
        self._info_msg = camera_info_msg(
            stamp,
            frame,
            self.w,
            self.h,
            self.k,
            distortion_model=self.distortion_model,
            d=self.distortion_d,
            m=self._info_msg,
        )
        self._ros_msg = image_msg(
            stamp,
            frame,
            self.w,
            self.h,
            self._encoding,
            self._step,
            self._ros_buf,
            m=self._ros_msg,
        )
        return self._info_msg, self._ros_msg

    def read(self, rng: np.random.Generator | None = None) -> tuple[str, int, Any] | None:
        """Synchronous single-camera read: `(encoding, row step, buffer)` or None while nothing is rendered yet."""
        if not self.stage_kernel(rng):
            return None
        self.stage_dma()
        self._wp.synchronize_stream(self._stream)
        self.last = self.pinned_np
        np.copyto(self._ros_view, self.pinned_np)
        return self._encoding, self._step, self._ros_buf

    def frame_time(self) -> float | None:
        """The simulated time (s) of the frame the annotators hold, or None."""
        return self.target.frame_time()

    def destroy(self) -> None:
        if self._destroyed:
            return
        self._destroyed = True
        self.target.release_annotator(self._annotator_name)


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
