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


def robot(**over):
    doc = {"fw_robot": 1, "name": "rover", "model": "urdf/rover.urdf",
           "sensors": {"imu": {"kind": "imu", "frame": "imu_link", "rate": 200}},
           "actuators": {"wheels": {"kind": "joint_velocity", "joints": ["fl", "fr"]}},
           "truth": ["base_link"]}
    doc.update(over)
    return doc


class RobotYaml(unittest.TestCase):
    def test_example_rover_loads(self):
        r = p.load_robot(ROVER)
        self.assertEqual(r["name"], "rover")
        self.assertTrue(r["model"].endswith("urdf/rover.urdf"))
        self.assertIn("wheels", r["actuators"])

    def test_version_mismatch_names_both(self):
        with self.assertRaisesRegex(p.RobotError, "fw_robot is 2, this world reads fw_robot: 1"):
            p.check_robot(robot(fw_robot=2))

    def test_bad_names_and_kinds(self):
        with self.assertRaisesRegex(p.RobotError, "name must be"):
            p.check_robot(robot(name="Rover"))
        with self.assertRaisesRegex(p.RobotError, r"sensors\.Imu: a name uses only"):
            p.check_robot(robot(sensors={"Imu": {"kind": "imu"}}))
        with self.assertRaisesRegex(p.RobotError, "kind must be one of"):
            p.check_robot(robot(sensors={"x": {"kind": "sonar"}}))
        with self.assertRaisesRegex(p.RobotError, "the name is used twice"):
            p.check_robot(robot(actuators={"imu": {"kind": "base_twist"}}))
        with self.assertRaisesRegex(p.RobotError, "needs joints"):
            p.check_robot(robot(actuators={"w": {"kind": "joint_effort"}}))
        with self.assertRaisesRegex(p.RobotError, "needs type"):
            p.check_robot(robot(sensors={"c": {"kind": "custom"}}))
        with self.assertRaisesRegex(p.RobotError, "model must be"):
            p.check_robot(robot(model="rover.sdf"))

    def test_not_yaml(self):
        with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as f:
            f.write("fw_robot: [1\n")
        try:
            with self.assertRaisesRegex(p.RobotError, "not YAML"):
                p.load_robot(f.name)
        finally:
            os.unlink(f.name)


HW = {"wheel_radius": {"value": 60, "unit": "mm", "doc": "wheel radius, to the tread"},
      "track": {"value": 0.34, "unit": "m"},
      "gains": {"value": [1, 2.5], "unit": "1"},
      "flipped": {"value": True},
      "motor": {"value": "maxon EC 45", "doc": "the part"}}


