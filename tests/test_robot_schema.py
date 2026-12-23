"""robot.yaml: its checks (robot_schema.py), and the cases the extension's robot_yaml.ts runs too."""

import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import robot_schema  # noqa: E402
from fw_world.protocol import describe_instance  # noqa: E402
from fw_world.robot_schema import RobotError, check_robot, load_robot  # noqa: E402
from fw_world.world_schema import GEO_ORIGIN  # noqa: E402

ROVER = os.path.join(os.path.dirname(__file__), "..", "examples", "rover", "robot.yaml")
CONTRACT = os.path.join(os.path.dirname(__file__), "fixtures", "contract.yaml")


def robot(**over):
    doc = {
        "fw_robot": 1,
        "name": "rover",
        "model": "urdf/rover.urdf",
        "sensors": {"imu": {"kind": "imu", "frame": "imu_link", "rate": 200}},
        "actuators": {"wheels": {"kind": "joint_velocity", "joints": ["fl", "fr"]}},
        "truth": ["base_link"],
    }
    doc.update(over)
    return doc


class RobotYaml(unittest.TestCase):
    def test_example_rover_loads(self):
        r = load_robot(ROVER)
        self.assertEqual(r["name"], "rover")
        self.assertTrue(r["model"].endswith("urdf/rover.urdf"))
        self.assertIn("wheels", r["actuators"])

    def test_folder(self):
        """load_robot (the folder-level rules; robot_yaml.ts's loadRobotFolder has the same)."""
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "r"))
            yaml_path = os.path.join(d, "r", "robot.yaml")
            with self.assertRaisesRegex(RobotError, "No such file"):
                load_robot(yaml_path)
            with open(yaml_path, "w") as f:
                f.write("fw_robot: 1\nname: r\nmodel: m.urdf\n")
            with self.assertRaisesRegex(RobotError, "model m.urdf not found"):
                load_robot(yaml_path)
            open(os.path.join(d, "x.urdf"), "w").close()
            with open(yaml_path, "w") as f:
                f.write("fw_robot: 1\nname: r\nmodel: ../x.urdf\n")
            with self.assertRaisesRegex(RobotError, "outside the robot's folder"):
                load_robot(yaml_path)

    def test_not_yaml(self):
        with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as f:
            f.write("fw_robot: [1\n")
        try:
            with self.assertRaisesRegex(RobotError, "not YAML"):
                load_robot(f.name)
        finally:
            os.unlink(f.name)


HW = {
    "wheel_radius": {"value": 60, "unit": "mm", "doc": "wheel radius, to the tread"},
    "track": {"value": 0.34, "unit": "m"},
    "gains": {"value": [1, 2.5], "unit": "1"},
    "flipped": {"value": True},
    "motor": {"value": "maxon EC 45", "doc": "the part"},
}


class Contract(unittest.TestCase):
    """tests/fixtures/contract.yaml: the cases and constants the extension's robot_yaml.ts runs too."""

    @classmethod
    def setUpClass(cls):
        import yaml

        with open(CONTRACT) as f:
            cls.c = yaml.safe_load(f)

    def test_tables(self):
        t = self.c["tables"]
        self.assertEqual(robot_schema.FW_ROBOT, t["fw_robot"])
        self.assertEqual(list(robot_schema.FW_ROBOT_SUPPORTED), t["fw_robot_supported"])
        self.assertEqual(robot_schema.NAME.pattern, t["name"])
        self.assertEqual((robot_schema.ROBOT_NAME_RULE, robot_schema.NAME_RULE), (t["robot_name_rule"], t["name_rule"]))
        self.assertEqual(robot_schema.ROBOTS_ROOT, t["robots_root"])
        self.assertEqual(list(robot_schema.SENSORS), t["sensor_kinds"])
        self.assertEqual(list(robot_schema.ACTUATORS), t["actuator_kinds"])
        self.assertEqual(list(robot_schema.MODEL_SUFFIXES), t["model_suffixes"])
        self.assertEqual(list(robot_schema.LIDAR_RANGES), t["lidar_patterns"])
        self.assertEqual(list(robot_schema.LIVOX_PATTERNS), t["livox_patterns"])
        self.assertEqual(list(robot_schema.HEIGHT_ALIGN_MODES), t["height_align_modes"])
        self.assertEqual(list(robot_schema.CAMERA_PRESETS), t["camera_presets"])
        self.assertEqual(list(robot_schema.CAMERA_DLSS_MODES), t["camera_dlss_modes"])
        self.assertEqual(list(robot_schema.CAMERA_DISTORTIONS), t["camera_distortion_models"])
        self.assertEqual(list(robot_schema.UNITS), t["units"])
        self.assertEqual(robot_schema.HW_NAME.pattern, t["hardware_name"])
        g = t["geo_origin"]
        self.assertEqual(GEO_ORIGIN, (g["lat"], g["lon"], g["alt"]))

    def test_cases(self):
        for case in self.c["cases"]:
            with self.subTest(case["case"]):
                doc = case["doc"] if "doc" in case else {**self.c["base"], **(case.get("robot") or {})}
                for key in case.get("drop", []):
                    del doc[key]
                if "error" in case:
                    with self.assertRaises(RobotError) as e:
                        check_robot(doc)
                    self.assertIn(case["error"], str(e.exception))
                    continue
                r = check_robot(doc)
                want = case.get("expect") or {}
                got = {
                    "name": r["name"],
                    "sensors": list(r["sensors"]),
                    "actuators": list(r["actuators"]),
                    "truth": r["truth"],
                    "hardware": r["hardware"],
                    "warnings": r["warnings"],
                }
                self.assertEqual({k: got[k] for k in want}, want)


