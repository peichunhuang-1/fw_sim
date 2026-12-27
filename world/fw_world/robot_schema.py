"""robot.yaml (fw_robot 1 and 2): what a robot is, checked, and what its sensors and actuators say.

It imports neither a simulator nor ROS. extension/src/robot_yaml.ts has the same rules, so that a bad file is reported
when its folder is picked: both run tests/fixtures/contract.yaml and must give the same verdict with the same message.

A new kind of sensor or actuator is one entry of SENSORS or ACTUATORS (and of the extension's SENSORS or ACTUATORS),
and a builder in the engines that have it: an engine without one leaves the entry out, and /fw_sim/world says so.
"""

from __future__ import annotations

import json
import math
import os
import re
from collections.abc import Callable, Collection, Iterable
from dataclasses import dataclass
from typing import Any

from .common import is_finite_number as _number

FW_ROBOT = 2  # the newest format; from it on an entry of a kind not known here is skipped, with a warning
FW_ROBOT_SUPPORTED = (1, 2)
NAME = re.compile(r"^[a-z0-9_]+$")  # robot.yaml's name, its entries' names, instance names (sim-protocol.md)
# What a name that breaks NAME is told, in fw's words (fw::is_robot_name's messages), so both windows say the same
ROBOT_NAME_RULE = "a robot's name uses only a-z, 0-9 and _"  # robot.yaml's name, an instance's name
NAME_RULE = "a name uses only a-z, 0-9 and _"  # a sensor's or an actuator's name
MODEL_SUFFIXES = (".urdf", ".usd", ".usda", ".usdc")
ROBOTS_ROOT = (
    os.environ.get("FW_SIM_ROBOTS_ROOT") or "/robots"
)  # mounted read-only, same path on fw's side: /robots/<name>


class RobotError(ValueError):
    """A robot.yaml (or its folder) that breaks a rule: a refusal with its reason (the control channel
    answers ValueError with the message, without a traceback)."""


def _show(x: Any) -> str:
    """A value in a message, written as the extension (TS) writes it: JSON."""
    return json.dumps(x, default=str, separators=(",", ":"), ensure_ascii=False)


def _numbers(v: Any, n: int) -> bool:
    return isinstance(v, list) and len(v) == n and all(_number(x) for x in v)


def _word(raw: Any) -> str | None:
    """A preset's or a mode's name, in any case; None when it is not given."""
    return raw.strip().lower() if isinstance(raw, str) else None


def _check_word(raw: Any, name: str, allowed: Iterable[str], where: str) -> None:
    allowed = list(allowed)
    if raw is not None and _word(raw) not in allowed:
        raise RobotError(f"{where}: {name} must be one of {', '.join(allowed)}, got {_show(raw)}")


def _check_bool(e: dict[str, Any], key: str, where: str) -> None:
    if e.get(key) is not None and not isinstance(e[key], bool):
        raise RobotError(f"{where}: {key} must be true or false, got {_show(e[key])}")


def _check_range(e: dict[str, Any], where: str, bounds: tuple[float | None, float | None]) -> None:
    """range_min and range_max (m); bounds: what they are when not given."""
    low, high = e.get("range_min"), e.get("range_max")
    if low is not None and not (_number(low) and low >= 0):
        raise RobotError(f"{where}: range_min must be a number >= 0, got {_show(low)}")
    if high is not None and not (_number(high) and high > 0):
        raise RobotError(f"{where}: range_max must be a number > 0, got {_show(high)}")
    low, high = bounds[0] if low is None else low, bounds[1] if high is None else high
    if low is not None and high is not None and low >= high:
        raise RobotError(f"{where}: range_min must be less than range_max")


def _check_noise(e: dict[str, Any], where: str, keys: Collection[str], unit: str = "") -> None:
    """noise: a Gaussian sigma for each key; dropout is the share of readings lost."""
    noise = e.get("noise")
    if noise is None:
        return
    if not isinstance(noise, dict) or set(noise) - set(keys):
        raise RobotError(f"{where}: noise is {{{', '.join(keys)}}}{unit}")
    for k, v in noise.items():
        if k == "dropout":
            if not _number(v) or not 0 <= v < 1:
                raise RobotError(f"{where}: noise.dropout must be a number in [0, 1)")
        elif not _number(v) or v < 0:
            raise RobotError(f"{where}: noise.{k} must be a number >= 0{unit}")


