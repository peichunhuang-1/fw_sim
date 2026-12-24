"""The ROS 2 messages the world sends and reads. Their classes are imported at the first use, so this module imports
without ROS 2."""

from __future__ import annotations

import array
import copy
import struct
from collections.abc import Callable, Sequence
from functools import lru_cache
from typing import Any

import numpy as np

from ..ros_io import TIME


@lru_cache(maxsize=1)
def _ros_time_cls() -> Any:
    from builtin_interfaces.msg import Time  # pyright: ignore[reportMissingImports]

    return Time


@lru_cache(maxsize=1)
def _sensor_msg_classes() -> dict[str, Any]:
    from nav_msgs.msg import Odometry  # pyright: ignore[reportMissingImports]
    from sensor_msgs.msg import (  # pyright: ignore[reportMissingImports]
        CameraInfo,
        Image,
        Imu,
        JointState,
        LaserScan,
        NavSatFix,
        NavSatStatus,
        PointCloud2,
        PointField,
    )

    return {
        "Odometry": Odometry,
        "CameraInfo": CameraInfo,
        "Image": Image,
        "Imu": Imu,
        "JointState": JointState,
        "LaserScan": LaserScan,
        "NavSatFix": NavSatFix,
        "NavSatStatus": NavSatStatus,
        "PointCloud2": PointCloud2,
        "PointField": PointField,
    }


def make_stamp(t_ns: int) -> Any:
    """Create a `builtin_interfaces/msg/Time` from nanoseconds since epoch."""
    return _ros_time_cls()(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000)


def _header(m: Any, stamp: Any, frame: str) -> Any:
    m.header.stamp = stamp
    m.header.frame_id = frame
    return m


def as_uint8(data: Any) -> array.array[int]:
    """Bytes for a uint8[] field (Image.data, PointCloud2.data) as an array.array('B'): rclpy takes that as it is,
    but checks bytes one element at a time when set and again when serialized."""
    if isinstance(data, array.array) and data.typecode == "B":
        return data
    if isinstance(data, (np.ndarray, memoryview)):
        arr = array.array("B")
        view = memoryview(data)
        if view.nbytes:  # nothing to cast in an empty one (a lidar that hit nothing: shape (0, 3)), which cast refuses
            arr.frombytes(view.cast("B"))
        return arr
    return array.array("B", data)


JOINT_COMMAND_FIELD = {"joint_position": "position", "joint_velocity": "velocity", "joint_effort": "effort"}


def command_payload(kind: str, m: Any) -> Any:
    """What a command message tells an actuator of `kind`, as PhysicsEngine.set_command takes it."""
    if kind == "base_twist":
        return (m.linear.x, m.linear.y, m.linear.z), (m.angular.x, m.angular.y, m.angular.z)
    return dict(zip(m.name, getattr(m, JOINT_COMMAND_FIELD[kind])))


_STAMP_AT = 4  # where a message's first field is: behind the 4 bytes that say how it is encoded


