"""The ROS 2 message classes the world uses, for machines without ROS 2: `install()` puts them in place of the packages
that are not there (in a ROS image it changes nothing). They refuse what rclpy's own refuse, a field the message does not
have and a value of the wrong type (an int in a float64), so a test that passes here passes there too."""

from __future__ import annotations

import array
import importlib
import importlib.util
import struct
import sys
from collections.abc import Callable
from types import ModuleType
from typing import Any

import numpy as np

# package/Message: field type, ... (rosidl's names; T[] a sequence, T[n] a fixed array)
MESSAGES = {
    "builtin_interfaces/Time": "sec int32, nanosec uint32",
    "std_msgs/String": "data string",
    "std_msgs/Header": "stamp builtin_interfaces/Time, frame_id string",
    "rosgraph_msgs/Clock": "clock builtin_interfaces/Time",
    "geometry_msgs/Vector3": "x float64, y float64, z float64",
    "geometry_msgs/Point": "x float64, y float64, z float64",
    "geometry_msgs/Quaternion": "x float64, y float64, z float64, w float64",
    "geometry_msgs/Pose": "position geometry_msgs/Point, orientation geometry_msgs/Quaternion",
    "geometry_msgs/Twist": "linear geometry_msgs/Vector3, angular geometry_msgs/Vector3",
    "geometry_msgs/PoseWithCovariance": "pose geometry_msgs/Pose, covariance float64[36]",
    "geometry_msgs/TwistWithCovariance": "twist geometry_msgs/Twist, covariance float64[36]",
    "nav_msgs/Odometry": (
        "header std_msgs/Header, child_frame_id string, pose geometry_msgs/PoseWithCovariance, "
        "twist geometry_msgs/TwistWithCovariance"
    ),
    "sensor_msgs/Imu": (
        "header std_msgs/Header, orientation geometry_msgs/Quaternion, orientation_covariance float64[9], "
        "angular_velocity geometry_msgs/Vector3, angular_velocity_covariance float64[9], "
        "linear_acceleration geometry_msgs/Vector3, linear_acceleration_covariance float64[9]"
    ),
    "sensor_msgs/JointState": (
        "header std_msgs/Header, name string[], position float64[], velocity float64[], effort float64[]"
    ),
    "sensor_msgs/NavSatStatus": "status int8, service uint16",
    "sensor_msgs/NavSatFix": (
        "header std_msgs/Header, status sensor_msgs/NavSatStatus, latitude float64, longitude float64, "
        "altitude float64, position_covariance float64[9], position_covariance_type uint8"
    ),
    "sensor_msgs/Image": (
        "header std_msgs/Header, height uint32, width uint32, encoding string, is_bigendian uint8, step uint32, "
        "data uint8[]"
    ),
    "sensor_msgs/CameraInfo": (
        "header std_msgs/Header, height uint32, width uint32, distortion_model string, d float64[], k float64[9], "
        "r float64[9], p float64[12]"
    ),
    "sensor_msgs/LaserScan": (
        "header std_msgs/Header, angle_min float32, angle_max float32, angle_increment float32, "
        "time_increment float32, scan_time float32, range_min float32, range_max float32, ranges float32[], "
        "intensities float32[]"
    ),
    "sensor_msgs/PointField": "name string, offset uint32, datatype uint8, count uint32",
    "sensor_msgs/PointCloud2": (
        "header std_msgs/Header, height uint32, width uint32, fields sensor_msgs/PointField[], is_bigendian bool, "
        "point_step uint32, row_step uint32, data uint8[], is_dense bool"
    ),
}
CONSTANTS: dict[str, dict[str, int]] = {
    "sensor_msgs/NavSatStatus": {"STATUS_FIX": 0, "SERVICE_GPS": 1},
    "sensor_msgs/NavSatFix": {"COVARIANCE_TYPE_DIAGONAL_KNOWN": 2},
    "sensor_msgs/PointField": {"FLOAT32": 7},
}


CDR = {
    "bool": "?",
    "int8": "b",
    "uint8": "B",
    "uint16": "H",
    "int32": "i",
    "uint32": "I",
    "float32": "f",
    "float64": "d",
}


def _scalar(kind: str) -> type | None:
    if kind == "string":
        return str
    if kind == "bool":
        return bool
    if kind.startswith(("int", "uint")):
        return int
    return float if kind.startswith("float") else None