class Hardware(unittest.TestCase):
    """robot.yaml's hardware: and the robot's folder under the robots root."""

    def test_entries_are_forwarded_as_written(self):
        r = check_robot(robot(hardware=HW))
        self.assertIsInstance(r["hardware"]["wheel_radius"]["value"], int)  # as YAML parsed it
        self.assertNotIn("doc", r["hardware"]["track"])

    def test_example_rover_has_its_hardware(self):
        hw = load_robot(ROVER)["hardware"]
        self.assertEqual(
            {n: (e["value"], e["unit"]) for n, e in hw.items()},
            {"wheel_radius": (60, "mm"), "track": (0.34, "m"), "max_wheel": (30, "rad/s")},
        )

    def test_robots_root(self):
        import yaml

        with tempfile.TemporaryDirectory() as root, mock.patch.object(robot_schema, "ROBOTS_ROOT", root):
            for folder in ("rover", "other"):
                os.makedirs(os.path.join(root, folder, "urdf"))
                open(os.path.join(root, folder, "urdf", "rover.urdf"), "w").close()
                with open(os.path.join(root, folder, "robot.yaml"), "w") as f:
                    yaml.safe_dump(robot(hardware=HW), f)
            d = describe_instance("r1", load_robot(os.path.join(root, "rover", "robot.yaml")), [], [], [])
            self.assertEqual((d["robot_dir"], d["hardware"]), (os.path.join(root, "rover"), HW))
            with self.assertRaisesRegex(RobotError, "rename the folder to rover, or the robot to other"):
                load_robot(os.path.join(root, "other", "robot.yaml"))
        d = describe_instance("r1", check_robot(robot(), "/tmp/elsewhere/rover/robot.yaml"), [], [], [])
        self.assertNotIn("robot_dir", d)  # not from the robots root: no path shared with fw
        self.assertNotIn("hardware", d)  # no section: absent


class Gps(unittest.TestCase):
    def gps(self, **e):
        return check_robot(robot(sensors={"gps": {"kind": "gps", "frame": "gps_link", **e}}))["sensors"]["gps"]

    def test_entry(self):
        self.assertEqual(
            robot_schema.gps_noise(self.gps(rate=5, noise={"horizontal": 0.5, "vertical": 1.0})), (0.5, 1.0)
        )
        self.assertEqual(robot_schema.gps_noise(self.gps(rate=5)), (0.0, 0.0))
        self.assertEqual(robot_schema.sensor_type({"kind": "gps"}), "sensor_msgs/msg/NavSatFix")
        self.assertEqual(load_robot(ROVER)["sensors"]["gps"]["rate"], 5)


class Camera(unittest.TestCase):
    def test_distortion_and_dlss(self):
        self.assertEqual(robot_schema.camera_distortion({"kind": "camera"}), ("plumb_bob", [0.0] * 5))
        self.assertEqual(
            robot_schema.camera_distortion({"kind": "camera", "distortion": {"d": [-0.2, 0.05, 0.0, 0.0]}}),
            ("plumb_bob", [-0.2, 0.05, 0.0, 0.0, 0.0]),
        )
        self.assertEqual(
            robot_schema.camera_distortion(
                {"kind": "camera", "distortion": {"model": "EQUIDISTANT", "d": [1, 2, 3, 4]}}
            ),
            ("equidistant", [1.0, 2.0, 3.0, 4.0]),
        )
        self.assertIsNone(robot_schema.camera_dlss({"kind": "camera"}))
        self.assertEqual(robot_schema.camera_dlss({"kind": "camera", "dlss": "Auto"}), "auto")


if __name__ == "__main__":
    unittest.main()