# -- gps ---------------------------------------------------------------------------------------------------------------
def check_gps(e: dict[str, Any], where: str) -> None:
    """A gps entry: rate (Hz) required; noise {horizontal, vertical}: Gaussian sigmas in m, default 0.
    The origin is the world's (world.yaml's geo_origin), not the robot's."""
    if "origin" in e:
        raise RobotError(
            f"{where}: a gps entry has no origin: the site is the world's (world.yaml's geo_origin, sent as geo_origin)"
        )
    if e.get("rate") is None:
        raise RobotError(f"{where}: a gps entry needs rate: (Hz)")
    _check_noise(e, where, ("horizontal", "vertical"), " (sigma in m)")


def gps_noise(e: dict[str, Any]) -> tuple[float, float]:
    n = e.get("noise") or {}
    return float(n.get("horizontal", 0.0)), float(n.get("vertical", 0.0))


# -- camera and depth --------------------------------------------------------------------------------------------------
CAMERA_DEFAULTS: dict[str, float | int] = {"width": 640, "height": 480, "fov": 90.0}  # an entry without them
CAMERA_PRESETS: dict[str, dict[str, float | int]] = {
    "d455": {"width": 480, "height": 270, "fov": 87.0, "range_min": 0.2, "range_max": 15.0},
    "oak_d": {"width": 480, "height": 270, "fov": 72.0, "range_min": 0.7, "range_max": 12.0},
}
CAMERA_DLSS_MODES: tuple[str, ...] = ("performance", "balanced", "quality", "auto")
CAMERA_DISTORTIONS: dict[str, tuple[int, ...]] = {  # model -> how many coefficients it takes
    "plumb_bob": (4, 5),
    "rational_polynomial": (8, 12),
    "equidistant": (4,),
}


def camera_defaults(e: dict[str, Any]) -> dict[str, float | int]:
    """What a camera / depth entry does not say: its preset's, else CAMERA_DEFAULTS (which has no range)."""
    return CAMERA_PRESETS.get(_word(e.get("preset")) or "", CAMERA_DEFAULTS)


def camera_dlss(e: dict[str, Any]) -> str | None:
    """Optional per-camera DLSS mode (`performance` | `balanced` | `quality` | `auto`), or None for default."""
    mode = _word(e.get("dlss"))
    return mode if mode in CAMERA_DLSS_MODES else None


def camera_distortion(e: dict[str, Any]) -> tuple[str, list[float]]:
    """`(distortion_model, d)` in ROS `CameraInfo` convention; defaults to `('plumb_bob', [0.0]*5)`."""
    dist = e.get("distortion")
    if not isinstance(dist, dict):
        return "plumb_bob", [0.0] * 5
    model = _word(dist.get("model")) or "plumb_bob"
    coeffs = [float(x) for x in dist["d"]]
    if model == "plumb_bob" and len(coeffs) == 4:
        coeffs.append(0.0)
    return model, coeffs


def depth_range_bounds(e: dict[str, Any]) -> tuple[float, float | None]:
    """Effective `(range_min, range_max_or_None)` in metres for a depth entry, using its preset defaults when present."""
    defaults = camera_defaults(e)
    low, high = e.get("range_min"), e.get("range_max")
    low = defaults.get("range_min", 0.0) if low is None else low
    high = defaults.get("range_max") if high is None else high
    return float(low), None if high is None else float(high)


def depth_noise(e: dict[str, Any]) -> tuple[float, float, float]:
    """`(range_m, range_scale, dropout)` of a depth entry, defaulting to all zeros."""
    n = e.get("noise") or {}
    return float(n.get("range", 0.0)), float(n.get("range_scale", 0.0)), float(n.get("dropout", 0.0))


