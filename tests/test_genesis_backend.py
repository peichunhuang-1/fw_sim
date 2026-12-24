"""What GenesisBackend asks of Genesis for each object and robot, without Genesis: `gs` only writes down the calls. How
it behaves is checked on the real engine: backend_contract.py, run by check_genesis.sh in the Genesis image."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from types import SimpleNamespace
from typing import Any

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from fw_world import world_schema
from fw_world.backends.base import flatten_objects
from fw_world.backends.genesis.backend import GenesisBackend, _rgb


class Calls:
    """Any attribute is a function that returns its own name and arguments."""

    def __getattr__(self, name: str) -> Any:
        return lambda **kwargs: (name, SimpleNamespace(**kwargs))


GS = SimpleNamespace(morphs=Calls(), surfaces=Calls())


class Objects(unittest.TestCase):
    def morph(self, **spec) -> tuple[str, Any]:
        spec = {"position": [1.0, 2.0, 3.0], **spec}
        ((_, leaf),) = flatten_objects({"o": world_schema.object_spec("o", spec)})
        return GenesisBackend()._object_morph(GS, leaf)

    def test_shapes(self):
        kind, m = self.morph(box=[1.0, 2.0, 3.0], scale=[1, 1, 2], yaw=180)
        self.assertEqual((kind, m.size, m.pos, m.fixed), ("Box", (1.0, 2.0, 6.0), (1.0, 2.0, 3.0), True))
        np.testing.assert_allclose(np.abs(m.quat), [0, 0, 0, 1], atol=1e-9)  # (w, x, y, z)
        kind, m = self.morph(cylinder=[0.5, 2.0], static=False)
        self.assertEqual((kind, m.radius, m.height, m.fixed), ("Cylinder", 0.5, 2.0, False))
        kind, m = self.morph(sphere=0.5, collision="none")
        self.assertEqual((kind, m.radius, m.collision), ("Sphere", 0.5, False))
        self.assertEqual(self.morph(plane=[2.0, 2.0])[0], "Plane")

    def test_model_files(self):
        with tempfile.TemporaryDirectory() as folder:
            for name, expected in (("chair.glb", "Mesh"), ("arm.urdf", "URDF")):
                path = os.path.join(folder, name)
                with open(path, "w") as f:
                    f.write("<x/>")
                kind, m = self.morph(file=path, scale=[2, 2, 2])
                self.assertEqual((kind, m.file, np.mean(m.scale)), (expected, path, 2.0))
            mesh = os.path.join(folder, "chair.glb")
            self.assertTrue(self.morph(file=mesh)[1].convexify)
            self.assertFalse(self.morph(file=mesh, collision="trimesh")[1].convexify)
            with self.assertRaises(FileNotFoundError):
                self.morph(file=os.path.join(folder, "gone.glb"))

    def test_colours(self):
        _, red = GenesisBackend._object_surface(GS, {"box": [1, 1, 1], "color": [1.0, 0.0, 0.0]})
        self.assertEqual(vars(red), {"color": (1.0, 0.0, 0.0)})
        _, glass = GenesisBackend._object_surface(GS, {"box": [1, 1, 1], "color": [1.0, 1.0, 1.0, 0.5]})
        self.assertEqual(glass.opacity, 0.5)
        self.assertIsNone(GenesisBackend._object_surface(GS, {"file": "chair.glb"}), "the model's own")


class Robots(unittest.TestCase):
    def test_the_links_somebody_asks_for_are_not_merged_away(self):
        with tempfile.TemporaryDirectory() as folder:
            sensors = "  imu: { kind: imu, frame: imu_link }\n  odom: { kind: odometry }"
            path = harness.robot(folder, sensors, truth="[base_link]")
            views = {
                "ride": {"follow": "r1", "link": "cam_link"},
                "other": {"follow": "r2", "link": "elsewhere"},
                "base": {"follow": "r1"},
            }
            b = GenesisBackend(gs_module=GS)
            b._world = harness.world(robots={"r1": {"robot_yaml": path, "position": [0, 0, 1]}}, views=views)
            inst = b.new_instance(path, ns="r1", position=[0.0, 0.0, 1.0])
        kind, m = b._robot_morph(GS, inst)
        self.assertEqual((kind, m.fixed, m.pos), ("URDF", False, (0.0, 0.0, 1.0)))
        self.assertEqual(m.links_to_keep, ["base_link", "cam_link", "imu_link", "odom"], "odom: if it is a link")


class Pictures(unittest.TestCase):
    def test_a_float_rgba_batch_on_the_gpu_becomes_bytes(self):
        class Tensor:
            """As torch's on a GPU: numpy cannot read it where it is."""

            def __init__(self, a):
                self.a = a

            def detach(self):
                return self

            def cpu(self):
                return self

            def numpy(self):
                return self.a

            def __array__(self, *_args, **_kwargs):
                raise TypeError("can't convert cuda:0 device type tensor to numpy")

        rgb = _rgb(Tensor(np.full((1, 48, 64, 4), (0.5, 0.25, 1.0, 1.0), dtype=np.float32)))
        self.assertEqual((rgb.shape, rgb.dtype), ((48, 64, 3), np.uint8))
        self.assertEqual(rgb[0, 0].tolist(), [127, 63, 255])
        already = np.zeros((2, 2, 3), dtype=np.uint8)
        np.testing.assert_array_equal(_rgb(already), already)


if __name__ == "__main__":
    unittest.main()
