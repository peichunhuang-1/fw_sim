"""world.yaml v2's shapes and groups (world_schema.object_spec, flatten_objects) and the asset cache."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "world"))

from fw_world import world_schema  # noqa: E402
from fw_world.backends.base import flatten_objects  # noqa: E402
from fw_world.backends.mock import MockBackend  # noqa: E402
from fw_world.core.asset_cache import content_hash, prepare_genesis_asset, prepare_mujoco_asset  # noqa: E402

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
        w = world_schema.world_spec(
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
            "table": world_schema.object_spec(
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
            world_schema.world_spec(
                {
                    "fw_world": 2,
                    "name": "mock_v2",
                    "objects": {
                        "cyl": {
                            "cylinder": {"radius": 0.4, "height": 1.2},
                            "position": [1, 0, 0.6],
                            "color": [1, 0, 0],
                        },
                        "sph": {"sphere": {"radius": 0.3}, "position": [-1, 1, 0.3], "color": [0, 1, 0]},
                        "grp": {
                            "position": [0, -2, 0],
                            "group": {"a": {"box": [0.5, 0.5, 0.5], "position": [0.5, 0, 0.25]}},
                        },
                    },
                    "robots": {},
                }
            )
        )
        frame = backend.render_view({"position": [0, 0, 5], "look_at": [0, 0, 0], "fov": 70}, 160, 120, 0)
        self.assertEqual(frame.rgb.shape, (120, 160, 3))
        # Red cylinder pixel should be present in rendered image
        self.assertTrue(bool(np.any((frame.rgb[:, :, 0] > 200) & (frame.rgb[:, :, 1] < 20))))


if __name__ == "__main__":
    unittest.main()
