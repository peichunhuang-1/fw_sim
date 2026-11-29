"""S4: camera, depth and lidar.

camera / depth: a USD camera under the entry's frame, looking along the frame's +x (REP-103: x
forward, z up), with a replicator render product of the entry's width x height and the annotator
"rgb" or "distance_to_image_plane". The world renders only at steps where some camera is due
(render on demand, plan S0), then reads the annotators. Keys of the world's own: `fov` (horizontal,
degrees, default 90).

lidar: rays cast on the GPU (warp) against the collision shapes, at the step it is due (rayscene.py): no
rendering, and the scan is the scene of its own step. `channels` rings, each of `samples` rays across `fov` in
the frame's xy plane, tilted from -vertical_fov/2 to +vertical_fov/2 (one ring: level). Keys of the world's own:
`samples` (default 360), `fov` (degrees, default 360), `channels` (1), `vertical_fov` (degrees; default 30 with
more than one channel), `range_min` (0.1), `range_max` (30). PointCloud2 (x, y, z float32, the hits only, in the
frame, ring by ring from the lowest) or, with `scan: true` (one channel only), LaserScan (inf where nothing is hit).

Images are stamped with the step they were rendered at, read from the frame itself (the ReferenceTime annotator):
the annotators hold the latest frame the renderer finished, which is not always the last render's. header.frame_id
is the entry's frame.
"""

import math

import numpy as np


CAMERA_KINDS = ("camera", "depth")


class Camera:
    def __init__(self, name, entry, frame_path, stage):
        import omni.replicator.core as rep
        from pxr import Gf, UsdGeom

        self.name, self.entry = name, entry
        self.w, self.h = int(entry.get("width", 640)), int(entry.get("height", 480))
        fov = math.radians(float(entry.get("fov", 90)))
        path = f"{frame_path}/fw_sim_{name}"
        cam = UsdGeom.Camera.Define(stage, path)
        aperture = 20.955
        cam.CreateHorizontalApertureAttr(aperture)
        cam.CreateVerticalApertureAttr(aperture * self.h / self.w)
        cam.CreateFocalLengthAttr(aperture / 2 / math.tan(fov / 2))
        cam.CreateClippingRangeAttr(Gf.Vec2f(0.01, 1000.0))
        # a USD camera looks along its -z with +y up; turn it to look along the frame's +x with +z up:
        # camera x = frame -y, camera y = frame +z, camera z = frame -x
        m = Gf.Matrix3d(0, -1, 0,  0, 0, 1,  -1, 0, 0)  # rows: the camera's axes in the frame
        xf = UsdGeom.Xformable(cam.GetPrim())
        xf.ClearXformOpOrder()
        xf.AddOrientOp(UsdGeom.XformOp.PrecisionDouble).Set(Gf.Quatd(m.ExtractRotation().GetQuat()))
        self.prim_path = path
        self.rp = rep.create.render_product(path, (self.w, self.h))
        kind = entry["kind"]
        self.annotator = rep.AnnotatorRegistry.get_annotator("rgb" if kind == "camera" else "distance_to_image_plane")
        self.annotator.attach([self.rp])
        # the simulated time of the frame the annotators hold: an image is stamped with it (WorldServer.stamp_of)
        self.ref = rep.AnnotatorRegistry.get_annotator("ReferenceTime")
        self.ref.attach([self.rp])
        f = self.w / 2 / math.tan(fov / 2)
        self.k = [f, 0.0, self.w / 2, 0.0, f, self.h / 2, 0.0, 0.0, 1.0]
        # the frame last read (the annotator's array: rgba, or depth in m) and the t_ns it went out with (set by
        # sensors.publish): what a view of this camera shows (views.CameraView)
        self.last, self.shot = None, None

    def read(self):
        """The last rendered frame: (encoding, row step, bytes), or None while nothing is rendered yet."""
        data = self.annotator.get_data()
        if data is None or not hasattr(data, "shape") or data.size == 0:
            return None
        self.last = data
        if self.entry["kind"] == "camera":
            img = np.ascontiguousarray(data[:, :, :3], dtype=np.uint8)  # rgba -> rgb8
            return "rgb8", self.w * 3, img.tobytes()
        img = np.ascontiguousarray(data, dtype=np.float32)
        return "32FC1", self.w * 4, img.tobytes()

    def frame_time(self):
        """The simulated time (s) of the frame the annotators hold, or None."""
        r = self.ref.get_data()
        if isinstance(r, dict) and r.get("referenceTimeDenominator"):
            return r["referenceTimeNumerator"] / r["referenceTimeDenominator"]
        return None

    def destroy(self):
        try:
            self.annotator.detach([self.rp])
            self.ref.detach([self.rp])
            self.rp.destroy()
        except Exception:
            pass


class Lidar:
    def __init__(self, name, entry, ns, scene):
        """scene(): the world's rayscene.RayScene (made and built when the world binds its sensors)."""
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
        ce, se = np.cos(el)[:, None], np.sin(el)[:, None]  # (channels, 1): ring by ring, from the lowest
        self.dirs = np.stack([ce * np.cos(a), ce * np.sin(a), np.broadcast_to(se, (self.channels, self.n_ring))],
                             axis=2).reshape(-1, 3)  # in the frame
        self.n = len(self.dirs)
        self.rays = None  # rayscene.Rays: the directions on the device, made at the first scan

    def scan(self, p, q, k):
        """Ranges (inf: nothing within range_max) along every ray, from a frame at world pose (p, q) at step k."""
        from .rayscene import Rays

        scene = self.scene()
        if self.rays is None:
            self.rays = Rays(scene, self.dirs)
        scene.move(k)
        return scene.cast(self.rays, p, q, self.rmin, self.rmax, self.ns)
