"""What a robot's imu, joint_state, odometry, gps and truth say (core/robot_messages.py), against sim-protocol.md."""

import array
import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness  # noqa: F401  it installs the ROS message classes
import ros_stubs
from fw_world import kinematics as km
from fw_world import robot_schema
from fw_world.core import ros_msgs
from fw_world.core.robot_messages import RobotMessages, sensor_rng
from fw_world.core.scene import Instance

SENSORS = {
    "imu": {"kind": "imu", "frame": "imu_link"},
    "legs": {"kind": "joint_state", "joints": ["b", "a"]},
    "odom": {"kind": "odometry", "frame": "base_link"},
    "gps": {"kind": "gps", "frame": "mast", "noise": {"horizontal": 1.5, "vertical": 3.0}},
    "gps_exact": {"kind": "gps", "frame": "mast"},
}
ORIGIN = (47.0, 8.0, 500.0)


class Robot:
    """A robot whose frames are all at one state."""

    gravity = (0.0, 0.0, -9.81)

    def __init__(self, p=(0, 0, 0), q=(0, 0, 0, 1), v=(0, 0, 0), w=(0, 0, 0), a=(0, 0, 0)):
        self.state = km.FrameState(*([float(n) for n in x] for x in (p, q, v, w, a)))
        self.asked = []

    def frame(self, name, acceleration=False):
        self.asked.append((name, acceleration))
        return self.state

    def joints(self, names):
        return [{"a": 1.0, "b": 2.0}[n] for n in names], [{"a": -1.0, "b": -2.0}[n] for n in names]


def xyz(v):
    return [v.x, v.y, v.z]


def messages(serialize=None):
    robot = {"name": "r", "model": "r.urdf", "sensors": SENSORS, "actuators": {}, "truth": ["base_link"]}
    return RobotMessages(Instance("r1", robot, "/World/r1", [0.0, 0.0, 0.0]), ORIGIN, serialize)


class Messages(unittest.TestCase):
    def setUp(self):
        self.m = messages()

    def sensor(self, name, robot):
        return self.m.sensor(name)(1_500_000_000, robot)

    def test_the_header_names_the_frame_and_the_time(self):
        m = self.sensor("imu", Robot())
        self.assertEqual((m.header.frame_id, m.header.stamp.sec, m.header.stamp.nanosec), ("imu_link", 1, 500_000_000))
        self.assertEqual(self.sensor("legs", Robot()).header.frame_id, "legs", "no frame: the sensor's name")

    def test_imu_reads_in_its_own_frame(self):
        robot = Robot(a=(0, 0, -9.81))
        m = self.sensor("imu", robot)
        self.assertEqual(robot.asked, [("imu_link", True)])
        np.testing.assert_allclose(xyz(m.linear_acceleration), 0.0, atol=1e-12)  # in free fall
        tilted = Robot(q=(math.sin(math.pi / 4), 0, 0, math.cos(math.pi / 4)), w=(0, 0, 2.0))  # 90 deg about x
        m = self.sensor("imu", tilted)
        np.testing.assert_allclose(xyz(m.linear_acceleration), [0, 9.81, 0], atol=1e-9)
        np.testing.assert_allclose(xyz(m.angular_velocity), [0, 2.0, 0], atol=1e-9)

    def test_joints_are_in_the_entrys_order(self):
        m = self.sensor("legs", Robot())
        self.assertEqual((list(m.name), list(m.position), list(m.velocity)), (["b", "a"], [2.0, 1.0], [-2.0, -1.0]))

    def test_odometry_starts_where_the_robot_is_and_its_twist_is_in_its_own_frame(self):
        yaw90 = km.yaw_quat(math.pi / 2)
        self.sensor("odom", Robot(p=(5, 5, 0), q=yaw90))
        m = self.sensor("odom", Robot(p=(5, 7, 0), q=yaw90, v=(0, 1, 0)))
        self.assertEqual((m.header.frame_id, m.child_frame_id), ("odom", "base_link"))
        np.testing.assert_allclose(xyz(m.pose.pose.position), [2, 0, 0], atol=1e-9)
        np.testing.assert_allclose(xyz(m.twist.twist.linear), [1, 0, 0], atol=1e-9)
        self.m.reset()
        m = self.sensor("odom", Robot(p=(5, 7, 0), q=yaw90))
        np.testing.assert_allclose(xyz(m.pose.pose.position), 0.0, atol=1e-9)

    def test_truth_is_the_link_in_the_world(self):
        m = self.m.truth("base_link")(0, Robot(p=(5, 7, 1), q=km.yaw_quat(math.pi / 2), v=(0, 1, 0)))
        self.assertEqual((m.header.frame_id, m.child_frame_id), ("world", "base_link"))
        self.assertEqual(xyz(m.pose.pose.position), [5.0, 7.0, 1.0])
        np.testing.assert_allclose(xyz(m.twist.twist.linear), [1, 0, 0], atol=1e-9)

    def test_gps_is_the_frames_position_with_its_noise_and_says_how_much(self):
        m = self.sensor("gps_exact", Robot(p=(0, 0, 2)))
        self.assertEqual((m.latitude, m.longitude, m.altitude), (47.0, 8.0, 502.0))
        self.assertEqual(list(m.position_covariance), [0.0] * 9)
        fixes = [self.sensor("gps", Robot()) for _ in range(1)]
        self.assertEqual(list(fixes[0].position_covariance), [2.25, 0, 0, 0, 2.25, 0, 0, 0, 9.0])
        self.assertEqual(fixes[0].position_covariance_type, 2)
        alt = np.array([self.sensor("gps", Robot()).altitude for _ in range(2000)]) - 500.0
        self.assertAlmostEqual(float(alt.std()), 3.0, delta=0.2)
        self.assertAlmostEqual(float(alt.mean()), 0.0, delta=0.3)

    def test_the_noise_is_the_same_in_every_epoch(self):
        def fixes():
            return [self.sensor("gps", Robot()).altitude for _ in range(3)]

        first = fixes()
        self.assertNotEqual(first, fixes())
        self.m.reset()
        self.assertEqual(first, fixes())

    def test_each_sensor_has_noise_of_its_own(self):
        draws = {(ns, s): sensor_rng(ns, s).normal() for ns in ("r1", "r2") for s in ("gps", "lidar")}
        self.assertEqual(len(set(draws.values())), 4)

    def test_every_proprioceptive_kind_of_the_protocol_is_there(self):
        from fw_world.core.robot_messages import KINDS

        elsewhere = {"camera", "depth", "lidar", "custom"}
        self.assertEqual(set(KINDS) | elsewhere, set(robot_schema.SENSORS))


