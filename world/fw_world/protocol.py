"""The fw simulator protocol, world side: everything that does not need Isaac Sim.

The contract is fw's docs/reference/sim-protocol.md (proto: 1, fw_robot: 1 and 2). This module reads and
checks robot.yaml, builds the /fw_sim/world message, checks a hello, and decides which steps a
topic publishes at. It imports neither Isaac nor ROS, so it is tested on its own
(tests/test_protocol.py). The behaviour follows fw's reference world, tools/fw_sim_mock.py.
"""

from __future__ import annotations

import json
import math
import os
import re
from collections.abc import Iterable
from typing import Any

from .common import is_finite_number as _number
from .common import parse_vec3

PROTO = 1
# Additive fields an old reader ignores. 1: instances[].hardware and robot_dir (D10), geo_origin (gps); 2: in lockstep,
# sent in reset and links in ready
PROTO_MINOR = 2
FW_ROBOT = 2  # the newest format of robot.yaml; from it on an entry of a kind not known here is skipped, with a warning
FW_ROBOT_SUPPORTED = (1, 2)
# The protocol's topics (sim-protocol.md, the table of control messages): name -> (latched, depth). All are
# reliable; a latched one is transient_local, the others volatile. fw's mock world has the same table (TOPICS in
# tools/fw_sim_mock.py); tests/check_contract.py compares this one with it and with the table in sim-protocol.md.
TOPICS = {
    "/fw_sim/world": (True, 1),
    "/fw_sim/hello": (True, 100),
    "/fw_sim/control": (False, 10),
    "/fw_sim/status": (False, 100),
    "/fw_sim/step": (True, 1),
    "/fw_sim/done": (False, 100),
    "/clock": (False, 1),
}
# The instances' data topics (sensors, truth, commands): reliable, volatile, keep_last DATA_DEPTH in both modes
# (sim-protocol.md: realtime too, since 2026-11-28); the depth holds at least one step's messages of a topic
DATA_DEPTH = 10
ROS_DISTRO = "humble"
MODES = ("realtime", "lockstep")  # the world runs in the one the connecting fw launch says in its hello
NAME = re.compile(r"^[a-z0-9_]+$")  # robot.yaml's name, its entries' names, instance names (sim-protocol.md)

SENSOR_TYPES = {
    "imu": "sensor_msgs/msg/Imu",
    "camera": "sensor_msgs/msg/Image",
    "depth": "sensor_msgs/msg/Image",
    "lidar": "sensor_msgs/msg/PointCloud2",
    "joint_state": "sensor_msgs/msg/JointState",
    "odometry": "nav_msgs/msg/Odometry",
    "gps": "sensor_msgs/msg/NavSatFix",
    "custom": None,
}
ACTUATOR_TYPES = {
    "joint_position": "sensor_msgs/msg/JointState",
    "joint_velocity": "sensor_msgs/msg/JointState",
    "joint_effort": "sensor_msgs/msg/JointState",
    "base_twist": "geometry_msgs/msg/Twist",
    "custom": None,
}
MODEL_SUFFIXES = (".urdf", ".usd", ".usda", ".usdc")
ROBOTS_ROOT = "/robots"  # the robots root, mounted read-only: /robots/<name> (D10)
# D10 hard rule 4: the units a hardware number may carry; "1" is no unit
UNITS = ("m", "cm", "mm", "rad", "deg", "s", "ms", "kg", "m/s", "rad/s", "rpm", "N", "N*m", "A", "V", "Hz", "1")
HW_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# What a name that breaks NAME is told, in fw's words (fw::is_robot_name's messages), so both windows say the same
ROBOT_NAME_RULE = "a robot's name uses only a-z, 0-9 and _"  # robot.yaml's name, an instance's name
NAME_RULE = "a name uses only a-z, 0-9 and _"  # a sensor's or an actuator's name


class RobotError(ValueError):
    """A robot.yaml (or its folder) that breaks a rule: a refusal with its reason (the control channel
    answers ValueError with the message, without a traceback)."""


def load_robot(path: str, *, model_suffixes: tuple[str, ...] | None = None) -> dict[str, Any]:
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


GEO_ORIGIN = (47.3977, 8.5456, 488.0)  # the world's default WGS84 point of its (0, 0, 0)


def check_gps(e: dict[str, Any], where: str) -> None:
    """A gps entry: rate (Hz) required; noise {horizontal, vertical}: Gaussian sigmas in m, default 0.
    The origin is the world's (--geo-origin, sent as geo_origin), not the robot's."""
    if "origin" in e:
        raise RobotError(
            f"{where}: a gps entry has no origin: the site is the world's (world.yaml's geo_origin, sent as geo_origin)"
        )
    if e.get("rate") is None:
        raise RobotError(f"{where}: a gps entry needs rate: (Hz)")
    noise = e.get("noise", {})
    if not isinstance(noise, dict) or set(noise) - {"horizontal", "vertical"}:
        raise RobotError(f"{where}: noise is {{horizontal, vertical}} (sigma in m)")
    for k, v in noise.items():
        if not _number(v) or v < 0:
            raise RobotError(f"{where}: noise.{k} must be a number >= 0 (sigma in m)")


CAMERA_WIDTH, CAMERA_HEIGHT, CAMERA_FOV = 640, 480, 90.0  # a camera / depth entry without them
CAMERA_PRESETS: dict[str, dict[str, float | int]] = {
    "d455": {"width": 480, "height": 270, "fov": 87.0, "range_min": 0.2, "range_max": 15.0},
    "oak_d": {"width": 480, "height": 270, "fov": 72.0, "range_min": 0.7, "range_max": 12.0},
}
CAMERA_DLSS_MODES: tuple[str, ...] = ("performance", "balanced", "quality", "auto")
CAMERA_DISTORTION_MODELS: tuple[str, ...] = ("plumb_bob", "rational_polynomial", "equidistant")
CAMERA_DISTORTION_LENGTHS: dict[str, tuple[int, ...]] = {
    "plumb_bob": (4, 5),
    "rational_polynomial": (8, 12),
    "equidistant": (4,),
}
DEPTH_NOISE_KEYS: tuple[str, ...] = ("range", "range_scale", "dropout")
DEPTH_ONLY_KEYS: tuple[str, ...] = ("range_min", "range_max", "noise")


