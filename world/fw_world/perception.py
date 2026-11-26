"""S4: camera, depth and lidar.

camera / depth: a USD camera under the entry's frame, looking along the frame's +x (REP-103: x
forward, z up), with a replicator render product of the entry's width x height and the annotator
"rgb" or "distance_to_image_plane". The world renders only at steps where some camera is due
(render on demand, plan S0), then reads the annotators. Keys of the world's own: `fov` (horizontal,
degrees, default 90).

lidar: PhysX scene-query raycasts from the frame, in its xy plane (one ring): no rendering. Keys
of the world's own: `samples` (default 360), `fov` (degrees, default 360), `range_min` (0.1),
`range_max` (30). PointCloud2 (x, y, z float32, the hits only, in the frame) or, with `scan: true`,
LaserScan (inf where nothing is hit).

Images are stamped with the step they were rendered at; header.frame_id is the entry's frame.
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
        f = self.w / 2 / math.tan(fov / 2)
        self.k = [f, 0.0, self.w / 2, 0.0, f, self.h / 2, 0.0, 0.0, 1.0]

    def read(self):
        """The last rendered frame: (encoding, row step, bytes), or None while nothing is rendered yet."""
        data = self.annotator.get_data()
        if data is None or not hasattr(data, "shape") or data.size == 0:
            return None
        if self.entry["kind"] == "camera":
            img = np.ascontiguousarray(data[:, :, :3], dtype=np.uint8)  # rgba -> rgb8
            return "rgb8", self.w * 3, img.tobytes()
        img = np.ascontiguousarray(data, dtype=np.float32)
        return "32FC1", self.w * 4, img.tobytes()

    def destroy(self):
        try:
            self.annotator.detach([self.rp])
            self.rp.destroy()
        except Exception:
            pass


class Lidar:
    def __init__(self, name, entry, instance_prim):
        from omni.physx import get_physx_scene_query_interface

        self.name, self.entry, self.instance_prim = name, entry, instance_prim
        self.n = int(entry.get("samples", 360))
        fov = math.radians(float(entry.get("fov", 360)))
        self.rmin, self.rmax = float(entry.get("range_min", 0.1)), float(entry.get("range_max", 30.0))
        step = fov / self.n if fov >= 2 * math.pi - 1e-9 else fov / max(1, self.n - 1)
        self.angle_min, self.angle_inc = -fov / 2 if fov < 2 * math.pi - 1e-9 else -math.pi, step
        a = self.angle_min + step * np.arange(self.n)
        self.dirs = np.stack([np.cos(a), np.sin(a), np.zeros(self.n)], axis=1)  # in the frame
        self.sq = get_physx_scene_query_interface()

    def scan(self, p, q):
        """Ranges (inf: nothing within range_max) along the ring, from a frame at world pose (p, q). The ring is
        turned into the world once (one matrix); per ray only the raycast runs (~6 us each: 360 rays ~1.8 ms)."""
        import carb

        x, y, z, w = (float(v) for v in q)
        R = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                      [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                      [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
        dirs = (self.dirs @ R.T).tolist()
        origins = (np.asarray(p, dtype=float) + np.asarray(dirs) * self.rmin).tolist()
        out = np.full(self.n, np.inf, dtype=np.float32)
        own, ray, span, F3 = self.instance_prim + "/", self.sq.raycast_closest, self.rmax - self.rmin, carb.Float3
        for i in range(self.n):
            hit = ray(F3(*origins[i]), F3(*dirs[i]), span)
            if hit["hit"] and not hit["rigidBody"].startswith(own):
                out[i] = hit["distance"] + self.rmin
        return out