def check_camera(e: dict[str, Any], where: str) -> None:
    """A camera or depth entry: an ideal pinhole (no distortion) of width x height px, given either by `fov`
    (horizontal, degrees, square pixels, centred) or by `intrinsics: {fx, fy, cx, cy}` (pixels, as CameraInfo's K:
    cx, cy default to the image's centre), not both. Optional `preset: d455 | oak_d` supplies hardware defaults;
    `kind: depth` also takes optional `range_min`, `range_max`, and `noise: {range, range_scale, dropout}`."""
    _check_word(e.get("preset"), "preset", CAMERA_PRESETS, where)
    for key in ("width", "height"):
        v = e.get(key)
        if v is not None and (isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= 16384):
            raise RobotError(f"{where}: {key} must be a whole number of pixels in [1, 16384], got {_show(v)}")
    if e.get("fov") is not None:
        if e.get("intrinsics") is not None:
            raise RobotError(f"{where}: give fov or intrinsics, not both (intrinsics: {{fx, fy, cx, cy}} decides fov)")
        if not _number(e["fov"]) or not 1 <= e["fov"] <= 170:
            raise RobotError(f"{where}: fov is the horizontal field of view in degrees [1, 170], got {_show(e['fov'])}")
    if e.get("intrinsics") is not None:
        _check_intrinsics(e["intrinsics"], _camera_size(e), where)
    _check_word(e.get("dlss"), "dlss", CAMERA_DLSS_MODES, where)
    if e.get("distortion") is not None:
        _check_distortion(e["distortion"], where)

    if e.get("kind") == "depth":
        _check_range(e, where, (camera_defaults(e).get("range_min"), camera_defaults(e).get("range_max")))
        _check_noise(e, where, ("range", "range_scale", "dropout"))
        return
    for key in ("range_min", "range_max", "noise"):
        if e.get(key) is not None:
            raise RobotError(f"{where}: {key} is only for kind: depth")


def _camera_size(e: dict[str, Any]) -> tuple[int, int]:
    defaults = camera_defaults(e)
    w, h = e.get("width"), e.get("height")
    return int(defaults["width"] if w is None else w), int(defaults["height"] if h is None else h)


def _check_intrinsics(k: Any, size: tuple[int, int], where: str) -> None:
    if not isinstance(k, dict) or set(k) - {"fx", "fy", "cx", "cy"} or not {"fx", "fy"} <= set(k):
        raise RobotError(f"{where}: intrinsics is {{fx, fy, cx, cy}} in pixels (fx and fy required)")
    for name in ("fx", "fy"):
        if not _number(k[name]) or k[name] <= 0:
            raise RobotError(f"{where}: intrinsics.{name} must be a focal length > 0 in pixels, got {_show(k[name])}")
    for name, most in zip(("cx", "cy"), size):
        if name in k and (not _number(k[name]) or not 0 <= k[name] <= most):
            raise RobotError(f"{where}: intrinsics.{name} must be in [0, {most}] pixels, got {_show(k[name])}")


def _check_distortion(dist: Any, where: str) -> None:
    if not isinstance(dist, dict) or set(dist) - {"model", "d"} or "d" not in dist:
        raise RobotError(f"{where}: distortion is {{model, d}} (d required)")
    _check_word(dist.get("model"), "distortion.model", CAMERA_DISTORTIONS, where)
    model = _word(dist.get("model")) or "plumb_bob"
    lengths = CAMERA_DISTORTIONS[model]
    if not any(_numbers(dist["d"], n) for n in lengths):
        raise RobotError(
            f"{where}: distortion.d for {model} must be a list of {' or '.join(map(str, lengths))} numbers"
        )


def camera_model(e: dict[str, Any]) -> dict[str, float]:
    """The pinhole a camera / depth entry describes: width, height (px), fx, fy, cx, cy (px; CameraInfo's K), and
    hfov, vfov (degrees) through the optical axis' sides (as the image's when centred). Every backend renders this."""
    w, h = _camera_size(e)
    k = e.get("intrinsics")
    if k is not None:
        fx, fy = float(k["fx"]), float(k["fy"])
        cx, cy = float(k.get("cx", w / 2)), float(k.get("cy", h / 2))
    else:
        fx = fy = w / 2 / math.tan(math.radians(float(e.get("fov") or camera_defaults(e)["fov"])) / 2)
        cx, cy = w / 2, h / 2
    return {
        "width": w,
        "height": h,
        "fx": fx,
        "fy": fy,
        "cx": cx,
        "cy": cy,
        "hfov": math.degrees(2 * math.atan(w / 2 / fx)),
        "vfov": math.degrees(2 * math.atan(h / 2 / fy)),
    }