def camera_preset(e: dict[str, Any]) -> dict[str, float | int] | None:
    raw = e.get("preset")
    if not isinstance(raw, str):
        return None
    return CAMERA_PRESETS.get(raw.strip().lower())


def camera_dlss(e: dict[str, Any]) -> str | None:
    """Optional per-camera DLSS mode (`performance` | `balanced` | `quality` | `auto`), or None for default."""
    raw = e.get("dlss")
    if not isinstance(raw, str):
        return None
    mode = raw.strip().lower()
    return mode if mode in CAMERA_DLSS_MODES else None


def camera_distortion(e: dict[str, Any]) -> tuple[str, list[float]]:
    """`(distortion_model, d)` in ROS `CameraInfo` convention; defaults to `('plumb_bob', [0.0]*5)`."""
    dist = e.get("distortion")
    if not isinstance(dist, dict):
        return "plumb_bob", [0.0] * 5
    raw_model = dist.get("model")
    model = "plumb_bob" if raw_model is None else str(raw_model).strip().lower()
    coeffs = [float(x) for x in dist["d"]]
    if model == "plumb_bob" and len(coeffs) == 4:
        coeffs.append(0.0)
    return model, coeffs


def depth_range_bounds(e: dict[str, Any]) -> tuple[float, float | None]:
    """Effective `(range_min, range_max_or_None)` in metres for a depth entry, using its preset defaults when present."""
    preset = camera_preset(e)
    dmin = float(preset["range_min"]) if preset is not None else 0.0
    dmax: float | None = float(preset["range_max"]) if preset is not None else None
    rmin = float(e["range_min"]) if e.get("range_min") is not None else dmin
    rmax = float(e["range_max"]) if e.get("range_max") is not None else dmax
    return rmin, rmax


def depth_noise(e: dict[str, Any]) -> tuple[float, float, float]:
    """`(range_m, range_scale, dropout)` of a depth entry, defaulting to all zeros."""
    n = e.get("noise") or {}
    return float(n.get("range", 0.0)), float(n.get("range_scale", 0.0)), float(n.get("dropout", 0.0))


def check_camera(e: dict[str, Any], where: str) -> None:
    """A camera or depth entry: an ideal pinhole (no distortion) of width x height px, given either by `fov`
    (horizontal, degrees, square pixels, centred) or by `intrinsics: {fx, fy, cx, cy}` (pixels, as CameraInfo's K:
    cx, cy default to the image's centre), not both. Optional `preset: d455 | oak_d` supplies hardware defaults;
    `kind: depth` also takes optional `range_min`, `range_max`, and `noise: {range, range_scale, dropout}`."""
    raw_preset = e.get("preset")
    preset: dict[str, float | int] | None = None
    if raw_preset is not None:
        if not isinstance(raw_preset, str) or raw_preset.strip().lower() not in CAMERA_PRESETS:
            raise RobotError(f"{where}: preset must be one of {', '.join(CAMERA_PRESETS)}, got {_show(raw_preset)}")
        preset = CAMERA_PRESETS[raw_preset.strip().lower()]

    dflt_w = int(preset["width"]) if preset is not None else CAMERA_WIDTH
    dflt_h = int(preset["height"]) if preset is not None else CAMERA_HEIGHT
    for key, default in (("width", dflt_w), ("height", dflt_h)):
        v = e.get(key, default)
        if isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= 16384:
            raise RobotError(f"{where}: {key} must be a whole number of pixels in [1, 16384], got {_show(v)}")
    if "fov" in e:
        if "intrinsics" in e:
            raise RobotError(f"{where}: give fov or intrinsics, not both (intrinsics: {{fx, fy, cx, cy}} decides fov)")
        if not _number(e["fov"]) or not 1 <= e["fov"] <= 170:
            raise RobotError(f"{where}: fov is the horizontal field of view in degrees [1, 170], got {_show(e['fov'])}")
    k = e.get("intrinsics")
    if k is not None:
        if not isinstance(k, dict) or set(k) - {"fx", "fy", "cx", "cy"} or not {"fx", "fy"} <= set(k):
            raise RobotError(f"{where}: intrinsics is {{fx, fy, cx, cy}} in pixels (fx and fy required)")
        for name in ("fx", "fy"):
            if not _number(k[name]) or k[name] <= 0:
                raise RobotError(
                    f"{where}: intrinsics.{name} must be a focal length > 0 in pixels, got {_show(k[name])}"
                )
        for name, size in (("cx", e.get("width", dflt_w)), ("cy", e.get("height", dflt_h))):
            if name in k and (not _number(k[name]) or not 0 <= k[name] <= size):
                raise RobotError(f"{where}: intrinsics.{name} must be in [0, {size}] pixels, got {_show(k[name])}")

    raw_dlss = e.get("dlss")
    if raw_dlss is not None and (not isinstance(raw_dlss, str) or raw_dlss.strip().lower() not in CAMERA_DLSS_MODES):
        raise RobotError(f"{where}: dlss must be one of {', '.join(CAMERA_DLSS_MODES)}, got {_show(raw_dlss)}")

    dist = e.get("distortion")
    if dist is not None:
        if not isinstance(dist, dict) or set(dist) - {"model", "d"} or "d" not in dist:
            raise RobotError(f"{where}: distortion is {{model, d}} (d required)")
        raw_model = dist.get("model")
        if raw_model is None:
            model = "plumb_bob"
        elif not isinstance(raw_model, str) or raw_model.strip().lower() not in CAMERA_DISTORTION_MODELS:
            raise RobotError(
                f"{where}: distortion.model must be one of {', '.join(CAMERA_DISTORTION_MODELS)}, got {_show(raw_model)}"
            )
        else:
            model = raw_model.strip().lower()
        coeffs = dist["d"]
        allowed = CAMERA_DISTORTION_LENGTHS[model]
        if not isinstance(coeffs, list) or len(coeffs) not in allowed or not all(_number(x) for x in coeffs):
            lens_str = " or ".join(str(n) for n in allowed)
            raise RobotError(f"{where}: distortion.d for {model} must be a list of {lens_str} numbers")

    if e.get("kind") != "depth":
        for key in DEPTH_ONLY_KEYS:
            if key in e and e[key] is not None:
                raise RobotError(f"{where}: {key} is only for kind: depth")
        return

    if "range_min" in e and e["range_min"] is not None and (not _number(e["range_min"]) or e["range_min"] < 0):
        raise RobotError(f"{where}: range_min must be a number >= 0, got {_show(e['range_min'])}")
    if "range_max" in e and e["range_max"] is not None and (not _number(e["range_max"]) or e["range_max"] <= 0):
        raise RobotError(f"{where}: range_max must be a number > 0, got {_show(e['range_max'])}")
    rmin, rmax = depth_range_bounds(e)
    if rmax is not None and rmin >= rmax:
        raise RobotError(f"{where}: range_min must be less than range_max")

    if "noise" in e and e["noise"] is not None:
        noise = e["noise"]
        if not isinstance(noise, dict) or set(noise) - set(DEPTH_NOISE_KEYS):
            raise RobotError(f"{where}: noise is {{range, range_scale, dropout}}")
        for nk, nv in noise.items():
            if nk == "dropout":
                if not _number(nv) or not 0 <= nv < 1:
                    raise RobotError(f"{where}: noise.dropout must be a number in [0, 1)")
            elif not _number(nv) or nv < 0:
                raise RobotError(f"{where}: noise.{nk} must be a number >= 0")


