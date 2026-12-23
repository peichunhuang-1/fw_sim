"""The protocol's messages and which steps a topic publishes at (protocol.py)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import protocol  # noqa: E402
from fw_world.robot_schema import FW_ROBOT_SUPPORTED, check_robot  # noqa: E402


def robot(sensors, version=1):
    wheels = {"wheels": {"kind": "joint_velocity", "joints": ["fl", "fr"]}}
    return check_robot(
        {"fw_robot": version, "name": "rover", "model": "r.urdf", "sensors": sensors, "actuators": wheels}
    )


class Messages(unittest.TestCase):
    def test_describe_lists_only_what_was_built(self):
        r = robot({"imu": {"kind": "imu", "rate": 200}, "scan": {"kind": "lidar", "scan": True}})
        d = protocol.describe_instance("r1", r, ["imu", "scan"], ["wheels"], ["base_link"])
        self.assertEqual(
            d["sensors"]["imu"], {"kind": "imu", "topic": "/r1/imu", "type": "sensor_msgs/msg/Imu", "rate": 200}
        )
        self.assertEqual(d["sensors"]["scan"]["type"], "sensor_msgs/msg/LaserScan")
        self.assertEqual(d["actuators"]["wheels"]["topic"], "/r1/wheels/cmd")
        self.assertEqual(d["truth"], {"base_link": "/r1/truth/base_link"})
        self.assertTrue(d["robot_yaml"].endswith("robot.yaml"))  # where the instance came from
        self.assertEqual(protocol.describe_instance("r1", r, ["imu"], [], [])["sensors"].keys(), {"imu"})

    def test_describe_keeps_the_version_of_the_file(self):
        """A robot of version 1 is one an older fw, which reads only that, still drives."""
        for version in FW_ROBOT_SUPPORTED:
            r = robot({"pad": {"kind": "gamepad"}, "imu": {"kind": "imu"}}, version)
            d = protocol.describe_instance("r1", r, r["sensors"], [], [])
            self.assertEqual((d["fw_robot"], list(d["sensors"])), (version, ["imu"]))

    def test_world_message(self):
        m = protocol.world_message("w", "realtime", 0.002, 0, [], (1.0, 2.0, 3.0))
        self.assertEqual((m["proto"], m["proto_minor"], m["op"], m["ros_distro"]), (1, 2, "world", "humble"))
        self.assertEqual(m["geo_origin"], {"lat": 1.0, "lon": 2.0, "alt": 3.0})

    def test_parse_and_hello(self):
        self.assertIsNone(protocol.parse("nope")[0])
        self.assertIn("proto 2", protocol.parse('{"proto": 2, "op": "hello"}')[1])
        m, _ = protocol.parse('{"proto": 1, "op": "hello", "ros_distro": "jazzy", "mode": "lockstep", "ns": "r9"}')
        probs = protocol.hello_problems(m, "realtime", {"r1"})
        self.assertEqual(len(probs), 3)
        self.assertIn("there are: r1", probs[2])
        ok, _ = protocol.parse('{"proto": 1, "op": "hello", "ros_distro": "humble", "mode": "realtime", "ns": "r1"}')
        self.assertEqual(protocol.hello_problems(ok, "realtime", {"r1"}), [])


class Rates(unittest.TestCase):
    def count(self, rate, steps, dt=0.002):
        return sum(protocol.due(rate, k, dt) for k in range(1, steps + 1))

    def test_rates_keep_their_average(self):
        self.assertEqual(self.count(200, 500), 200)  # divides the step
        self.assertEqual(self.count(30, 500), 30)  # does not
        self.assertEqual(self.count(None, 500), 500)  # every physics step
        self.assertTrue(protocol.due(10, 0, 0.002))  # step 0 publishes everything

    def test_cameras_on_a_shared_grid(self):
        dt, steps = 0.002, 5000  # 10 s
        grid = protocol.render_grid([10, 15], dt)
        self.assertEqual(grid, 15)

        def on(r):
            return [k for k in range(1, steps + 1) if protocol.due_on_grid(r, k, dt, grid)]

        ten, fifteen = on(10), on(15)
        self.assertEqual(len(ten), 100)  # each keeps its stated rate
        self.assertEqual(len(fifteen), 150)
        self.assertTrue(set(ten) <= set(fifteen))  # only on grid steps: 150 renders, not 200
        self.assertEqual(len(set(ten) | set(fifteen)), 150)
        self.assertEqual(
            fifteen, [k for k in range(1, steps + 1) if protocol.due(15, k, dt)]
        )  # the grid camera as before
        self.assertEqual(len(on(7)), 70)
        self.assertEqual(protocol.render_grid([], dt), None)
        self.assertEqual(protocol.render_grid([None, 10], dt), 500)
        self.assertEqual(
            [k for k in range(1, 200) if protocol.due_on_grid(10, k, dt, None)],
            [k for k in range(1, 200) if protocol.due(10, k, dt)],
        )  # no grid: as before

    def test_next_ns(self):
        self.assertEqual(protocol.next_ns(set()), "r1")
        self.assertEqual(protocol.next_ns({"r1", "r3"}), "r2")


if __name__ == "__main__":
    unittest.main()