class Repeated:
    """A message that goes out again and again with only its stamp and some float64 numbers anew.

    `fill(message, numbers)` puts `count` numbers into the fields they belong to. With rclpy's `serialize` that is done
    once: from then on the message goes out as the bytes DDS sends, with the new numbers written into them. rclpy takes
    several times as long over an object: it checks each field as it is set, and reads each one again to send it."""

    def __init__(
        self,
        message: Any,
        fill: Callable[[Any, Sequence[float]], None],
        count: int,
        serialize: Callable[[Any], bytes] | None = None,
    ) -> None:
        self._message, self._fill = message, fill
        self._bytes: bytearray | None = None
        if serialize is None:
            return
        marks = [(i + 1) * 1e200 for i in range(count)]  # found again in the bytes, they tell where the numbers go
        fill(message, marks)
        self._bytes = bytearray(serialize(message))
        self._runs: list[tuple[struct.Struct, int, int, int]] = []  # numbers[i:j] lie one behind the other at `at`
        at = [self._bytes.index(struct.pack("=d", mark)) for mark in marks]
        i = 0
        for j in range(1, count + 1):
            if j == count or at[j] != at[j - 1] + 8:
                self._runs.append((struct.Struct(f"={j - i}d"), at[i], i, j))
                i = j

    def __call__(self, t_ns: int, numbers: Sequence[float]) -> Any:
        """The message of simulated time `t_ns`, for a publisher: bytes, or a message of its own without `serialize`."""
        data = self._bytes
        if data is None:
            m = copy.deepcopy(self._message)
            m.header.stamp = make_stamp(t_ns)
            self._fill(m, numbers)
            return m
        TIME.pack_into(data, _STAMP_AT, t_ns // 1_000_000_000, t_ns % 1_000_000_000)
        for run, at, i, j in self._runs:
            run.pack_into(data, at, *numbers[i:j])
        return bytes(data)


def _put_xyz(m: Any, x: Sequence[float]) -> None:
    m.x, m.y, m.z = (float(v) for v in x)


def _put_quat(m: Any, x: Sequence[float]) -> None:
    m.x, m.y, m.z, m.w = (float(v) for v in x)


def navsat(frame: str, h: float, v: float, serialize: Any = None) -> Repeated:
    """NavSatFix of a gps whose standard deviations are `h` and `v` (m). Its numbers: latitude, longitude, altitude."""
    cls = _sensor_msg_classes()
    m = cls["NavSatFix"]()
    m.header.frame_id = frame
    m.status.status, m.status.service = cls["NavSatStatus"].STATUS_FIX, cls["NavSatStatus"].SERVICE_GPS
    m.position_covariance_type = cls["NavSatFix"].COVARIANCE_TYPE_DIAGONAL_KNOWN
    m.position_covariance = [h * h, 0.0, 0.0, 0.0, h * h, 0.0, 0.0, 0.0, v * v]

    def fill(m: Any, x: Sequence[float]) -> None:
        m.latitude, m.longitude, m.altitude = (float(v) for v in x)

    return Repeated(m, fill, 3, serialize)


def imu(frame: str, serialize: Any = None) -> Repeated:
    """Imu. Its numbers: orientation (xyzw), angular velocity, linear acceleration."""
    m = _sensor_msg_classes()["Imu"]()
    m.header.frame_id = frame

    def fill(m: Any, x: Sequence[float]) -> None:
        _put_quat(m.orientation, x[:4])
        _put_xyz(m.angular_velocity, x[4:7])
        _put_xyz(m.linear_acceleration, x[7:])

    return Repeated(m, fill, 10, serialize)


def odometry(frame: str, child: str, serialize: Any = None) -> Repeated:
    """Odometry of `child` in `frame`. Its numbers: position, orientation (xyzw), linear and angular velocity."""
    m = _sensor_msg_classes()["Odometry"]()
    m.header.frame_id, m.child_frame_id = frame, child

    def fill(m: Any, x: Sequence[float]) -> None:
        _put_xyz(m.pose.pose.position, x[:3])
        _put_quat(m.pose.pose.orientation, x[3:7])
        _put_xyz(m.twist.twist.linear, x[7:10])
        _put_xyz(m.twist.twist.angular, x[10:])

    return Repeated(m, fill, 13, serialize)


def joint_state(frame: str, names: Sequence[str], serialize: Any = None) -> Repeated:
    """JointState. Its numbers: the joints' positions, then their velocities."""
    m, n = _sensor_msg_classes()["JointState"](), len(names)
    m.header.frame_id, m.name = frame, list(names)

    def fill(m: Any, x: Sequence[float]) -> None:
        m.position, m.velocity = [float(v) for v in x[:n]], [float(v) for v in x[n:]]

    return Repeated(m, fill, 2 * n, serialize)


def image_msg(
    stamp: Any,
    frame: str,
    w: int,
    h: int,
    encoding: str,
    step: int,
    data: Any,
    m: Any = None,
) -> Any:
    if m is None:
        m = _sensor_msg_classes()["Image"]()
        m.width, m.height, m.encoding, m.step = w, h, encoding, step
        m.data = as_uint8(data)
    elif data is not m.data:
        m.width, m.height, m.encoding, m.step = w, h, encoding, step
        m.data = as_uint8(data)
    return _header(m, stamp, frame)


def camera_info_msg(
    stamp: Any,
    frame: str,
    w: int,
    h: int,
    k: Sequence[float],
    *,
    distortion_model: str = "plumb_bob",
    d: Sequence[float] | None = None,
    m: Any = None,
) -> Any:
    if m is None:
        m = _sensor_msg_classes()["CameraInfo"]()
        m.width, m.height = w, h
        m.distortion_model = distortion_model
        m.d = [0.0] * 5 if d is None else [float(x) for x in d]
        m.k = k
        m.r = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
        m.p = [k[0], 0.0, k[2], 0.0, 0.0, k[4], k[5], 0.0, 0.0, 0.0, 1.0, 0.0]
    return _header(m, stamp, frame)


def laser_msg(stamp: Any, frame: str, lidar: Any, ranges: np.ndarray) -> Any:
    m = _header(_sensor_msg_classes()["LaserScan"](), stamp, frame)
    ring = lidar.pattern
    m.angle_min, m.angle_increment = ring.angle_min, ring.angle_inc
    m.angle_max = ring.angle_min + ring.angle_inc * (ring.n - 1)
    m.range_min, m.range_max = lidar.rmin, lidar.rmax
    m.ranges = ranges.tolist()
    return m


def cloud_msg(stamp: Any, frame: str, lidar: Any, ranges: np.ndarray) -> Any:
    cls = _sensor_msg_classes()
    PointField = cls["PointField"]
    pts = lidar.points(ranges)
    m = _header(cls["PointCloud2"](), stamp, frame)
    m.height, m.width = 1, len(pts)
    m.fields = [PointField(name=c, offset=4 * i, datatype=PointField.FLOAT32, count=1) for i, c in enumerate("xyz")]
    m.is_bigendian, m.point_step, m.row_step, m.is_dense = False, 12, 12 * len(pts), True
    m.data = as_uint8(pts)
    return m
