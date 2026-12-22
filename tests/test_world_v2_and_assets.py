"""Tests for world.yaml v2 shapes, on-demand asset cache, group flattening, and multi-shape backends."""

from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "world"))

from fw_world import protocol  # noqa: E402
from fw_world.backends.base import flatten_objects  # noqa: E402
from fw_world.backends.genesis import GenesisBackend  # noqa: E402
from fw_world.backends.mock import MockBackend  # noqa: E402
from fw_world.backends.mujoco import MuJoCoBackend  # noqa: E402
from fw_world.core.asset_cache import content_hash, prepare_genesis_asset, prepare_mujoco_asset  # noqa: E402

HAS_MUJOCO = importlib.util.find_spec("mujoco") is not None

UNIT_CUBE_OBJ = """# 1x1x1 cube centered at origin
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


class WorldV2ProtocolAndCacheTests(unittest.TestCase):
    def test_world_spec_v2_shapes_and_groups(self) -> None:
        w = protocol.world_spec(
            {
                "fw_world": 2,
                "name": "v2_scene",
                "objects": {
                    "pillar": {
                        "cylinder": {"radius": 0.2, "height": 2.0},
                        "position": [1, 0, 1],
                        "color": [0.8, 0.2, 0.2],
                    },
                    "ball": {"sphere": 0.3, "position": [0, 2, 0.3], "static": False, "mass": 1.2},
                    "pad": {"plane": [3.0, 2.0], "position": [0, -3, 0.05]},
                    "mesh": {
                        "file": "/tmp/crate.obj",
                        "position": [-2, 0, 0.5],
                        "scale": [1, 1, 2],
                        "collision": "coacd",
                    },
                    "table": {
                        "position": [2.0, 0.0, 0.0],
                        "yaw": 90.0,
                        "group": {
                            "top": {"box": [1.0, 0.5, 0.05], "position": [0.0, 0.0, 0.75]},
                            "leg": {"cylinder": [0.04, 0.75], "position": [0.4, 0.0, 0.375]},
                        },
                    },
                },
            }
        )
        self.assertEqual(w["objects"]["pillar"]["cylinder"], {"radius": 0.2, "height": 2.0})
        self.assertEqual(w["objects"]["ball"]["sphere"], {"radius": 0.3})
        self.assertEqual(w["objects"]["ball"]["static"], False)
        self.assertEqual(w["objects"]["table"]["group"]["leg"]["cylinder"], {"radius": 0.04, "height": 0.75})

    def test_flatten_objects_transforms_group_children(self) -> None:
        objs = {
            "table": protocol.object_spec(
                "table",
                {
                    "position": [2.0, 0.0, 0.0],
                    "yaw": 90.0,
                    "group": {
                        "marker": {"box": [0.1, 0.1, 0.1], "position": [1.0, 0.0, 0.5]},
                    },
                },
            )
        }
        flat = dict(flatten_objects(objs))
        self.assertIn("table/marker", flat)
        pos = flat["table/marker"]["position"]
        # [1, 0, 0.5] rotated +90 deg about Z is [0, 1, 0.5], plus [2, 0, 0] -> [2, 1, 0.5]
        self.assertAlmostEqual(pos[0], 2.0, places=5)
        self.assertAlmostEqual(pos[1], 1.0, places=5)
        self.assertAlmostEqual(pos[2], 0.5, places=5)

    def test_asset_cache_native_formats_and_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            obj = Path(tmp) / "cube.obj"
            obj.write_text(UNIT_CUBE_OBJ, encoding="utf-8")
            glb = Path(tmp) / "chair.glb"
            glb.write_bytes(b"glTF-dummy")
            xml = Path(tmp) / "prop.xml"
            xml.write_text("<mujoco/>", encoding="utf-8")

            self.assertEqual(len(content_hash(obj)), 16)
            m_obj = prepare_mujoco_asset(str(obj), cache_root=Path(tmp) / "cache", collision="convex_hull")
            self.assertEqual(m_obj["kind"], "mesh")
            m_xml = prepare_mujoco_asset(str(xml))
            self.assertEqual(m_xml["kind"], "mjcf")

            g_glb = prepare_genesis_asset(str(glb))
            self.assertEqual(g_glb["kind"], "mesh")
            g_xml = prepare_genesis_asset(str(xml))
            self.assertEqual(g_xml["kind"], "mjcf")

            with self.assertRaises(FileNotFoundError):
                prepare_mujoco_asset(str(Path(tmp) / "missing.obj"))

    def test_mock_backend_v2_shapes_and_render(self) -> None:
        backend = MockBackend()
        backend.startup(
            {
                "fw_world": 2,
                "name": "mock_v2",
                "objects": {
                    "cyl": {"cylinder": {"radius": 0.4, "height": 1.2}, "position": [1, 0, 0.6], "color": [1, 0, 0]},
                    "sph": {"sphere": {"radius": 0.3}, "position": [-1, 1, 0.3], "color": [0, 1, 0]},
                    "grp": {
                        "position": [0, -2, 0],
                        "group": {"a": {"box": [0.5, 0.5, 0.5], "position": [0.5, 0, 0.25]}},
                    },
                },
                "robots": {},
            }
        )
        frame = backend.render_view({"position": [0, 0, 5], "look_at": [0, 0, 0], "fov": 70}, 160, 120, 0)
        self.assertEqual(frame.rgb.shape, (120, 160, 3))
        # Red cylinder pixel should be present in rendered image
        self.assertTrue(bool(np.any((frame.rgb[:, :, 0] > 200) & (frame.rgb[:, :, 1] < 20))))

    def test_genesis_backend_v2_morphs(self) -> None:
        recorded: list[tuple[str, dict[str, object]]] = []

        class FakeScene:
            def __init__(self, **_kw: object) -> None:
                pass

            def add_entity(self, morph: object) -> object:
                recorded.append(morph)  # type: ignore[arg-type]
                return SimpleNamespace(get_pos=lambda: [0, 0, 0], get_quat=lambda: [1, 0, 0, 0])

            def build(self) -> None:
                pass

        fake_gs = SimpleNamespace(
            cpu="cpu",
            init=lambda **_kw: None,
            options=SimpleNamespace(SimOptions=lambda **kw: kw),
            renderers=SimpleNamespace(Rasterizer=lambda: "rast"),
            morphs=SimpleNamespace(
                Plane=lambda **kw: ("Plane", kw),
                Box=lambda **kw: ("Box", kw),
                Cylinder=lambda **kw: ("Cylinder", kw),
                Sphere=lambda **kw: ("Sphere", kw),
                Mesh=lambda **kw: ("Mesh", kw),
            ),
            Scene=FakeScene,
        )
        with tempfile.TemporaryDirectory() as tmp:
            obj = Path(tmp) / "crate.obj"
            obj.write_text(UNIT_CUBE_OBJ, encoding="utf-8")
            backend = GenesisBackend(device="cpu", gs_module=fake_gs)
            backend.startup(
                {
                    "fw_world": 2,
                    "name": "gs_v2",
                    "ground": True,
                    "objects": {
                        "c1": {"cylinder": {"radius": 0.2, "height": 1.0}, "position": [1, 0, 0.5]},
                        "s1": {"sphere": {"radius": 0.3}, "position": [0, 1, 0.3], "static": False},
                        "m1": {"file": str(obj), "position": [2, 0, 0.5], "collision": "coacd"},
                        "g1": {
                            "position": [0, 2, 0],
                            "group": {"child": {"box": [0.5, 0.5, 0.5], "position": [0, 0, 0.25]}},
                        },
                    },
                    "robots": {},
                }
            )
            kinds = [k for k, _ in recorded]
            self.assertEqual(kinds, ["Plane", "Cylinder", "Sphere", "Mesh", "Box"])
            mesh_kw = dict(recorded[3][1])
            self.assertEqual(mesh_kw["convexify"], True)
            sphere_kw = dict(recorded[2][1])
            self.assertEqual(sphere_kw["fixed"], False)
            state = backend.export_state(0)
            self.assertIn("g1/child", state.objects)

    @unittest.skipUnless(HAS_MUJOCO, "mujoco not installed")
    def test_mujoco_real_v2_shapes_group_and_obj_mesh_physics_and_lidar(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            obj = Path(tmp) / "cube.obj"
            obj.write_text(UNIT_CUBE_OBJ, encoding="utf-8")

            backend = MuJoCoBackend()
            try:
                backend.startup(
                    {
                        "fw_world": 2,
                        "name": "mj_v2",
                        "physics_dt": 0.002,
                        "ground": True,
                        "objects": {
                            "pillar": {"cylinder": {"radius": 0.3, "height": 2.0}, "position": [0.0, 3.0, 1.0]},
                            "ball": {
                                "sphere": {"radius": 0.2},
                                "position": [0.0, -3.0, 1.0],
                                "static": False,
                                "mass": 1.0,
                            },
                            "crate": {"file": str(obj), "position": [3.0, 0.0, 0.5], "collision": "convex_hull"},
                            "table": {
                                "position": [-3.0, 0.0, 0.0],
                                "yaw": 0.0,
                                "group": {
                                    "top": {"box": [1.0, 0.6, 0.05], "position": [0.0, 0.0, 0.75]},
                                    "leg": {
                                        "cylinder": {"radius": 0.04, "height": 0.75},
                                        "position": [0.4, 0.0, 0.375],
                                    },
                                },
                            },
                        },
                        "robots": {},
                    }
                )
                # Step physics: dynamic ball should fall under gravity!
                s0 = backend.export_state(0)
                z0 = s0.objects["ball"].position[2]
                for _ in range(50):
                    backend.step(0.002)
                s1 = backend.export_state(100_000_000)
                z1 = s1.objects["ball"].position[2]
                self.assertLess(z1, z0 - 0.02, f"dynamic sphere should fall under gravity (z0={z0}, z1={z1})")

                # Cast LiDAR rays from origin at z=0.5 toward +X (OBJ cube at x=3, half-width 0.5 -> hit at 2.5m)
                # and toward +Y (cylinder at y=3, radius 0.3 -> hit at 2.7m)
                dirs = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float64)
                dists = backend.cast_lidar([0.0, 0.0, 0.5], dirs)
                self.assertAlmostEqual(float(dists[0]), 2.5, delta=0.05)
                self.assertAlmostEqual(float(dists[1]), 2.7, delta=0.05)

                # Move group in-place and verify root moves cleanly
                backend.update_object_pose("table", [-4.0, 1.0, 0.0], yaw=45.0)
                s2 = backend.export_state(200_000_000)
                self.assertAlmostEqual(s2.objects["table"].position[0], -4.0, places=4)
                self.assertAlmostEqual(s2.objects["table"].position[1], 1.0, places=4)
            finally:
                backend.shutdown()


if __name__ == "__main__":
    unittest.main()