# -- lidar -------------------------------------------------------------------------------------------------------------
LIVOX_PATTERNS: tuple[str, ...] = ("mid360", "avia", "horizon", "hap", "mid40", "mid70", "tele")
LIDAR_RANGES: dict[str, tuple[float, float]] = {  # pattern -> its range_min and range_max (m) when not given
    "grid": (0.1, 30.0),
    "mid360": (0.1, 70.0),
    "avia": (0.1, 200.0),
    "horizon": (0.1, 200.0),
    "hap": (0.1, 200.0),
    "mid40": (0.1, 200.0),
    "mid70": (0.1, 90.0),
    "tele": (0.1, 200.0),
    "hdl64": (0.5, 120.0),
    "vlp32": (0.4, 100.0),
    "os128": (0.3, 120.0),
    "bpearl": (0.1, 30.0),
    "height_scanner": (0.0, 20.0),
}
HEIGHT_ALIGN_MODES: tuple[str, ...] = ("yaw", "full", "world")
HEIGHT_SCANNER: dict[str, tuple[Callable[[Any], bool], str]] = {  # the keys only it has: what each must be
    "size": (lambda v: _numbers(v, 2) and min(v) > 0, "[length, width] (> 0)"),
    "resolution": (lambda v: _number(v) and v > 0, "a number > 0"),
    "offset": (lambda v: _numbers(v, 2), "[x, y]"),
    "height": (_number, "a number (m)"),
    "direction": (lambda v: _numbers(v, 3) and sum(x * x for x in v) > 0, "a non-zero [x, y, z] vector"),
    "align": (lambda v: isinstance(v, str) and v in HEIGHT_ALIGN_MODES, f"one of {', '.join(HEIGHT_ALIGN_MODES)}"),
}


def lidar_pattern_name(e: dict[str, Any]) -> str:
    return _word(e.get("pattern")) or "grid"


def lidar_noise(e: dict[str, Any]) -> tuple[float, float, float, float]:
    """`(range_m, range_scale, angle_deg, dropout)` of a lidar entry, defaulting to all zeros."""
    n = e.get("noise") or {}
    return (
        float(n.get("range", 0.0)),
        float(n.get("range_scale", 0.0)),
        float(n.get("angle", 0.0)),
        float(n.get("dropout", 0.0)),
    )


def lidar_range_bounds(e: dict[str, Any]) -> tuple[float, float]:
    """Effective `(range_min, range_max)` in metres for a lidar entry, falling back to its pattern's defaults."""
    low, high = LIDAR_RANGES[lidar_pattern_name(e)]
    return (
        low if e.get("range_min") is None else float(e["range_min"]),
        high if e.get("range_max") is None else float(e["range_max"]),
    )


def check_lidar(e: dict[str, Any], where: str) -> None:
    """A lidar entry: a uniform grid (its field of view centred or from-to), a Livox rolling pattern, a spinning
    preset, or height_scanner; with optional `noise` and `self_occlusion`."""
    _check_word(e.get("pattern"), "pattern", LIDAR_RANGES, where)
    pattern = lidar_pattern_name(e)
    _check_bool(e, "scan", where)
    for key in ("samples", "channels", "downsample"):
        v = e.get(key)
        if v is not None and (isinstance(v, bool) or not isinstance(v, int) or v < 1):
            raise RobotError(f"{where}: {key} must be a whole number >= 1, got {_show(v)}")
    if e.get("scan"):
        if pattern != "grid":
            raise RobotError(f"{where}: scan: true (LaserScan) is only for pattern: grid, not {pattern}")
        if (e.get("channels") or 1) != 1:
            raise RobotError(
                f"{where}: scan: true is a LaserScan, one ring: channels must be 1, not {_show(e['channels'])}"
            )
        if (e.get("downsample") or 1) != 1:
            raise RobotError(f"{where}: scan: true does not support downsample > 1")
    _check_range(e, where, LIDAR_RANGES[pattern])
    _check_fov(
        e,
        where,
        ("fov", "horizontal_fov_min", "horizontal_fov_max"),
        (lambda v: 0 < v <= 360, "(0, 360]"),
        (lambda low, high: low < high and high - low <= 360, "min < max and max - min <= 360"),
    )
    _check_fov(
        e,
        where,
        ("vertical_fov", "vertical_fov_min", "vertical_fov_max"),
        (lambda v: 0 <= v <= 180, "[0, 180]"),
        (lambda low, high: -90 <= low < high <= 90, "-90 <= min < max <= 90"),
    )
    for key, (right, what) in HEIGHT_SCANNER.items():
        if e.get(key) is None:
            continue
        if pattern != "height_scanner":
            raise RobotError(f"{where}: {key} is only for pattern: height_scanner")
        if not right(e[key]):
            raise RobotError(f"{where}: {key} must be {what}, got {_show(e[key])}")
    _check_bool(e, "self_occlusion", where)
    _check_noise(e, where, ("range", "range_scale", "angle", "dropout"))