class Hardware(unittest.TestCase):
    """D10: robot.yaml's hardware: and the robot's folder under the robots root."""

    def test_entries_are_forwarded_as_written(self):
        r = p.check_robot(robot(hardware=HW))
        self.assertEqual(r["hardware"], HW)
        self.assertIsInstance(r["hardware"]["wheel_radius"]["value"], int)  # as YAML parsed it
        self.assertNotIn("doc", r["hardware"]["track"])
        self.assertIsNone(p.check_robot(robot())["hardware"])  # no section
        self.assertEqual(p.check_robot(robot(hardware={}))["hardware"], {})
        self.assertEqual(p.check_robot(robot(hardware={"k": {"value": 3, "unit": 1}}))["hardware"]["k"]["unit"], "1")

    def test_errors(self):
        bad = {
            "a number needs a unit": {"value": 1},
            "unit 'furlong' is not one of": {"value": 1, "unit": "furlong"},
            "a bool has no unit": {"value": True, "unit": "m"},
            "a string has no unit": {"value": "x", "unit": "m"},
            "a list holds numbers only": {"value": [1, "x"], "unit": "m"},
            "value must be": {"value": {"a": 1}},
            "an entry is": {"unit": "m"},
            "unknown key 'default'": {"value": 1, "unit": "m", "default": 2},
            "doc is text": {"value": 1, "unit": "m", "doc": 3},
        }
        for why, e in bad.items():
            with self.subTest(why), self.assertRaisesRegex(p.RobotError, "hardware.x: " + why):
                p.check_robot(robot(hardware={"x": e}))
        with self.assertRaisesRegex(p.RobotError, "a list holds numbers only"):
            p.check_robot(robot(hardware={"x": {"value": [], "unit": "m"}}))
        with self.assertRaisesRegex(p.RobotError, "hardware must be a map"):
            p.check_robot(robot(hardware=[1]))
        with self.assertRaisesRegex(p.RobotError, "hardware.2x: a name"):
            p.check_robot(robot(hardware={"2x": {"value": 1, "unit": "m"}}))

    def test_example_rover_has_its_hardware(self):
        hw = p.load_robot(ROVER)["hardware"]
        self.assertEqual({n: (e["value"], e["unit"]) for n, e in hw.items()},
                         {"wheel_radius": (60, "mm"), "track": (0.34, "m"), "max_wheel": (30, "rad/s")})

    def test_robots_root(self):
        import yaml
        old = p.ROBOTS_ROOT
        with tempfile.TemporaryDirectory() as root:
            p.ROBOTS_ROOT = root
            try:
                for folder in ("rover", "other"):
                    os.makedirs(os.path.join(root, folder))
                    with open(os.path.join(root, folder, "robot.yaml"), "w") as f:
                        yaml.safe_dump(robot(hardware=HW), f)
                r = p.load_robot(os.path.join(root, "rover", "robot.yaml"))
                d = p.describe_instance("r1", r, [], [], [])
                self.assertEqual((d["robot_dir"], d["hardware"]), (os.path.join(root, "rover"), HW))
                with self.assertRaisesRegex(p.RobotError, "rename the folder to rover, or the robot to other"):
                    p.load_robot(os.path.join(root, "other", "robot.yaml"))
            finally:
                p.ROBOTS_ROOT = old
        d = p.describe_instance("r1", p.check_robot(robot(), "/tmp/fw_sim/robots/rover/robot.yaml"), [], [], [])
        self.assertNotIn("robot_dir", d)  # copied in: no path shared with fw
        self.assertNotIn("hardware", d)   # no section: absent


class Gps(unittest.TestCase):
    def gps(self, **e):
        return p.check_robot(robot(sensors={"gps": {"kind": "gps", "frame": "gps_link", **e}}))["sensors"]["gps"]

    def test_entry(self):
        self.assertEqual(p.gps_noise(self.gps(rate=5, noise={"horizontal": 0.5, "vertical": 1.0})), (0.5, 1.0))
        self.assertEqual(p.gps_noise(self.gps(rate=5)), (0.0, 0.0))
        for why, e in {"needs rate": {}, "no origin: the site is the world's": {"rate": 5, "origin": {"lat": 1}},
                       r"noise\.vertical must be": {"rate": 5, "noise": {"vertical": -1}},
                       "noise is": {"rate": 5, "noise": {"up": 1}}}.items():
            with self.subTest(why), self.assertRaisesRegex(p.RobotError, why):
                self.gps(**e)
        self.assertEqual(p.check_robot(robot(sensors={"g": {"kind": "gps", "rate": 1}}))["sensors"]["g"]["kind"], "gps")
        self.assertEqual(p.sensor_type({"kind": "gps"}), "sensor_msgs/msg/NavSatFix")
        self.assertEqual(p.load_robot(ROVER)["sensors"]["gps"]["rate"], 5)

    def test_origin_and_formula(self):
        from fw_world import kinematics as km
        o = (47.3977, 8.5456, 488.0)
        self.assertEqual(km.navsat((0, 0, 0), o), o)
        lat, lon, alt = km.navsat((100.0, 200.0, 3.0), o)  # 100 m east, 200 m north, 3 m up
        R = 6378137.0
        self.assertAlmostEqual((lat - o[0]) * 3.141592653589793 / 180 * R, 200.0, places=6)  # fw inverts it exactly
        self.assertAlmostEqual((lon - o[1]) * 3.141592653589793 / 180 * R * __import__("math").cos(o[0] * 3.141592653589793 / 180), 100.0, places=6)
        self.assertAlmostEqual(alt, 491.0)
        self.assertEqual(p.check_geo_origin(1, 2, 3), (1.0, 2.0, 3.0))
        for bad in ((91, 0, 0), (0, -181, 0), (0, 0, float("nan"))):
            with self.assertRaises(ValueError):
                p.check_geo_origin(*bad)
        m = p.world_message("w", "realtime", 0.002, 0, [], (1.0, 2.0, 3.0))
        self.assertEqual(m["geo_origin"], {"lat": 1.0, "lon": 2.0, "alt": 3.0})


