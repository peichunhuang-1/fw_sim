"""Unit tests for world/fw_world/protocol.py (no Isaac, no ROS).

python3 -m unittest discover -s tests
"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import protocol as p  # noqa: E402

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
        r = p.load_robot(ROVER)
        self.assertEqual(r["name"], "rover")
        self.assertTrue(r["model"].endswith("urdf/rover.urdf"))
        self.assertIn("wheels", r["actuators"])

    def test_folder(self):
        """load_robot (the folder-level rules; robot_yaml.ts's loadRobotFolder has the same)."""
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "r"))
            yaml_path = os.path.join(d, "r", "robot.yaml")
            with self.assertRaisesRegex(p.RobotError, "No such file"):
                p.load_robot(yaml_path)
            with open(yaml_path, "w") as f:
                f.write("fw_robot: 1\nname: r\nmodel: m.urdf\n")
            with self.assertRaisesRegex(p.RobotError, "model m.urdf not found"):
                p.load_robot(yaml_path)
            open(os.path.join(d, "x.urdf"), "w").close()
            with open(yaml_path, "w") as f:
                f.write("fw_robot: 1\nname: r\nmodel: ../x.urdf\n")
            with self.assertRaisesRegex(p.RobotError, "outside the robot's folder"):
                p.load_robot(yaml_path)

    def test_not_yaml(self):
        with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as f:
            f.write("fw_robot: [1\n")
        try:
            with self.assertRaisesRegex(p.RobotError, "not YAML"):
                p.load_robot(f.name)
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
        self.assertEqual(p.FW_ROBOT, t["fw_robot"])
        self.assertEqual(list(p.FW_ROBOT_SUPPORTED), t["fw_robot_supported"])
        self.assertEqual(p.NAME.pattern, t["name"])
        self.assertEqual((p.ROBOT_NAME_RULE, p.NAME_RULE), (t["robot_name_rule"], t["name_rule"]))
        self.assertEqual(p.ROBOTS_ROOT, t["robots_root"])
        self.assertEqual(list(p.SENSOR_TYPES), t["sensor_kinds"])
        self.assertEqual(list(p.ACTUATOR_TYPES), t["actuator_kinds"])
        self.assertEqual(list(p.MODEL_SUFFIXES), t["model_suffixes"])
        self.assertEqual(list(p.LIDAR_PATTERNS), t["lidar_patterns"])
        self.assertEqual(list(p.LIVOX_PATTERNS), t["livox_patterns"])
        self.assertEqual(list(p.HEIGHT_ALIGN_MODES), t["height_align_modes"])
        self.assertEqual(list(p.CAMERA_PRESETS), t["camera_presets"])
        self.assertEqual(list(p.CAMERA_DLSS_MODES), t["camera_dlss_modes"])
        self.assertEqual(list(p.CAMERA_DISTORTION_MODELS), t["camera_distortion_models"])
        self.assertEqual(list(p.UNITS), t["units"])
        self.assertEqual(p.HW_NAME.pattern, t["hardware_name"])
        g = t["geo_origin"]
        self.assertEqual(p.GEO_ORIGIN, (g["lat"], g["lon"], g["alt"]))

    def test_cases(self):
        for case in self.c["cases"]:
            with self.subTest(case["case"]):
                doc = case["doc"] if "doc" in case else {**self.c["base"], **(case.get("robot") or {})}
                for key in case.get("drop", []):
                    del doc[key]
                if "error" in case:
                    with self.assertRaises(p.RobotError) as e:
                        p.check_robot(doc)
                    self.assertIn(case["error"], str(e.exception))
                    continue
                r = p.check_robot(doc)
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
    """D10: robot.yaml's hardware: and the robot's folder under the robots root."""

    def test_entries_are_forwarded_as_written(self):
        r = p.check_robot(robot(hardware=HW))
        self.assertIsInstance(r["hardware"]["wheel_radius"]["value"], int)  # as YAML parsed it
        self.assertNotIn("doc", r["hardware"]["track"])

    def test_example_rover_has_its_hardware(self):
        hw = p.load_robot(ROVER)["hardware"]
        self.assertEqual(
            {n: (e["value"], e["unit"]) for n, e in hw.items()},
            {"wheel_radius": (60, "mm"), "track": (0.34, "m"), "max_wheel": (30, "rad/s")},
        )

    def test_robots_root(self):
        import yaml

        old = p.ROBOTS_ROOT
        with tempfile.TemporaryDirectory() as root:
            p.ROBOTS_ROOT = root
            try:
                for folder in ("rover", "other"):
                    os.makedirs(os.path.join(root, folder, "urdf"))
                    open(os.path.join(root, folder, "urdf", "rover.urdf"), "w").close()
                    with open(os.path.join(root, folder, "robot.yaml"), "w") as f:
                        yaml.safe_dump(robot(hardware=HW), f)
                r = p.load_robot(os.path.join(root, "rover", "robot.yaml"))
                d = p.describe_instance("r1", r, [], [], [])
                self.assertEqual((d["robot_dir"], d["hardware"]), (os.path.join(root, "rover"), HW))
                with self.assertRaisesRegex(p.RobotError, "rename the folder to rover, or the robot to other"):
                    p.load_robot(os.path.join(root, "other", "robot.yaml"))
            finally:
                p.ROBOTS_ROOT = old
        d = p.describe_instance("r1", p.check_robot(robot(), "/tmp/elsewhere/rover/robot.yaml"), [], [], [])
        self.assertNotIn("robot_dir", d)  # not from the robots root: no path shared with fw
        self.assertNotIn("hardware", d)  # no section: absent