def _check_fov(
    e: dict[str, Any],
    where: str,
    keys: tuple[str, str, str],
    whole: tuple[Callable[[Any], bool], str],
    pair: tuple[Callable[[Any, Any], bool], str],
) -> None:
    """A field of view in degrees, by its width (keys[0]) or from one angle to another (keys[1], keys[2])."""
    (width, low, high), (v, a, b) = keys, (e.get(k) for k in keys)
    if v is not None and (a is not None or b is not None):
        raise RobotError(f"{where}: give {width} or {low}/{high}, not both")
    if (a is None) != (b is None):
        raise RobotError(f"{where}: {low} and {high} must be given together")
    if v is not None and not (_number(v) and whole[0](v)):
        raise RobotError(f"{where}: {width} must be degrees in {whole[1]}, got {_show(v)}")
    if a is not None and not (_number(a) and _number(b) and pair[0](a, b)):
        raise RobotError(f"{where}: {low} and {high} must satisfy {pair[1]}")


# -- the kinds ---------------------------------------------------------------------------------------------------------
def _check_joints(e: dict[str, Any], where: str) -> None:
    joints = e.get("joints")
    if not (isinstance(joints, list) and joints and all(isinstance(j, str) for j in joints)):
        raise RobotError(f"{where}: a {e['kind']} entry needs joints: (a list of joint names)")


def _check_custom(e: dict[str, Any], where: str) -> None:
    if e.get("type") is None:
        raise RobotError(f"{where}: a custom entry needs type: (pkg/msg/Name)")
    if not isinstance(e["type"], str) or "/msg/" not in e["type"]:
        raise RobotError(f"{where}: type is a message type pkg/msg/Name, not {_show(e['type'])}")


@dataclass(frozen=True)
class Kind:
    """A kind of sensor or actuator (sim-protocol.md)."""

    type: str | None  # its message type; None: the entry's own (type:)
    check: Callable[[dict[str, Any], str], None] | None = None  # (entry, where): raises RobotError


SENSORS: dict[str, Kind] = {
    "imu": Kind("sensor_msgs/msg/Imu"),
    "camera": Kind("sensor_msgs/msg/Image", check_camera),
    "depth": Kind("sensor_msgs/msg/Image", check_camera),
    "lidar": Kind("sensor_msgs/msg/PointCloud2", check_lidar),
    "joint_state": Kind("sensor_msgs/msg/JointState", _check_joints),
    "odometry": Kind("nav_msgs/msg/Odometry"),
    "gps": Kind("sensor_msgs/msg/NavSatFix", check_gps),
    "custom": Kind(None, _check_custom),
}
ACTUATORS: dict[str, Kind] = {
    "joint_position": Kind("sensor_msgs/msg/JointState", _check_joints),
    "joint_velocity": Kind("sensor_msgs/msg/JointState", _check_joints),
    "joint_effort": Kind("sensor_msgs/msg/JointState", _check_joints),
    "base_twist": Kind("geometry_msgs/msg/Twist"),
    "custom": Kind(None, _check_custom),
}


def sensor_type(e: dict[str, Any]) -> str:
    if e["kind"] == "lidar" and e.get("scan"):
        return "sensor_msgs/msg/LaserScan"
    return SENSORS[e["kind"]].type or e["type"]


def actuator_type(e: dict[str, Any]) -> str:
    return ACTUATORS[e["kind"]].type or e["type"]


