"""What is MuJoCo's own in its backend, on the real engine; what every backend does alike is in backend_contract.py."""

from __future__ import annotations

import importlib.util
import math
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world.backends.base import configure_headless_gl
from fw_world.backends.mujoco.backend import GPU_RAYS, MuJoCoBackend
from fw_world.core.interfaces import CannotDraw
from fw_world.lidar import Lidar

DT = 0.002
CUBE_OBJ = """\
v -0.5 -0.5 -0.5
v  0.5 -0.5 -0.5
v  0.5  0.5 -0.5
v -0.5  0.5 -0.5
v -0.5 -0.5  0.5
v  0.5 -0.5  0.5
v  0.5  0.5  0.5
v -0.5  0.5  0.5
f 1 3 2
f 1 4 3
f 5 6 7
f 5 7 8
f 1 2 6
f 1 6 5
f 2 3 7
f 2 7 6
f 3 4 8
f 3 8 7
f 4 1 5
f 4 5 8
"""


@unittest.skipUnless(importlib.util.find_spec("mujoco"), "mujoco is not installed")
class MuJoCo(unittest.TestCase):
    def start(self, gpu_rays: float = GPU_RAYS, **spec) -> MuJoCoBackend:
        b = MuJoCoBackend(gpu_rays=gpu_rays)
        self.addCleanup(b.shutdown)
        b.startup(harness.world(physics_dt=DT, **spec))
        return b

    def scan(self, b: MuJoCoBackend, **entry) -> np.ndarray:
        """One scan of the rover's lidar, were it so."""
        lidar = Lidar("lidar", {"kind": "lidar", **entry}, "r1")
        ranges = b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0))
        assert ranges is not None
        self.assertEqual((ranges.shape, ranges.dtype), ((lidar.n,), np.float32))
        return ranges


class Objects(MuJoCo):
    def test_shapes_are_where_and_as_large_as_the_world_says(self):
        with tempfile.TemporaryDirectory() as folder:
            cube = Path(folder) / "cube.obj"
            cube.write_text(CUBE_OBJ, encoding="utf-8")
            table = {
                "top": {"box": [1.0, 0.6, 0.05], "position": [0.0, 0.0, 0.75]},
                "leg": {"cylinder": [0.04, 0.75], "position": [0.4, 0.0, 0.375]},
            }
            b = self.start(
                robots={},
                objects={
                    "pillar": {"cylinder": {"radius": 0.3, "height": 2.0}, "position": [0.0, 3.0, 1.0]},
                    "ball": {"sphere": 0.2, "position": [0.0, -3.0, 0.5]},
                    "crate": {"file": str(cube), "position": [3.0, 0.0, 0.5], "scale": [2.0, 1.0, 1.0]},
                    "table": {"position": [-3.0, 0.0, 0.0], "yaw": 180.0, "group": table},
                },
            )
        towards = np.array([[1, 0, 0], [0, 1, 0], [0, -1, 0], [-1, 0, 0]], dtype=float)
        dist = b._cast(np.array([0.0, 0.0, 0.5]), towards, 100.0)
        np.testing.assert_allclose(dist, [2.0, 2.7, 2.8, 3.36], atol=0.01)  # the table's leg, turned round
        b.update_object_pose("table", [-4.0, 0.0, 0.0], yaw=180.0)
        dist = b._cast(np.array([0.0, 0.0, 0.5]), towards[3:], 100.0)
        np.testing.assert_allclose(dist, [4.36], atol=0.01)

    def test_moving_an_object_does_not_compile_the_model_again(self):
        b = self.start(objects={"wall": {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0]}})
        model = b._model
        b.update_object_pose("wall", [2.0, 0.0, 1.0])
        self.assertIs(b._model, model)
        b.upsert_object("crate", {"box": [0.5, 0.5, 0.5], "position": [0.0, 2.0, 1.0]})
        self.assertIsNot(b._model, model)