class Bytes(unittest.TestCase):
    def test_what_goes_out_as_bytes_is_what_rclpy_would_make_of_the_message(self):
        serialize = ros_stubs.serializer()
        whole, quick = messages(), messages(serialize)
        robots = [
            Robot(),
            Robot(p=(1, 2, 3), q=km.yaw_quat(1.0), v=(0.1, 0.2, 0.3), w=(-0.1, 0, 7), a=(1e-9, -1e9, 0.0)),
            Robot(p=(math.nan, math.inf, -0.0)),
        ]
        makers = [(m.sensor(name), name) for name in SENSORS for m in (whole, quick)]
        makers += [(m.truth("base_link"), "truth") for m in (whole, quick)]
        for (make, name), (make_quick, _) in zip(makers[::2], makers[1::2]):
            for i, robot in enumerate(robots):
                t_ns = i * 1_234_567_890_123 + 999_999_999
                with self.subTest(name, robot=i):
                    self.assertEqual(make_quick(t_ns, robot), serialize(make(t_ns, robot)))

    def test_a_message_already_sent_stays_as_it_was(self):
        make = messages(ros_stubs.serializer()).truth("base_link")
        first = make(0, Robot())
        before = bytes(first)
        make(1, Robot(p=(1, 1, 1)))
        self.assertEqual(first, before)

    def test_as_uint8_accepts_array_and_ndarray_without_copying_array(self):
        buf = array.array("B", [1, 2, 3, 4])
        self.assertIs(ros_msgs.as_uint8(buf), buf)

        arr = np.array([[10, 20], [30, 40]], dtype=np.uint8)
        out = ros_msgs.as_uint8(arr)
        self.assertEqual(list(out), [10, 20, 30, 40])

    def test_as_uint8_of_an_empty_cloud_is_empty(self):
        # a lidar that hit nothing: (0, 3) float32 points; memoryview.cast refused it and the world went down
        self.assertEqual(len(ros_msgs.as_uint8(np.zeros((0, 3), dtype=np.float32))), 0)
        self.assertEqual(len(ros_msgs.as_uint8(memoryview(b""))), 0)


if __name__ == "__main__":
    unittest.main()