# -- hardware ----------------------------------------------------------------------------------------------------------
# The units a hardware number may carry (sim-protocol.md); "1" is no unit
UNITS = ("m", "cm", "mm", "rad", "deg", "s", "ms", "kg", "m/s", "rad/s", "rpm", "N", "N*m", "A", "V", "Hz", "1")
HW_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def check_hardware(section: Any, path: str = "robot.yaml") -> dict[str, dict[str, Any]] | None:
    """robot.yaml's `hardware:`: name -> {value, unit, doc}. A value is a number, a bool, a
    string or a list of numbers; a number (and a list, one unit for all) has a unit from UNITS, a
    bool or a string has none; doc is optional text. Returns the entries as written (values as YAML
    parsed them, doc absent when the file has none); None when there is no section."""
    if section is None:
        return None
    if not isinstance(section, dict):
        raise RobotError(f"{path}: hardware must be a map: name -> {{value, unit, doc}}")
    out: dict[str, dict[str, Any]] = {}
    for n, e in section.items():
        where = f"{path}: hardware.{n}"
        if not isinstance(n, str) or not HW_NAME.match(n):
            raise RobotError(f"{where}: a name is a letter or _ then letters, digits or _")
        if not isinstance(e, dict) or "value" not in e:
            raise RobotError(f"{where}: an entry is {{value, unit, doc}}")
        extra = sorted(set(e) - {"value", "unit", "doc"})
        if extra:
            raise RobotError(f"{where}: unknown key '{extra[0]}' (an entry has value, unit, doc)")
        v, unit = e["value"], e.get("unit")
        if unit == 1 and not isinstance(unit, bool):
            unit = "1"  # `unit: 1` is YAML's number 1: no unit
        if "doc" in e and not isinstance(e["doc"], str):
            raise RobotError(f"{where}: doc is text")
        if _number(v) or (isinstance(v, list) and v and all(_number(x) for x in v)):
            if unit is None:
                raise RobotError(f"{where}: a number needs a unit, one of {' '.join(UNITS)} (1: no unit)")
            if unit not in UNITS:
                raise RobotError(f"{where}: unit {_show(unit)} is not one of {' '.join(UNITS)}")
        elif isinstance(v, (bool, str)):
            if unit is not None:
                raise RobotError(f"{where}: a {'bool' if isinstance(v, bool) else 'string'} has no unit")
        elif isinstance(v, list):
            raise RobotError(f"{where}: a list holds numbers only, at least one")
        else:
            raise RobotError(f"{where}: value must be a number, a bool, a string or a list of numbers")
        out[n] = {
            "value": v,
            **({"unit": unit} if unit is not None else {}),
            **({"doc": e["doc"]} if "doc" in e else {}),
        }
    return out


# -- the file ----------------------------------------------------------------------------------------------------------
def check_robot(
    doc: Any,
    path: str = "robot.yaml",
    *,
    model_suffixes: tuple[str, ...] = MODEL_SUFFIXES,
) -> dict[str, Any]:
    """Check a parsed robot.yaml. Returns the robot as a dict (`warnings`: the entries skipped for a kind this
    world does not know, a line each); raises RobotError."""
    if not isinstance(doc, dict):
        raise RobotError(f"{path}: expected a map at the top")
    if doc.get("fw_robot") is None:
        raise RobotError(f"{path}: fw_robot is required (fw_robot: {FW_ROBOT_SUPPORTED[0]})")
    if doc["fw_robot"] not in FW_ROBOT_SUPPORTED or isinstance(doc["fw_robot"], bool):
        reads = " or ".join(map(str, FW_ROBOT_SUPPORTED))
        raise RobotError(f"{path}: fw_robot is {_show(doc['fw_robot'])}, this world reads fw_robot: {reads}")
    name = doc.get("name")
    if name is None:
        raise RobotError(f"{path}: name is required: the robot's kind, e.g. name: rover")
    if not isinstance(name, str) or not NAME.match(name):
        raise RobotError(
            f"{path}: name {_show(name)}: {ROBOT_NAME_RULE} (its folder under {ROBOTS_ROOT} is named so too)"
        )
    model = doc.get("model")
    if not isinstance(model, str) or not model.lower().endswith(model_suffixes):
        if tuple(model_suffixes) == MODEL_SUFFIXES:
            allowed = ".urdf or .usd"
        elif len(model_suffixes) == 1:
            allowed = model_suffixes[0]
        else:
            allowed = f"{', '.join(model_suffixes[:-1])} or {model_suffixes[-1]}"
        raise RobotError(f"{path}: model must be a {allowed} file, got {_show(model)}")

    seen: set[str] = set()
    warnings: list[str] = []
    sensors = _check_entries(doc.get("sensors"), SENSORS, f"{path}: sensors", seen, warnings)
    actuators = _check_entries(doc.get("actuators"), ACTUATORS, f"{path}: actuators", seen, warnings)
    truth = doc.get("truth")
    truth = [] if truth is None else truth
    if not isinstance(truth, list) or not all(isinstance(t, str) or _number(t) for t in truth):
        raise RobotError(f"{path}: truth is a list of links, e.g. [base_link]")
    truth = [str(t) for t in truth]
    for i, link in enumerate(truth):
        if link in truth[:i]:
            raise RobotError(f"{path}: truth.{link}: the name is used twice")
    hardware = check_hardware(doc.get("hardware"), path)
    path = os.path.abspath(path)
    return {
        "name": name,
        "fw_robot": doc["fw_robot"],
        "path": path,
        "model": os.path.join(os.path.dirname(path), model),
        "sensors": sensors,
        "actuators": actuators,
        "truth": truth,
        "hardware": hardware,
        "warnings": warnings,
        "doc": doc,
    }


