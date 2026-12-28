"""The world the extension sends (world_schema.py): its defaults, and what is refused."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world.world_schema import GEO_ORIGIN, check_geo_origin, world_spec


class World(unittest.TestCase):
    def test_defaults(self):
        w = world_spec({"fw_world": 1})
        self.assertEqual(
            (w["name"], w["physics_dt"], w["geo_origin"], w["ground"], w["light"]),
            ("fw_sim", 0.002, GEO_ORIGIN, True, 1000.0),
        )
        self.assertEqual((w["objects"], w["robots"]), ({}, {}))

    def test_a_world(self):
        w = world_spec(
            {
                "fw_world": 1,
                "name": "yard",
                "physics_dt": 0.001,
                "geo_origin": {"lat": 25.0, "lon": 121.5, "alt": 10},
                "ground": False,
                "light": 300,
                "objects": {"wall": {"box": [0.2, 4, 2], "position": [3, 0, 1]}},
                "robots": {"r1": {"robot_yaml": "/robots/rover/robot.yaml", "position": [0, 1, 0], "yaw": 90}},
            }
        )
        self.assertEqual(w["geo_origin"], (25.0, 121.5, 10.0))
        self.assertEqual(w["objects"]["wall"], {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0]})
        self.assertEqual(
            w["robots"]["r1"], {"robot_yaml": "/robots/rover/robot.yaml", "position": [0.0, 1.0, 0.0], "yaw": 90.0}
        )
        self.assertFalse(w["ground"])

    def test_refused(self):
        for d, says in (
            ({}, "fw_world"),
            ({"fw_world": 3}, "fw_world"),
            ({"fw_world": 1, "physics_dt": 0}, "physics_dt"),
            ({"fw_world": 1, "objects": {"Wall": {"box": [1, 1, 1]}}}, "objects"),
            ({"fw_world": 1, "objects": {"wall": {"box": [1, 0, 1]}}}, "above 0"),
            ({"fw_world": 1, "objects": {"cup": {"box": [1, 1, 1], "parent": "table"}}}, "there is no table"),
            ({"fw_world": 1, "robots": {"r1": {"position": [0, 0, 0]}}}, "robot_yaml"),
            ({"fw_world": 1, "geo_origin": {"lat": 91}}, "geo origin"),
        ):
            with self.assertRaises(ValueError) as c:
                world_spec(d)
            self.assertIn(says, str(c.exception), d)

    def test_geo_origin(self):
        self.assertEqual(check_geo_origin(1, 2, 3), (1.0, 2.0, 3.0))
        for bad in ((91, 0, 0), (0, -181, 0), (0, 0, float("nan"))):
            with self.assertRaises(ValueError):
                check_geo_origin(*bad)


if __name__ == "__main__":
    unittest.main()