class Gps(unittest.TestCase):
    def gps(self, **e):
        return p.check_robot(robot(sensors={"gps": {"kind": "gps", "frame": "gps_link", **e}}))["sensors"]["gps"]

    def test_entry(self):
        self.assertEqual(p.gps_noise(self.gps(rate=5, noise={"horizontal": 0.5, "vertical": 1.0})), (0.5, 1.0))
        self.assertEqual(p.gps_noise(self.gps(rate=5)), (0.0, 0.0))
        self.assertEqual(p.sensor_type({"kind": "gps"}), "sensor_msgs/msg/NavSatFix")
        self.assertEqual(p.load_robot(ROVER)["sensors"]["gps"]["rate"], 5)

    def test_origin_and_formula(self):
        from fw_world import kinematics as km

        o = (47.3977, 8.5456, 488.0)
        self.assertEqual(km.navsat((0, 0, 0), o), o)
        lat, lon, alt = km.navsat((100.0, 200.0, 3.0), o)  # 100 m east, 200 m north, 3 m up
        R = 6378137.0
        self.assertAlmostEqual((lat - o[0]) * 3.141592653589793 / 180 * R, 200.0, places=6)  # fw inverts it exactly
        self.assertAlmostEqual(
            (lon - o[1]) * 3.141592653589793 / 180 * R * __import__("math").cos(o[0] * 3.141592653589793 / 180),
            100.0,
            places=6,
        )
        self.assertAlmostEqual(alt, 491.0)
        self.assertEqual(p.check_geo_origin(1, 2, 3), (1.0, 2.0, 3.0))
        for bad in ((91, 0, 0), (0, -181, 0), (0, 0, float("nan"))):
            with self.assertRaises(ValueError):
                p.check_geo_origin(*bad)
        m = p.world_message("w", "realtime", 0.002, 0, [], (1.0, 2.0, 3.0))
        self.assertEqual(m["geo_origin"], {"lat": 1.0, "lon": 2.0, "alt": 3.0})