def _check_entries(
    section: Any, kinds: dict[str, Kind], where: str, seen: set[str], warnings: list[str]
) -> dict[str, dict[str, Any]]:
    """robot.yaml's sensors or actuators. seen: the names used so far; warnings gets a line per entry skipped."""
    if section is None:
        return {}
    if not isinstance(section, dict):
        raise RobotError(f"{where} must be a map: name -> {{kind: ...}}")
    out: dict[str, dict[str, Any]] = {}
    for key, e in section.items():
        n, at = str(key), f"{where}.{key}"
        if not NAME.match(n):
            raise RobotError(f"{at}: {NAME_RULE}")
        if n in seen:
            raise RobotError(f"{at}: the name is used twice")
        seen.add(n)
        kind = e.get("kind") if isinstance(e, dict) else None
        if not isinstance(kind, str):
            raise RobotError(f"{at}: kind must be one of {', '.join(kinds)}")
        if kind not in kinds:
            warnings.append(f"{at} is skipped: this fw_sim does not know the kind {kind} ({', '.join(kinds)})")
            continue
        rate = e.get("rate")
        if rate is not None and (not _number(rate) or rate <= 0):
            raise RobotError(f"{at}: rate must be a positive number of Hz")
        check = kinds[kind].check
        if check:
            check(e, at)
        out[n] = dict(e)
    return out


def load_robot(path: str, *, model_suffixes: tuple[str, ...] = MODEL_SUFFIXES) -> dict[str, Any]:
    """Read and check the robot.yaml at `path`. Raises RobotError naming the problem."""
    import yaml

    try:
        with open(path) as f:
            doc = yaml.safe_load(f)
    except OSError as e:
        raise RobotError(f"{path}: {e.strerror}") from e
    except yaml.YAMLError as e:
        raise RobotError(f"{path}: not YAML: {e}") from e
    robot = check_robot(doc, path, model_suffixes=model_suffixes)
    folder = os.path.dirname(robot["path"])
    if os.path.dirname(folder) == ROBOTS_ROOT and os.path.basename(folder) != robot["name"]:
        raise RobotError(
            f"{path}: a robot under the robots root is in a folder named as its name: "
            f"rename the folder to {robot['name']}, or the robot to {os.path.basename(folder)}"
        )
    if os.path.relpath(robot["model"], folder).startswith(".."):
        raise RobotError(
            f"{path}: model {doc['model']} is outside the robot's folder; a robot repository holds its own model"
        )
    if not os.path.isfile(robot["model"]):
        raise RobotError(f"{path}: model {doc['model']} not found")
    for w in robot["warnings"]:
        print(f"[fw_sim] {w}", flush=True)  # the extension shows the world's output in its log
    return robot


def robot_dir(robot: dict[str, Any]) -> str | None:
    """The robot's folder when it is the robots root's (/robots/<name>, the same path on fw's side), else None."""
    d = os.path.dirname(robot["path"])
    return d if d == f"{ROBOTS_ROOT}/{robot['name']}" else None