class Messages(unittest.TestCase):
    def test_describe_lists_only_what_was_built(self):
        r = p.check_robot(robot(sensors={"imu": {"kind": "imu", "rate": 200},
                                         "scan": {"kind": "lidar", "scan": True}}))
        d = p.describe_instance("r1", r, ["imu", "scan"], ["wheels"], ["base_link"])
        self.assertEqual(d["sensors"]["imu"], {"kind": "imu", "topic": "/r1/imu", "type": "sensor_msgs/msg/Imu", "rate": 200})
        self.assertEqual(d["sensors"]["scan"]["type"], "sensor_msgs/msg/LaserScan")
        self.assertEqual(d["actuators"]["wheels"]["topic"], "/r1/wheels/cmd")
        self.assertEqual(d["truth"], {"base_link": "/r1/truth/base_link"})
        self.assertTrue(d["robot_yaml"].endswith("robot.yaml"))  # where the instance came from
        self.assertEqual(p.describe_instance("r1", r, ["imu"], [], [])["sensors"].keys(), {"imu"})

    def test_world_message(self):
        m = p.world_message("w", "realtime", 0.002, 0, [])
        self.assertEqual((m["proto"], m["op"], m["ros_distro"]), (1, "world", "humble"))
        self.assertEqual(m["proto_minor"], 1)  # D10's hardware and robot_dir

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
        self.assertEqual(self.count(200, 500), 200)   # divides the step
        self.assertEqual(self.count(30, 500), 30)     # does not
        self.assertEqual(self.count(None, 500), 500)  # every physics step
        self.assertTrue(p.due(10, 0, 0.002))           # step 0 publishes everything

    def test_cameras_on_a_shared_grid(self):
        dt, steps = 0.002, 5000  # 10 s
        grid = p.render_grid([10, 15], dt)
        self.assertEqual(grid, 15)
        on = lambda r: [k for k in range(1, steps + 1) if p.due_on_grid(r, k, dt, grid)]
        ten, fifteen = on(10), on(15)
        self.assertEqual(len(ten), 100)       # each keeps its stated rate
        self.assertEqual(len(fifteen), 150)
        self.assertTrue(set(ten) <= set(fifteen))  # only on grid steps: 150 renders, not 200
        self.assertEqual(len(set(ten) | set(fifteen)), 150)
        self.assertEqual(fifteen, [k for k in range(1, steps + 1) if p.due(15, k, dt)])  # the grid camera as before
        self.assertEqual(len(on(7)), 70)
        self.assertEqual(p.render_grid([], dt), None)
        self.assertEqual(p.render_grid([None, 10], dt), 500)
        self.assertEqual([k for k in range(1, 200) if p.due_on_grid(10, k, dt, None)],
                         [k for k in range(1, 200) if p.due(10, k, dt)])  # no grid: as before

    def test_next_ns(self):
        self.assertEqual(p.next_ns(set()), "r1")
        self.assertEqual(p.next_ns({"r1", "r3"}), "r2")


if __name__ == "__main__":
    unittest.main()