class Messages(unittest.TestCase):
    def test_describe_lists_only_what_was_built(self):
        r = p.check_robot(robot(sensors={"imu": {"kind": "imu", "rate": 200}, "scan": {"kind": "lidar", "scan": True}}))
        d = p.describe_instance("r1", r, ["imu", "scan"], ["wheels"], ["base_link"])
        self.assertEqual(
            d["sensors"]["imu"], {"kind": "imu", "topic": "/r1/imu", "type": "sensor_msgs/msg/Imu", "rate": 200}
        )
        self.assertEqual(d["sensors"]["scan"]["type"], "sensor_msgs/msg/LaserScan")
        self.assertEqual(d["actuators"]["wheels"]["topic"], "/r1/wheels/cmd")
        self.assertEqual(d["truth"], {"base_link": "/r1/truth/base_link"})
        self.assertTrue(d["robot_yaml"].endswith("robot.yaml"))  # where the instance came from
        self.assertEqual(p.describe_instance("r1", r, ["imu"], [], [])["sensors"].keys(), {"imu"})

    def test_describe_keeps_the_version_of_the_file(self):
        """A robot of version 1 is one an older fw, which reads only that, still drives."""
        for version in p.FW_ROBOT_SUPPORTED:
            r = p.check_robot(robot(fw_robot=version, sensors={"pad": {"kind": "gamepad"}, "imu": {"kind": "imu"}}))
            d = p.describe_instance("r1", r, r["sensors"], [], [])
            self.assertEqual((d["fw_robot"], list(d["sensors"])), (version, ["imu"]))

    def test_world_message(self):
        m = p.world_message("w", "realtime", 0.002, 0, [])
        self.assertEqual((m["proto"], m["op"], m["ros_distro"]), (1, "world", "humble"))
        self.assertEqual(m["proto_minor"], 2)

    def test_parse_and_hello(self):
        self.assertIsNone(p.parse("nope")[0])
        self.assertIn("proto 2", p.parse('{"proto": 2, "op": "hello"}')[1])
        m, _ = p.parse('{"proto": 1, "op": "hello", "ros_distro": "jazzy", "mode": "lockstep", "ns": "r9"}')
        probs = p.hello_problems(m, "realtime", {"r1"})
        self.assertEqual(len(probs), 3)
        self.assertIn("there are: r1", probs[2])
        ok, _ = p.parse('{"proto": 1, "op": "hello", "ros_distro": "humble", "mode": "realtime", "ns": "r1"}')
        self.assertEqual(p.hello_problems(ok, "realtime", {"r1"}), [])


class Rates(unittest.TestCase):
    def count(self, rate, steps, dt=0.002):
        return sum(p.due(rate, k, dt) for k in range(1, steps + 1))

    def test_rates_keep_their_average(self):
        self.assertEqual(self.count(200, 500), 200)  # divides the step
        self.assertEqual(self.count(30, 500), 30)  # does not
        self.assertEqual(self.count(None, 500), 500)  # every physics step
        self.assertTrue(p.due(10, 0, 0.002))  # step 0 publishes everything

    def test_cameras_on_a_shared_grid(self):
        dt, steps = 0.002, 5000  # 10 s
        grid = p.render_grid([10, 15], dt)
        self.assertEqual(grid, 15)

        def on(r):
            return [k for k in range(1, steps + 1) if p.due_on_grid(r, k, dt, grid)]

        ten, fifteen = on(10), on(15)
        self.assertEqual(len(ten), 100)  # each keeps its stated rate
        self.assertEqual(len(fifteen), 150)
        self.assertTrue(set(ten) <= set(fifteen))  # only on grid steps: 150 renders, not 200
        self.assertEqual(len(set(ten) | set(fifteen)), 150)
        self.assertEqual(fifteen, [k for k in range(1, steps + 1) if p.due(15, k, dt)])  # the grid camera as before
        self.assertEqual(len(on(7)), 70)
        self.assertEqual(p.render_grid([], dt), None)
        self.assertEqual(p.render_grid([None, 10], dt), 500)
        self.assertEqual(
            [k for k in range(1, 200) if p.due_on_grid(10, k, dt, None)], [k for k in range(1, 200) if p.due(10, k, dt)]
        )  # no grid: as before

    def test_next_ns(self):
        self.assertEqual(p.next_ns(set()), "r1")
        self.assertEqual(p.next_ns({"r1", "r3"}), "r2")


