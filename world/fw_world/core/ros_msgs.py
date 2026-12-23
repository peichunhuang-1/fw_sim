"""The ROS 2 messages the world sends and reads. Their classes are imported at the first use, so this module imports
without ROS 2. A builder given a message it made before (`m`) fills that in again: a step has no time to make new ones."""

from __future__ import annotations

import array
from collections.abc import Sequence
from functools import lru_cache
from typing import Any

import numpy as np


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


def navsat_msg(
    stamp: Any,
    frame: str,
    lat: float,
    lon: float,
    alt: float,
    h: float = 0.0,
    v: float = 0.0,
    m: Any = None,
) -> Any:
    if m is None:
        cls = _sensor_msg_classes()
        NavSatFix, NavSatStatus = cls["NavSatFix"], cls["NavSatStatus"]
        m = NavSatFix()
        m.status.status, m.status.service = NavSatStatus.STATUS_FIX, NavSatStatus.SERVICE_GPS
        m.position_covariance_type = NavSatFix.COVARIANCE_TYPE_DIAGONAL_KNOWN
    _header(m, stamp, frame)
    m.latitude, m.longitude, m.altitude = float(lat), float(lon), float(alt)
    m.position_covariance = [h * h, 0.0, 0.0, 0.0, h * h, 0.0, 0.0, 0.0, v * v]
    return m


def imu_msg(
    stamp: Any,
    frame: str,
    q: Sequence[float] | np.ndarray,
    w: Sequence[float] | np.ndarray,
    a: Sequence[float] | np.ndarray,
    m: Any = None,
) -> Any:
    if m is None:
        m = _sensor_msg_classes()["Imu"]()
    _header(m, stamp, frame)
    o = m.orientation
    o.x, o.y, o.z, o.w = (float(x) for x in q)
    av, la = m.angular_velocity, m.linear_acceleration
    av.x, av.y, av.z = (float(x) for x in w)
    la.x, la.y, la.z = (float(x) for x in a)
    return m


def odom_msg(
    stamp: Any,
    frame: str,
    child: str,
    p: Sequence[float] | np.ndarray,
    q: Sequence[float] | np.ndarray,
    v: Sequence[float] | np.ndarray,
    w: Sequence[float] | np.ndarray,
    m: Any = None,
) -> Any:
    if m is None:
        m = _sensor_msg_classes()["Odometry"]()
        m.child_frame_id = child
    _header(m, stamp, frame)
    pp, o = m.pose.pose.position, m.pose.pose.orientation
    pp.x, pp.y, pp.z = (float(x) for x in p)
    o.x, o.y, o.z, o.w = (float(x) for x in q)
    lin, ang = m.twist.twist.linear, m.twist.twist.angular
    lin.x, lin.y, lin.z = (float(x) for x in v)
    ang.x, ang.y, ang.z = (float(x) for x in w)
    return m


def joint_msg(
    stamp: Any,
    frame: str,
    names: Sequence[str],
    q: Sequence[float] | np.ndarray,
    qd: Sequence[float] | np.ndarray,
    m: Any = None,
) -> Any:
    if m is None:
        m = _sensor_msg_classes()["JointState"]()
        m.name = list(names)
    _header(m, stamp, frame)
    m.position = [float(x) for x in q]
    m.velocity = [float(x) for x in qd]
    return m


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