class Rays(MuJoCo):
    OBJECTS = {
        "wall": {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0]},
        "cyl": {"cylinder": [0.3, 1.2], "position": [0.0, 2.0, 0.6]},
        "ball": {"sphere": 0.25, "position": [-1.5, 0.0, 0.25]},
        "crate": {"box": [0.4, 0.4, 0.4], "position": [1.0, 1.0, 0.5], "static": False, "mass": 1.0},
        "ghost": {"box": [0.2, 0.2, 1.0], "position": [1.0, 0.0, 0.5], "collision": "none"},
    }
    SCANS = (
        {"samples": 360, "range_max": 10.0},
        {"pattern": "vlp32", "samples": 72, "range_max": 10.0},
        {"pattern": "height_scanner", "size": [1.0, 1.0], "resolution": 0.25, "height": 2.0},
        {"samples": 90, "channels": 8, "vertical_fov": 90, "range_min": 0.0},
        {"samples": 90, "channels": 8, "vertical_fov": 90, "range_min": 0.0, "self_occlusion": True},
    )

    def test_the_gpu_and_mujoco_itself_see_the_same(self):
        ours, native = (self.start(gpu_rays=n, objects=self.OBJECTS) for n in (0, math.inf))
        for b in (ours, native):
            for _ in range(50):  # the crate falls
                b.step(DT)
        self.scan(ours)
        if ours._lidars.off:
            self.skipTest("no warp with a CUDA GPU here")
        for entry in self.SCANS:
            a, b = self.scan(ours, **entry), self.scan(native, **entry)
            both = np.isfinite(a) & np.isfinite(b)
            self.assertGreater(int(both.sum()), 0, entry)
            # round shapes are 32-sided on the GPU: a few rays at their edges pass, or go a little further
            self.assertLess(float((np.isfinite(a) != np.isfinite(b)).mean()), 0.01, entry)
            self.assertLess(float(np.quantile(np.abs(a[both] - b[both]), 0.95)), 0.01, entry)

    def test_a_lidar_sees_what_collides_drawn_or_not(self):
        model = """<mujoco><worldbody>
          <geom type="box" size=".1 5 1" pos="4 0 0" group="3"/>
          <geom type="box" size=".1 5 1" pos="-4 0 0" rgba="1 0 0 0"/>
          <geom type="box" size="5 .1 1" pos="0 4 0"/>
          <geom type="box" size="5 .1 1" pos="0 -2 0" contype="0" conaffinity="0"/>
          <geom type="box" size="5 .1 1" pos="0 -4 0" group="4"/>
        </worldbody></mujoco>"""
        with tempfile.TemporaryDirectory() as folder:
            walls = Path(folder) / "walls.xml"
            walls.write_text(model, encoding="utf-8")
            for rays in (0, math.inf):
                b = self.start(gpu_rays=rays, objects={"walls": {"file": str(walls)}}, ground=False)
                x, y, _ = b.link_pose("r1", "lidar_link")[0]
                ranges = self.scan(b, samples=4, range_max=10.0)
                np.testing.assert_allclose(ranges, [3.9 + x, 3.9 + y, 3.9 - x, 3.9 - y], atol=1e-3, err_msg=str(rays))

    def test_a_livox_scan_goes_on_from_the_last_one(self):
        b = self.start(objects=self.OBJECTS)
        with tempfile.TemporaryDirectory() as cache:
            table = Path(cache) / "scan_mode" / "mid360.npy"
            table.parent.mkdir()
            angles = np.zeros((32, 2), dtype=np.float32)  # 16 rays at the wall ahead, then 16 to the left
            angles[16:, 0] = math.pi / 2
            np.save(table, angles)
            entry = {"kind": "lidar", "pattern": "mid360", "samples": 16, "range_max": 10.0}
            lidar = Lidar("lidar", entry, "r1", auto_fetch=False, cache_dir=cache)
        rng = np.random.default_rng(0)
        x = float(b.link_pose("r1", "lidar_link")[0][0])
        for expected in (2.9 - x, 1.7, 2.9 - x):
            np.testing.assert_allclose(b.lidar_ranges("r1", "lidar", lidar, rng), expected, atol=0.01)


class Pictures(MuJoCo):
    def test_a_depth_camera_measures_along_its_axis_and_a_camera_has_its_intrinsics(self):
        with tempfile.TemporaryDirectory() as folder:
            sensors = (
                "  range: { kind: depth, frame: cam_link, rate: 10, width: 64, height: 48 }\n"
                "  shifted: { kind: camera, frame: cam_link, rate: 10, width: 64, height: 48, "
                "intrinsics: { fx: 40, fy: 40, cx: 10, cy: 24 } }\n"
                "  cam_link: { kind: depth, rate: 10, width: 64, height: 48 }"
            )
            b = self.start(
                objects={"wall": {"box": [0.2, 40.0, 20.0], "position": [3.0, 0.0, 1.0]}},
                robots={"r1": {"robot_yaml": harness.robot(folder, sensors)}},
            )
        x = float(b.link_pose("r1", "cam_link")[0][0])
        for name in ("range", "cam_link"):  # which needs no frame, being named as the link
            depth = b.render_sensor("r1", name, b.instance("r1").sensor(name), 7)
            self.assertEqual((depth.data.shape, depth.data.dtype, depth.t_ns), ((48, 64), np.float32, 7))
            np.testing.assert_allclose(depth.data[10, [0, 32, 63]], 2.9 - x, atol=0.05)  # not along each ray
        m = b._model
        i = m.camera("r1/fw_cam__shifted").id
        self.assertEqual(m.cam_resolution[i].tolist(), [64, 48])
        pixels = m.cam_intrinsic[i].reshape(2, 2) / m.cam_sensorsize[i] * [64, 48]
        np.testing.assert_allclose(pixels, [[40, 40], [22, 0]], atol=1e-3)  # focal lengths; from the image's middle

    def test_without_opengl_it_says_so_and_does_not_try_again(self):
        """MuJoCo's own error is another with each of its OpenGLs, and with GLFW a second try ends the process."""
        b = self.start()
        look = {"position": [3, 0, 2], "look_at": [0, 0, 0], "fov": 60.0}
        with mock.patch.object(b._mj, "Renderer", side_effect=ImportError("Cannot initialize a EGL device")) as gl:
            for size in ((64, 48), (32, 24)):
                with self.assertRaisesRegex(CannotDraw, "MuJoCo cannot draw here .*Cannot initialize a EGL device"):
                    b.render_view(look, *size, 0)
            self.assertEqual(gl.call_count, 1)


class HeadlessGL(unittest.TestCase):
    """The offscreen OpenGL a machine without a display gets, when it has not been told one."""

    def choose(self, env: dict[str, str], *libraries: str):
        with (
            mock.patch.dict(os.environ, env, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
            mock.patch(
                "fw_world.backends.base.ctypes.util.find_library",
                side_effect=lambda n: f"lib{n}.so" if n in libraries else None,
            ),
        ):
            return configure_headless_gl("MUJOCO_GL"), os.environ.get("MUJOCO_GL")

    def test_egl_then_osmesa_unless_told_or_on_a_display(self):
        self.assertEqual(self.choose({}, "EGL", "OSMesa"), ("egl", "egl"))
        self.assertEqual(self.choose({}, "OSMesa"), ("osmesa", "osmesa"))
        self.assertEqual(self.choose({"MUJOCO_GL": "glfw"}, "EGL"), ("glfw", "glfw"))
        self.assertEqual(self.choose({"DISPLAY": ":0"}, "EGL"), (None, None))


if __name__ == "__main__":
    unittest.main()