class Message:
    """One message: its fields made with their defaults, each value checked as it is set."""

    FIELDS: dict[str, str] = {}

    def __init__(self, **values: Any) -> None:
        for name, kind in self.FIELDS.items():
            if name not in values:
                object.__setattr__(self, name, _default(kind))
        for name, value in values.items():
            setattr(self, name, value)

    def __setattr__(self, name: str, value: Any) -> None:
        kind = self.FIELDS.get(name)
        if kind is None:
            raise AttributeError(f"{type(self).__name__} has no field {name!r}")
        _check(f"{type(self).__name__}.{name}", kind, value)
        object.__setattr__(self, name, value)


CLASSES: dict[str, type[Message]] = {}


def _default(kind: str) -> Any:
    if kind == "uint8[]":
        return array.array("B")
    if kind.endswith("]"):
        size = kind[kind.index("[") + 1 : -1]
        return [0.0] * int(size) if size else []
    scalar = _scalar(kind)
    return CLASSES[kind]() if scalar is None else scalar()


def _check(what: str, kind: str, value: Any) -> None:
    if kind == "uint8[]":
        assert isinstance(value, (array.array, bytes)), f"{what}: want bytes or array('B'), got {type(value)}"
        return
    if kind.endswith("]"):
        base, size = kind[: kind.index("[")], kind[kind.index("[") + 1 : -1]
        assert isinstance(value, (list, tuple, array.array, np.ndarray)), f"{what}: want a sequence, got {type(value)}"
        assert not size or len(value) == int(size), f"{what}: want {size} values, got {len(value)}"
        for x in value:
            _check(what, base, x)
        return
    want = _scalar(kind) or CLASSES[kind]
    assert isinstance(value, want), f"{what}: want {want.__name__}, got {type(value).__name__} ({value!r})"


def serialize(m: Message) -> bytes:
    """What rclpy.serialization.serialize_message gives for one of these: CDR, little-endian."""
    out = bytearray(b"\x00\x01\x00\x00")

    def put(kind: str, value: Any) -> None:
        if kind.endswith("]"):
            base, size = kind[: kind.index("[")], kind[kind.index("[") + 1 : -1]
            if not size:
                put("uint32", len(value))
            for x in value:
                put(base, x)
        elif kind == "string":
            data = value.encode() + b"\0"
            put("uint32", len(data))
            out.extend(data)
        elif kind in CDR:
            packing = struct.Struct("<" + CDR[kind])
            out.extend(bytes((4 - len(out)) % packing.size))  # aligned to its size, counted from behind the first four
            out.extend(packing.pack(value))
        else:
            for name, field in CLASSES[kind].FIELDS.items():
                put(field, getattr(value, name))

    for name, field in m.FIELDS.items():
        put(field, getattr(m, name))
    return bytes(out)


def serializer() -> Callable[[Any], bytes]:
    """rclpy's serialize_message where ROS 2 is installed, else the one above."""
    if importlib.util.find_spec("rclpy") is None:
        return serialize
    return importlib.import_module("rclpy.serialization").serialize_message


def message(name: str, /, **values: Any) -> Any:
    """A message by its full name, e.g. message("geometry_msgs/Twist"): the real class where ROS 2 is installed."""
    package, cls = name.split("/")
    return getattr(sys.modules[f"{package}.msg"], cls)(**values)


def install() -> None:
    for full, spec in MESSAGES.items():
        name = full.split("/")[1]
        fields = dict(f.split(" ") for f in spec.split(", "))
        CLASSES[full] = type(name, (Message,), {"FIELDS": fields, **CONSTANTS.get(full, {})})
    packages = {full.split("/")[0] for full in MESSAGES}
    if importlib.util.find_spec("sensor_msgs") is not None:
        for package in packages:
            importlib.import_module(f"{package}.msg")
        return
    for package in packages:
        msg = ModuleType(f"{package}.msg")
        for full, cls in CLASSES.items():
            if full.startswith(package + "/"):
                setattr(msg, cls.__name__, cls)
        module = ModuleType(package)
        module.msg = msg  # type: ignore[attr-defined]
        sys.modules[package], sys.modules[f"{package}.msg"] = module, msg