class World(unittest.TestCase):
    """world_spec: the world the extension sends as JSON (it checks world.yaml first, world_file.ts)."""

    def test_defaults(self):
        w = p.world_spec({"fw_world": 1})
        self.assertEqual(
            (w["name"], w["physics_dt"], w["geo_origin"], w["ground"], w["light"]),
            ("fw_sim", 0.002, p.GEO_ORIGIN, True, 1000.0),
        )
        self.assertEqual((w["objects"], w["robots"]), ({}, {}))

    def test_a_world(self):
        w = p.world_spec(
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
            ({"fw_world": 1, "robots": {"r1": {"position": [0, 0, 0]}}}, "robot_yaml"),
            ({"fw_world": 1, "geo_origin": {"lat": 91}}, "geo origin"),
        ):
            with self.assertRaises(ValueError) as c:
                p.world_spec(d)
            self.assertIn(says, str(c.exception), d)


class CameraConfigAndRosMsgs(unittest.TestCase):
    """Camera distortion, DLSS, shared RenderTarget key, and zero-copy ROS uint8 buffer helpers."""

    def test_camera_distortion_and_dlss(self):
        self.assertEqual(p.camera_distortion({"kind": "camera"}), ("plumb_bob", [0.0] * 5))
        self.assertEqual(
            p.camera_distortion({"kind": "camera", "distortion": {"d": [-0.2, 0.05, 0.0, 0.0]}}),
            ("plumb_bob", [-0.2, 0.05, 0.0, 0.0, 0.0]),
        )
        self.assertEqual(
            p.camera_distortion({"kind": "camera", "distortion": {"model": "EQUIDISTANT", "d": [1, 2, 3, 4]}}),
            ("equidistant", [1.0, 2.0, 3.0, 4.0]),
        )
        self.assertIsNone(p.camera_dlss({"kind": "camera"}))
        self.assertEqual(p.camera_dlss({"kind": "camera", "dlss": "Auto"}), "auto")

    def test_camera_target_key_shares_colocated_rgbd(self):
        from fw_world.perception import _target_key

        rgb = {"kind": "camera", "frame": "cam_link", "preset": "d455"}
        dep = {"kind": "depth", "frame": "cam_link", "preset": "d455", "range_max": 8.0}
        diff_res = {"kind": "depth", "frame": "cam_link", "preset": "d455", "width": 640, "height": 480}
        diff_dlss = {"kind": "camera", "frame": "cam_link", "preset": "d455", "dlss": "auto"}

        k_rgb = _target_key("/World/r1/cam_link", p.camera_model(rgb), *p.camera_distortion(rgb), "quality")
        k_dep = _target_key("/World/r1/cam_link", p.camera_model(dep), *p.camera_distortion(dep), "quality")
        k_res = _target_key("/World/r1/cam_link", p.camera_model(diff_res), *p.camera_distortion(diff_res), "quality")
        k_dlss = _target_key("/World/r1/cam_link", p.camera_model(diff_dlss), *p.camera_distortion(diff_dlss), "auto")

        self.assertEqual(k_rgb, k_dep)
        self.assertNotEqual(k_rgb, k_res)
        self.assertNotEqual(k_rgb, k_dlss)

    def test_as_uint8_accepts_array_and_ndarray_without_copying_array(self):
        import array

        import numpy as np

        from fw_world.core.ros_msgs import as_uint8

        buf = array.array("B", [1, 2, 3, 4])
        self.assertIs(as_uint8(buf), buf)

        arr = np.array([[10, 20], [30, 40]], dtype=np.uint8)
        out = as_uint8(arr)
        self.assertEqual(list(out), [10, 20, 30, 40])

    def test_as_uint8_of_an_empty_cloud_is_empty(self):
        # a lidar that hit nothing: (0, 3) float32 points; memoryview.cast refused it and the world went down
        import numpy as np

        from fw_world.core.ros_msgs import as_uint8

        self.assertEqual(len(as_uint8(np.zeros((0, 3), dtype=np.float32))), 0)
        self.assertEqual(len(as_uint8(memoryview(b""))), 0)


if __name__ == "__main__":
    unittest.main()