def camera_model(e: dict[str, Any]) -> dict[str, float]:
    """The pinhole a camera / depth entry describes: width, height (px), fx, fy, cx, cy (px; CameraInfo's K), and
    hfov, vfov (degrees) through the optical axis' sides (as the image's when centred). Every backend renders this."""
    preset = camera_preset(e)
    dflt_w = int(preset["width"]) if preset is not None else CAMERA_WIDTH
    dflt_h = int(preset["height"]) if preset is not None else CAMERA_HEIGHT
    dflt_fov = float(preset["fov"]) if preset is not None else CAMERA_FOV
    w, h = int(e.get("width", dflt_w)), int(e.get("height", dflt_h))
    k = e.get("intrinsics")
    if k is not None:
        fx, fy = float(k["fx"]), float(k["fy"])
        cx, cy = float(k.get("cx", w / 2)), float(k.get("cy", h / 2))
    else:
        fx = fy = w / 2 / math.tan(math.radians(float(e.get("fov") or dflt_fov)) / 2)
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


def gps_noise(e: dict[str, Any]) -> tuple[float, float]:
    n = e.get("noise") or {}
    return float(n.get("horizontal", 0.0)), float(n.get("vertical", 0.0))


LIDAR_PATTERNS: tuple[str, ...] = (
    "grid",
    "mid360",
    "avia",
    "horizon",
    "hap",
    "mid40",
    "mid70",
    "tele",
    "hdl64",
    "vlp32",
    "os128",
    "bpearl",
    "height_scanner",
)
LIVOX_PATTERNS: tuple[str, ...] = ("mid360", "avia", "horizon", "hap", "mid40", "mid70", "tele")
HEIGHT_ALIGN_MODES: tuple[str, ...] = ("yaw", "full", "world")
LIDAR_HEIGHT_KEYS: tuple[str, ...] = ("size", "resolution", "offset", "height", "direction", "align")
LIDAR_NOISE_KEYS: tuple[str, ...] = ("range", "range_scale", "angle", "dropout")
LIDAR_DEFAULT_RANGES: dict[str, tuple[float, float]] = {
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


def lidar_pattern_name(e: dict[str, Any]) -> str:
    raw = e.get("pattern")
    return "grid" if raw is None else str(raw).strip().lower()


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
    dmin, dmax = LIDAR_DEFAULT_RANGES.get(lidar_pattern_name(e), (0.1, 30.0))
    rmin = float(e["range_min"]) if e.get("range_min") is not None else dmin
    rmax = float(e["range_max"]) if e.get("range_max") is not None else dmax
    return rmin, rmax


def check_lidar(e: dict[str, Any], where: str) -> None:
    """A lidar entry: uniform grid (symmetric or asymmetric FOV), Livox rolling pattern, spinning preset,
    or height_scanner, with optional `noise` and `self_occlusion`. Checked identically by robot_yaml.ts."""
    raw_pat = e.get("pattern")
    if raw_pat is None:
        pat = "grid"
    elif not isinstance(raw_pat, str) or raw_pat.strip().lower() not in LIDAR_PATTERNS:
        raise RobotError(f"{where}: pattern must be one of {', '.join(LIDAR_PATTERNS)}, got {_show(raw_pat)}")
    else:
        pat = raw_pat.strip().lower()

    if "scan" in e and e["scan"] is not None and not isinstance(e["scan"], bool):
        raise RobotError(f"{where}: scan must be true or false, got {_show(e['scan'])}")

    for key in ("samples", "channels", "downsample"):
        if key in e and e[key] is not None:
            v = e[key]
            if isinstance(v, bool) or not isinstance(v, int) or v < 1:
                raise RobotError(f"{where}: {key} must be a whole number >= 1, got {_show(v)}")

    if e.get("scan"):
        if pat != "grid":
            raise RobotError(f"{where}: scan: true (LaserScan) is only for pattern: grid, not {pat}")
        ch = e.get("channels", 1)
        if ch != 1:
            raise RobotError(f"{where}: scan: true is a LaserScan, one ring: channels must be 1, not {_show(ch)}")
        if e.get("downsample") is not None and e["downsample"] != 1:
            raise RobotError(f"{where}: scan: true does not support downsample > 1")

    if "range_min" in e and e["range_min"] is not None:
        v = e["range_min"]
        if not _number(v) or v < 0:
            raise RobotError(f"{where}: range_min must be a number >= 0, got {_show(v)}")
    if "range_max" in e and e["range_max"] is not None:
        v = e["range_max"]
        if not _number(v) or v <= 0:
            raise RobotError(f"{where}: range_max must be a number > 0, got {_show(v)}")
    dmin, dmax = LIDAR_DEFAULT_RANGES[pat]
    given_min, given_max = e.get("range_min"), e.get("range_max")
    rmin = float(given_min) if given_min is not None else dmin
    rmax = float(given_max) if given_max is not None else dmax
    if rmin >= rmax:
        raise RobotError(f"{where}: range_min must be less than range_max")

    has_hmin = e.get("horizontal_fov_min") is not None
    has_hmax = e.get("horizontal_fov_max") is not None
    if e.get("fov") is not None and (has_hmin or has_hmax):
        raise RobotError(f"{where}: give fov or horizontal_fov_min/horizontal_fov_max, not both")
    if has_hmin != has_hmax:
        raise RobotError(f"{where}: horizontal_fov_min and horizontal_fov_max must be given together")
    if e.get("fov") is not None and (not _number(e["fov"]) or not 0 < e["fov"] <= 360):
        raise RobotError(f"{where}: fov must be degrees in (0, 360], got {_show(e['fov'])}")
    if has_hmin and has_hmax:
        hmin, hmax = e["horizontal_fov_min"], e["horizontal_fov_max"]
        if not (_number(hmin) and _number(hmax) and hmin < hmax and hmax - hmin <= 360):
            raise RobotError(
                f"{where}: horizontal_fov_min and horizontal_fov_max must satisfy min < max and max - min <= 360"
            )

    has_vmin = e.get("vertical_fov_min") is not None
    has_vmax = e.get("vertical_fov_max") is not None
    if e.get("vertical_fov") is not None and (has_vmin or has_vmax):
        raise RobotError(f"{where}: give vertical_fov or vertical_fov_min/vertical_fov_max, not both")
    if has_vmin != has_vmax:
        raise RobotError(f"{where}: vertical_fov_min and vertical_fov_max must be given together")
    if e.get("vertical_fov") is not None and (not _number(e["vertical_fov"]) or not 0 <= e["vertical_fov"] <= 180):
        raise RobotError(f"{where}: vertical_fov must be degrees in [0, 180], got {_show(e['vertical_fov'])}")
    if has_vmin and has_vmax:
        vmin, vmax = e["vertical_fov_min"], e["vertical_fov_max"]
        if not (_number(vmin) and _number(vmax) and -90 <= vmin < vmax <= 90):
            raise RobotError(f"{where}: vertical_fov_min and vertical_fov_max must satisfy -90 <= min < max <= 90")

    if pat != "height_scanner":
        for k in LIDAR_HEIGHT_KEYS:
            if k in e and e[k] is not None:
                raise RobotError(f"{where}: {k} is only for pattern: height_scanner")
    else:
        if "size" in e and e["size"] is not None:
            sz = e["size"]
            if not (isinstance(sz, list) and len(sz) == 2 and all(_number(x) and x > 0 for x in sz)):
                raise RobotError(f"{where}: size must be [length, width] (> 0)")
        if "resolution" in e and e["resolution"] is not None and (not _number(e["resolution"]) or e["resolution"] <= 0):
            raise RobotError(f"{where}: resolution must be a number > 0")
        if "offset" in e and e["offset"] is not None:
            off = e["offset"]
            if not (isinstance(off, list) and len(off) == 2 and all(_number(x) for x in off)):
                raise RobotError(f"{where}: offset must be [x, y]")
        if "height" in e and e["height"] is not None and not _number(e["height"]):
            raise RobotError(f"{where}: height must be a number (m)")
        if "direction" in e and e["direction"] is not None:
            d = e["direction"]
            if not (isinstance(d, list) and len(d) == 3 and all(_number(x) for x in d) and sum(x * x for x in d) > 0):
                raise RobotError(f"{where}: direction must be a non-zero [x, y, z] vector")
        align = e.get("align")
        if align is not None and (not isinstance(align, str) or align not in HEIGHT_ALIGN_MODES):
            raise RobotError(f"{where}: align must be one of {', '.join(HEIGHT_ALIGN_MODES)}, got {_show(align)}")

    if "self_occlusion" in e and e["self_occlusion"] is not None and not isinstance(e["self_occlusion"], bool):
        raise RobotError(f"{where}: self_occlusion must be true or false, got {_show(e['self_occlusion'])}")

    if "noise" in e and e["noise"] is not None:
        noise = e["noise"]
        if not isinstance(noise, dict) or set(noise) - set(LIDAR_NOISE_KEYS):
            raise RobotError(f"{where}: noise is {{range, range_scale, angle, dropout}}")
        for k, v in noise.items():
            if k == "dropout":
                if not _number(v) or not 0 <= v < 1:
                    raise RobotError(f"{where}: noise.dropout must be a number in [0, 1)")
            elif not _number(v) or v < 0:
                raise RobotError(f"{where}: noise.{k} must be a number >= 0")


def check_geo_origin(lat: Any, lon: Any, alt: Any) -> tuple[float, float, float]:
    """Raises ValueError unless (lat, lon, alt) is a WGS84 point: lat in [-90, 90], lon in [-180, 180]."""
    if not all(_number(x) for x in (lat, lon, alt)) or not -90 <= lat <= 90 or not -180 <= lon <= 180:
        raise ValueError(
            f"geo origin ({lat}, {lon}, {alt}): need lat in [-90, 90], lon in [-180, 180], alt a number (m)"
        )
    return float(lat), float(lon), float(alt)


FW_WORLD = 1  # default world.yaml version; world_spec accepts fw_world 1 and 2
FW_WORLD_SUPPORTED = (1, 2)


def object_spec(name: str, o: Any) -> dict[str, Any]:
    """Validate one object entry of WorldIR (box, cylinder, sphere, plane, file, or group)."""
    if not isinstance(o, dict):
        raise ValueError(f"objects.{name} must be an object map")
    out: dict[str, Any] = {"position": parse_vec3(o.get("position", [0, 0, 0]), f"objects.{name}.position")}
    if "box" in o:
        out["box"] = parse_vec3(o["box"], f"objects.{name}.box", True)
    elif "cylinder" in o:
        c = o["cylinder"]
        if isinstance(c, list) and len(c) == 2 and all(_number(x) and x > 0 for x in c):
            out["cylinder"] = {"radius": float(c[0]), "height": float(c[1])}
        elif (
            isinstance(c, dict)
            and _number(c.get("radius"))
            and c["radius"] > 0
            and _number(c.get("height"))
            and c["height"] > 0
        ):
            out["cylinder"] = {"radius": float(c["radius"]), "height": float(c["height"])}
        else:
            raise ValueError(f"objects.{name}.cylinder must be {{radius, height}} (> 0), got {c!r}")
    elif "sphere" in o:
        s = o["sphere"]
        if _number(s) and s > 0:
            out["sphere"] = {"radius": float(s)}
        elif isinstance(s, dict) and _number(s.get("radius")) and s["radius"] > 0:
            out["sphere"] = {"radius": float(s["radius"])}
        else:
            raise ValueError(f"objects.{name}.sphere must be positive radius or {{radius}}, got {s!r}")
    elif "plane" in o:
        p = o["plane"]
        if not (isinstance(p, list) and len(p) == 2 and all(_number(x) and x > 0 for x in p)):
            raise ValueError(f"objects.{name}.plane must be [x, y] (> 0), got {p!r}")
        out["plane"] = [float(p[0]), float(p[1])]
    elif "file" in o:
        if not isinstance(o["file"], str) or not o["file"].strip():
            raise ValueError(f"objects.{name}.file must be a non-empty path, got {o['file']!r}")
        out["file"] = o["file"]
    elif "group" in o:
        if not isinstance(o["group"], dict):
            raise ValueError(f"objects.{name}.group must be a map")
        out["group"] = {k: object_spec(f"{name}.{k}", v) for k, v in o["group"].items()}
    else:
        raise ValueError(f"objects.{name} must have box, cylinder, sphere, plane, file, or group")

    if o.get("yaw") is not None:
        if not _number(o["yaw"]):
            raise ValueError(f"objects.{name}.yaw must be a number (degrees), got {o['yaw']!r}")
        out["yaw"] = float(o["yaw"])
    if o.get("rotation") is not None:
        out["rotation"] = parse_vec3(o["rotation"], f"objects.{name}.rotation")
    if o.get("scale") is not None:
        out["scale"] = parse_vec3(o["scale"], f"objects.{name}.scale", True)
    if o.get("color") is not None:
        col = o["color"]
        if not (isinstance(col, list) and len(col) in (3, 4) and all(_number(x) and 0.0 <= x <= 1.0 for x in col)):
            raise ValueError(f"objects.{name}.color must be [r, g, b(, a)] in [0, 1], got {col!r}")
        out["color"] = [float(x) for x in col]
    if "static" in o and o["static"] is not None:
        if not isinstance(o["static"], bool):
            raise ValueError(f"objects.{name}.static must be a boolean")
        out["static"] = o["static"]
    if o.get("mass") is not None:
        if not _number(o["mass"]) or o["mass"] <= 0:
            raise ValueError(f"objects.{name}.mass must be > 0, got {o['mass']!r}")
        out["mass"] = float(o["mass"])
    if o.get("collision") is not None:
        out["collision"] = o["collision"]
    return out


def world_spec(d: Any) -> dict[str, Any]:
    """The world the extension sends (--world, JSON; it reads and checks world.yaml, extension/src/world_file.ts),
    with this side's defaults filled in. A ValueError names what does not fit: the extension's checks come first,
    these only guard the shape (a test, or another client, may send it too)."""
    if not isinstance(d, dict) or d.get("fw_world") not in FW_WORLD_SUPPORTED or isinstance(d.get("fw_world"), bool):
        raise ValueError(f"the world must be an object with fw_world: {FW_WORLD}")

    def names(section: str) -> dict[str, Any]:
        m = d.get(section) or {}
        if not isinstance(m, dict) or not all(isinstance(k, str) and NAME.match(k) for k in m):
            raise ValueError(f"{section}: a map of names (a-z, 0-9 and _)")
        return m

    g = d.get("geo_origin") or {}
    geo = check_geo_origin(g.get("lat", GEO_ORIGIN[0]), g.get("lon", GEO_ORIGIN[1]), g.get("alt", GEO_ORIGIN[2]))
    dt = d.get("physics_dt", 0.002)
    light = d.get("light", 1000.0)
    if not _number(dt) or dt <= 0 or not _number(light) or light < 0:
        raise ValueError(f"physics_dt must be above 0 and light at least 0, got {dt!r}, {light!r}")
    objects = {n: object_spec(n, o) for n, o in names("objects").items()}
    robots = {}
    for ns, r in names("robots").items():
        if not isinstance(r.get("robot_yaml"), str) or not _number(r.get("yaw", 0)):
            raise ValueError(f"robots.{ns}: needs robot_yaml (a path in the world), and yaw a number (degrees)")
        robots[ns] = {
            "robot_yaml": r["robot_yaml"],
            "position": parse_vec3(r.get("position", [0, 0, 0]), f"robots.{ns}.position"),
            "yaw": float(r.get("yaw", 0)),
        }
    name = d.get("name", "fw_sim")
    if not isinstance(name, str) or not name:
        raise ValueError(f"name must be a non-empty string, got {name!r}")
    views = {n: view_spec(n, v) for n, v in names("views").items()}
    return {
        "name": name,
        "physics_dt": float(dt),
        "geo_origin": geo,
        "ground": bool(d.get("ground", True)),
        "light": float(light),
        "objects": objects,
        "robots": robots,
        "views": views,
    }


VIEW_MODES = ("full", "yaw", "world")  # a follow view rides on its frame, on its position and heading, on its position
VIEW_DEFAULTS = {
    "look_at": [0.0, 0.0, 0.0],
    "link": None,
    "mode": "yaw",
    "offset": [-3.0, 0.0, 1.5],
    "smooth": 0.0,
    "fov": 70.0,
}


def view_spec(name: str, v: Any) -> dict[str, Any]:
    """A view of world.yaml's `views` (views.py), its defaults filled in: fixed, {position, look_at, free} in the world
    (free: true, the viewer panel moves it with the mouse: move_view, never written back to world.yaml), or
    following a robot, {follow: <instance>, link (default its root link), mode (full | yaw | world, default yaw),
    offset, look_at (in the followed frame), smooth (s)}; fov (horizontal, degrees) either way. The extension checks
    it first (world_file.ts); this guards the shape."""
    if not isinstance(v, dict) or ("position" in v) == ("follow" in v):
        raise ValueError(f"views.{name}: either position (a fixed view) or follow (an instance) is needed, not both")

    out: dict[str, Any] = {**VIEW_DEFAULTS, "position": None, "follow": None, "free": False}
    for k in v:
        if k not in ("position", "follow", "free", *VIEW_DEFAULTS):
            raise ValueError(
                f"views.{name}: unknown key {k} (known: position, follow, free, {', '.join(VIEW_DEFAULTS)})"
            )
    out["look_at"] = parse_vec3(v.get("look_at", VIEW_DEFAULTS["look_at"]), f"views.{name}.look_at")
    out["fov"] = v.get("fov", VIEW_DEFAULTS["fov"])
    if not _number(out["fov"]) or not 1 <= out["fov"] <= 170:
        raise ValueError(f"views.{name}.fov must be degrees in [1, 170], got {out['fov']!r}")
    out["fov"] = float(out["fov"])
    if "position" in v:
        for k in ("link", "mode", "offset", "smooth"):
            if k in v:
                raise ValueError(f"views.{name}: {k} is for a view that follows a robot (follow:), not a fixed one")
        out["position"] = parse_vec3(v["position"], f"views.{name}.position")
        if not isinstance(v.get("free", False), bool):
            raise ValueError(f"views.{name}.free must be true or false, got {v.get('free')!r}")
        out["free"] = v.get("free", False)
        return out
    if "free" in v:
        raise ValueError(f"views.{name}: free is for a fixed view (position:), not one that follows a robot")
    if not isinstance(v["follow"], str) or not NAME.match(v["follow"]):
        raise ValueError(f"views.{name}.follow must be an instance's name, got {v['follow']!r}")
    out["follow"] = v["follow"]
    if v.get("link") is not None and not isinstance(v["link"], str):
        raise ValueError(f"views.{name}.link must be a link's name, got {v['link']!r}")
    out["link"] = v.get("link")
    if v.get("mode", "yaw") not in VIEW_MODES:
        raise ValueError(f"views.{name}.mode must be one of {', '.join(VIEW_MODES)}, got {v.get('mode')!r}")
    out["mode"] = v.get("mode", "yaw")
    out["offset"] = parse_vec3(v.get("offset", VIEW_DEFAULTS["offset"]), f"views.{name}.offset")
    if not _number(v.get("smooth", 0.0)) or v.get("smooth", 0.0) < 0:
        raise ValueError(f"views.{name}.smooth must be seconds of at least 0, got {v.get('smooth')!r}")
    out["smooth"] = float(v.get("smooth", 0.0))
    return out


def view_move(spec: dict[str, Any] | None, name: str, req: dict[str, Any]) -> dict[str, Any] | None:
    """move_view's {position, look_at} for free view `name` (spec: its view_spec), checked; None: {reset: true}, back
    to world.yaml's pose."""
    if spec is None:
        raise ValueError(f"no view {name!r} in world.yaml")
    if not spec.get("free"):
        raise ValueError(f"view {name} is not free (free: true in world.yaml): the mouse does not move it")
    if req.get("reset"):
        return None
    return {
        "position": parse_vec3(req.get("position"), f"move_view {name}: position"),
        "look_at": parse_vec3(req.get("look_at"), f"move_view {name}: look_at"),
    }


def check_hardware(section: Any, path: str = "robot.yaml") -> dict[str, dict[str, Any]] | None:
    """robot.yaml's `hardware:` (D10): name -> {value, unit, doc}. A value is a number, a bool, a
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
            raise RobotError(f"{where}: unknown key {extra[0]!r} (an entry has value, unit, doc)")
        v, unit = e["value"], e.get("unit")
        if unit == 1 and not isinstance(unit, bool):
            unit = "1"  # `unit: 1` is YAML's number 1: no unit
        if "doc" in e and not isinstance(e["doc"], str):
            raise RobotError(f"{where}: doc is text")
        if _number(v) or (isinstance(v, list) and v and all(_number(x) for x in v)):
            if unit is None:
                raise RobotError(f"{where}: a number needs a unit, one of {' '.join(UNITS)} (1: no unit)")
            if unit not in UNITS:
                raise RobotError(f"{where}: unit {unit!r} is not one of {' '.join(UNITS)}")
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


def _show(x: Any) -> str:
    """A value in a message, written as the extension (TS) writes it: JSON."""
    return json.dumps(x, default=str)


def check_robot(
    doc: Any,
    path: str = "robot.yaml",
    *,
    model_suffixes: tuple[str, ...] | None = None,
) -> dict[str, Any]:
    """Check a parsed robot.yaml. Returns the robot as a dict (`warnings`: the entries skipped for a kind this
    world does not know, a line each); raises RobotError. The extension's robot_yaml.ts has the same rules: both
    run tests/fixtures/contract.yaml."""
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
        raise RobotError(f"{path}: name '{name}': {ROBOT_NAME_RULE} (its folder under {ROBOTS_ROOT} is named so too)")
    model = doc.get("model")
    suffixes = model_suffixes if model_suffixes is not None else MODEL_SUFFIXES
    if not isinstance(model, str) or not model.lower().endswith(suffixes):
        raise RobotError(f"{path}: model must be a .urdf or .usd file, got {_show(model)}")
    seen: set[str] = set()
    warnings: list[str] = []

    def entries(key: str, kinds: dict[str, str | None]) -> dict[str, dict[str, Any]]:
        section = doc.get(key)
        if section is None:
            return {}
        if not isinstance(section, dict):
            raise RobotError(f"{path}: {key} must be a map: name -> {{kind: ...}}")
        out: dict[str, dict[str, Any]] = {}
        for n, e in section.items():
            n = str(n)
            where = f"{path}: {key}.{n}"
            if not NAME.match(n):
                raise RobotError(f"{where}: {NAME_RULE}")
            if n in seen:
                raise RobotError(f"{where}: the name is used twice")
            seen.add(n)
            kind = e.get("kind") if isinstance(e, dict) else None
            if not isinstance(kind, str):
                raise RobotError(f"{where}: kind must be one of {', '.join(kinds)}")
            if kind not in kinds:
                warnings.append(f"{where} is skipped: this fw_sim does not know the kind {kind} ({', '.join(kinds)})")
                continue
            if kind == "custom":
                if not e.get("type"):
                    raise RobotError(f"{where}: a custom entry needs type: (pkg/msg/Name)")
                if not isinstance(e["type"], str) or "/msg/" not in e["type"]:
                    raise RobotError(f"{where}: type is a message type pkg/msg/Name, not {_show(e['type'])}")
            joints = e.get("joints")
            if kind.startswith("joint") and not (
                isinstance(joints, list) and joints and all(isinstance(j, str) for j in joints)
            ):
                raise RobotError(f"{where}: a {kind} entry needs joints: (a list of joint names)")
            rate = e.get("rate")
            if rate is not None and (not _number(rate) or rate <= 0):
                raise RobotError(f"{where}: rate must be a positive number of Hz")
            if kind == "gps":
                check_gps(e, where)
            if kind in ("camera", "depth"):
                check_camera(e, where)
            if kind == "lidar":
                check_lidar(e, where)
            out[n] = dict(e)
        return out

    sensors = entries("sensors", SENSOR_TYPES)
    actuators = entries("actuators", ACTUATOR_TYPES)
    truth = doc.get("truth")
    truth = [] if truth is None else truth
    if not isinstance(truth, list) or not all(
        isinstance(t, (str, int, float)) and not isinstance(t, bool) for t in truth
    ):
        raise RobotError(f"{path}: truth is a list of links, e.g. [base_link]")
    truth = [str(t) for t in truth]
    for i, link in enumerate(truth):
        if link in truth[:i]:
            raise RobotError(f"{path}: truth.{link}: the name is used twice")
    hardware = check_hardware(doc.get("hardware"), path)
    base = os.path.dirname(os.path.abspath(path))
    return {
        "name": name,
        "fw_robot": doc["fw_robot"],
        "path": os.path.abspath(path),
        "model": os.path.join(base, model),
        "sensors": sensors,
        "actuators": actuators,
        "truth": truth,
        "hardware": hardware,
        "warnings": warnings,
        "doc": doc,
    }


def sensor_type(e: dict[str, Any]) -> str:
    if e["kind"] == "custom":
        return e["type"]
    if e["kind"] == "lidar" and e.get("scan"):
        return "sensor_msgs/msg/LaserScan"
    return _message_type(SENSOR_TYPES, e["kind"])


def actuator_type(e: dict[str, Any]) -> str:
    return e["type"] if e["kind"] == "custom" else _message_type(ACTUATOR_TYPES, e["kind"])


def _message_type(types: dict[str, str | None], kind: str) -> str:
    """The message type of a kind that is not custom (custom's None: its type is the entry's own)."""
    t = types[kind]
    if t is None:
        raise ValueError(f"kind {kind} has no message type of its own")
    return t


# The topics of an instance (sim-protocol.md): every name below the instance's namespace
def sensor_topic(ns: str, name: str) -> str:
    return f"/{ns}/{name}"


def actuator_topic(ns: str, name: str) -> str:
    return f"/{ns}/{name}/cmd"


def truth_topic(ns: str, link: str) -> str:
    return f"/{ns}/truth/{link}"


def robot_dir(robot: dict[str, Any]) -> str | None:
    """The robot's folder when it is the robots root's (/robots/<name>, the same path on fw's side), else None."""
    d = os.path.dirname(robot["path"])
    return d if d == f"{ROBOTS_ROOT}/{robot['name']}" else None


def describe_instance(
    ns: str,
    robot: dict[str, Any],
    sensors: Iterable[str],
    actuators: Iterable[str],
    truth: Iterable[str],
) -> dict[str, Any]:
    """One entry of /fw_sim/world `instances`. `sensors`, `actuators` and `truth` are the names
    the world actually built: the protocol says fw goes by this list, not by robot.yaml.
    `robot_yaml` (an extra field, which readers that do not know it ignore) is the file the instance
    was built from, as the world sees it, so a tool can tell where an instance came from."""
    s, a = robot["sensors"], robot["actuators"]
    d = robot_dir(robot)
    return {
        "ns": ns,
        "robot": robot["name"],
        "fw_robot": robot["fw_robot"],  # as its file says: an older fw still takes a robot of version 1
        "robot_yaml": robot["path"],
        "sensors": {
            n: {
                "kind": s[n]["kind"],
                "topic": sensor_topic(ns, n),
                "type": sensor_type(s[n]),
                **({"rate": s[n]["rate"]} if s[n].get("rate") else {}),
            }
            for n in sensors
        },
        "actuators": {
            n: {"kind": a[n]["kind"], "topic": actuator_topic(ns, n), "type": actuator_type(a[n])} for n in actuators
        },
        "truth": {link: truth_topic(ns, link) for link in truth},
        # D10: the hardware as robot.yaml writes it (absent: no section), and the robot's folder under the
        # robots root (absent only for a robot the world was asked to place from elsewhere, e.g. a test's)
        **({"hardware": robot["hardware"]} if robot.get("hardware") is not None else {}),
        **({"robot_dir": d} if d else {}),
    }


def instance_topics(ns: str, robot: dict[str, Any]) -> dict[str, dict[str, str]]:
    """For the extension: the topic of every resource robot.yaml declares, built or not."""
    return {
        "sensors": {n: sensor_topic(ns, n) for n in robot["sensors"]},
        "actuators": {n: actuator_topic(ns, n) for n in robot["actuators"]},
        "truth": {link: truth_topic(ns, link) for link in robot["truth"]},
    }


def world_message(
    name: str,
    mode: str,
    physics_dt: float,
    epoch: int,
    instances: list[dict[str, Any]],
    geo_origin: tuple[float, float, float] = GEO_ORIGIN,
) -> dict[str, Any]:
    lat, lon, alt = geo_origin
    return {
        "proto": PROTO,
        "proto_minor": PROTO_MINOR,
        "op": "world",
        "ros_distro": ROS_DISTRO,
        "name": name,
        "mode": mode,
        "physics_dt": physics_dt,
        "epoch": epoch,
        "geo_origin": {"lat": lat, "lon": lon, "alt": alt},
        "instances": instances,
    }


def encode(msg: dict[str, Any]) -> str:
    return json.dumps(msg, separators=(",", ":"))


def parse(text: str) -> tuple[dict[str, Any] | None, str | None]:
    """Parse a control message. Returns (message, None) or (None, reason)."""
    try:
        m = json.loads(text)
    except ValueError:
        return None, f"not JSON: {text[:80]!r}"
    if not isinstance(m, dict):
        return None, "not a JSON object"
    if m.get("proto") != PROTO:
        return None, f"proto {m.get('proto')!r}, this world speaks proto {PROTO}"
    return m, None


def hello_problems(m: dict[str, Any], mode: str, namespaces: set[str]) -> list[str]:
    """Why a hello does not fit this world; an empty list when it does."""
    out: list[str] = []
    if m.get("ros_distro") != ROS_DISTRO:
        out.append(f"ros_distro {m.get('ros_distro')!r}, the world uses {ROS_DISTRO}")
    if m.get("mode") != mode:
        out.append(f"mode {m.get('mode')!r}, the world runs {mode}")
    if m.get("ns") not in namespaces:
        there = ", ".join(sorted(namespaces)) or "none"
        out.append(f"instance {m.get('ns')!r} does not exist (there are: {there})")
    return out


def due(rate: float | None, k: int, dt: float) -> bool:
    """Whether a topic at `rate` Hz (None: every physics step) publishes at step k: at each step
    that crosses a multiple of its period, so a rate that does not divide the step keeps its average."""
    if rate is None or k == 0:
        return True
    return math.floor(k * dt * rate + 1e-9) != math.floor((k - 1) * dt * rate + 1e-9)


def due_on_grid(rate: float | None, k: int, dt: float, grid: float | None) -> bool:
    """Cameras: whether a camera at `rate` Hz publishes at step k when every camera of the world is
    rendered on one shared grid of `grid` Hz (the fastest camera's rate), so one render serves all.
    It publishes only at grid steps (`due(grid, ...)`): at the grid step that crosses each multiple
    of its own period, counted in grid ticks. So it keeps its average rate exactly, and its image is
    stamped with the step it was rendered at; the time between two images varies by up to one grid
    period (10 Hz on a 15 Hz grid: 2 of every 3 grid steps). grid None: no grid, plain `due`."""
    if rate is None or grid is None or k == 0:
        return due(rate, k, dt)
    if not due(grid, k, dt):
        return False
    g = math.floor(k * dt * grid + 1e-9)  # this grid step's index
    return math.floor(g * rate / grid + 1e-9) != math.floor((g - 1) * rate / grid + 1e-9)


def render_grid(rates: Iterable[float | None], dt: float) -> float | None:
    """The shared render grid (Hz) for cameras at `rates` (None: every step): the fastest of them."""
    resolved = [1 / dt if r is None else r for r in rates]
    return max(resolved) if resolved else None


def next_ns(used: Iterable[str]) -> str:
    """The first free instance name r1, r2, ..."""
    k = 1
    while f"r{k}" in used:
        k += 1
    return f"r{k}"
