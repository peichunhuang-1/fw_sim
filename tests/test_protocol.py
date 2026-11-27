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
