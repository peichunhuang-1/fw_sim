"""The fw simulator protocol, world side: everything that does not need Isaac Sim.

The contract is fw's docs/reference/sim-protocol.md (proto: 1, fw_robot: 1). This module reads and
checks robot.yaml, builds the /fw_sim/world message, checks a hello, and decides which steps a
topic publishes at. It imports neither Isaac nor ROS, so it is tested on its own
(tests/test_protocol.py). The behaviour follows fw's reference world, tools/fw_sim_mock.py.
"""

import json
import math
import os
import re

PROTO = 1
PROTO_MINOR = 1  # additive fields an old reader ignores; 1: instances[].hardware and robot_dir (D10), geo_origin (gps)
FW_ROBOT = 1
ROS_DISTRO = "humble"
NAME = re.compile(r"^[a-z0-9_]+$")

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


class RobotError(Exception):
    pass


def load_robot(path):
    """Read and check the robot.yaml at `path`. Raises RobotError naming the problem."""
    import yaml

    try:
        with open(path) as f:
            doc = yaml.safe_load(f)
    except OSError as e:
        raise RobotError(f"{path}: {e.strerror}")
    except yaml.YAMLError as e:
        raise RobotError(f"{path}: not YAML: {e}")
    robot = check_robot(doc, path)
    folder = os.path.dirname(robot["path"])
    if os.path.dirname(folder) == ROBOTS_ROOT and os.path.basename(folder) != robot["name"]:
        raise RobotError(f"{path}: a robot under the robots root is in a folder named as its name: "
                         f"rename the folder to {robot['name']}, or the robot to {os.path.basename(folder)}")
    return robot


GEO_ORIGIN = (47.3977, 8.5456, 488.0)  # the world's default WGS84 point of its (0, 0, 0)


def check_gps(e, where):
    """A gps entry: rate (Hz) required; noise {horizontal, vertical}: Gaussian sigmas in m, default 0.
    The origin is the world's (--geo-origin, sent as geo_origin), not the robot's."""
    if "origin" in e:
        raise RobotError(f"{where}: a gps entry has no origin: the site is the world's (fwSim.geoOrigin, sent as geo_origin)")
    if e.get("rate") is None:
        raise RobotError(f"{where}: a gps entry needs rate: (Hz)")
    noise = e.get("noise", {})
    if not isinstance(noise, dict) or set(noise) - {"horizontal", "vertical"}:
        raise RobotError(f"{where}: noise is {{horizontal, vertical}} (sigma in m)")
    for k, v in noise.items():
        if not _number(v) or v < 0:
            raise RobotError(f"{where}: noise.{k} must be a number >= 0 (sigma in m)")


def gps_noise(e):
    n = e.get("noise") or {}
    return float(n.get("horizontal", 0.0)), float(n.get("vertical", 0.0))


def check_geo_origin(lat, lon, alt):
    """Raises ValueError unless (lat, lon, alt) is a WGS84 point: lat in [-90, 90], lon in [-180, 180]."""
    if not all(_number(x) for x in (lat, lon, alt)) or not -90 <= lat <= 90 or not -180 <= lon <= 180:
        raise ValueError(f"geo origin ({lat}, {lon}, {alt}): need lat in [-90, 90], lon in [-180, 180], alt a number (m)")
    return float(lat), float(lon), float(alt)


def _number(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def check_hardware(section, path="robot.yaml"):
    """robot.yaml's `hardware:` (D10): name -> {value, unit, doc}. A value is a number, a bool, a
    string or a list of numbers; a number (and a list, one unit for all) has a unit from UNITS, a
    bool or a string has none; doc is optional text. Returns the entries as written (values as YAML
    parsed them, doc absent when the file has none); None when there is no section."""
    if section is None:
        return None
    if not isinstance(section, dict):
        raise RobotError(f"{path}: hardware must be a map: name -> {{value, unit, doc}}")
    out = {}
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
        out[n] = {"value": v, **({"unit": unit} if unit is not None else {}), **({"doc": e["doc"]} if "doc" in e else {})}
    return out


def check_robot(doc, path="robot.yaml"):
    """Check a parsed robot.yaml. Returns the robot as a dict; raises RobotError."""
    if not isinstance(doc, dict):
        raise RobotError(f"{path}: expected a map at the top")
    if doc.get("fw_robot") != FW_ROBOT:
        raise RobotError(f"{path}: fw_robot is {doc.get('fw_robot')!r}, this world reads fw_robot: {FW_ROBOT}")
    name = doc.get("name")
    if not isinstance(name, str) or not NAME.match(name):
        raise RobotError(f"{path}: name must be [a-z0-9_]+, got {name!r}")
    model = doc.get("model")
    if not isinstance(model, str) or not model.lower().endswith(MODEL_SUFFIXES):
        raise RobotError(f"{path}: model must be a .urdf or .usd file, got {model!r}")
    seen = set()

    def entries(key, kinds):
        section = doc.get(key) or {}
        if not isinstance(section, dict):
            raise RobotError(f"{path}: {key} must be a map")
        out = {}
        for n, e in section.items():
            where = f"{path}: {key}.{n}"
            if not NAME.match(str(n)):
                raise RobotError(f"{where}: a name uses only [a-z0-9_]")
            if n in seen:
                raise RobotError(f"{where}: the name is used twice")
            seen.add(n)
            if not isinstance(e, dict) or e.get("kind") not in kinds:
                raise RobotError(f"{where}: kind must be one of {', '.join(kinds)}")
            if e["kind"] == "custom" and not e.get("type"):
                raise RobotError(f"{where}: a custom entry needs type:")
            if e["kind"].startswith("joint") and not e.get("joints"):
                raise RobotError(f"{where}: a {e['kind']} entry needs joints:")
            rate = e.get("rate")
            if rate is not None and (not isinstance(rate, (int, float)) or rate <= 0):
                raise RobotError(f"{where}: rate must be a positive number of Hz")
            if e["kind"] == "gps":
                check_gps(e, where)
            out[n] = dict(e)
        return out

    sensors = entries("sensors", SENSOR_TYPES)
    actuators = entries("actuators", ACTUATOR_TYPES)
    truth = [str(t) for t in (doc.get("truth") or [])]
    hardware = check_hardware(doc.get("hardware"), path) if "hardware" in doc else None
    base = os.path.dirname(os.path.abspath(path))
    return {"name": name, "path": os.path.abspath(path), "model": os.path.join(base, model),
            "sensors": sensors, "actuators": actuators, "truth": truth, "hardware": hardware, "doc": doc}


def sensor_type(e):
    if e["kind"] == "custom":
        return e["type"]
    if e["kind"] == "lidar" and e.get("scan"):
        return "sensor_msgs/msg/LaserScan"
    return SENSOR_TYPES[e["kind"]]


def actuator_type(e):
    return e["type"] if e["kind"] == "custom" else ACTUATOR_TYPES[e["kind"]]


def describe_instance(ns, robot, sensors, actuators, truth):
    """One entry of /fw_sim/world `instances`. `sensors`, `actuators` and `truth` are the names
    the world actually built: the protocol says fw goes by this list, not by robot.yaml.
    `robot_yaml` (an extra field, which readers that do not know it ignore) is the file the instance
    was built from, as the world sees it, so a tool can tell where an instance came from."""
    s, a = robot["sensors"], robot["actuators"]
    return {
        "ns": ns, "robot": robot["name"], "fw_robot": FW_ROBOT, "robot_yaml": robot["path"],
        "sensors": {n: {"kind": s[n]["kind"], "topic": f"/{ns}/{n}", "type": sensor_type(s[n]),
                        **({"rate": s[n]["rate"]} if s[n].get("rate") else {})} for n in sensors},
        "actuators": {n: {"kind": a[n]["kind"], "topic": f"/{ns}/{n}/cmd", "type": actuator_type(a[n])} for n in actuators},
        "truth": {l: f"/{ns}/truth/{l}" for l in truth},
        # D10: the hardware as robot.yaml writes it (absent: no section), and where the world has the
        # robot's folder when it is the robots root's (/robots/<name>; absent for a copied-in robot)
        **({"hardware": robot["hardware"]} if robot.get("hardware") is not None else {}),
        **({"robot_dir": d} if (d := os.path.dirname(robot["path"])) == f"{ROBOTS_ROOT}/{robot['name']}" else {}),
    }


def world_message(name, mode, physics_dt, epoch, instances, geo_origin=GEO_ORIGIN):
    lat, lon, alt = geo_origin
    return {"proto": PROTO, "proto_minor": PROTO_MINOR, "op": "world", "ros_distro": ROS_DISTRO, "name": name, "mode": mode,
            "physics_dt": physics_dt, "epoch": epoch, "geo_origin": {"lat": lat, "lon": lon, "alt": alt}, "instances": instances}


def encode(msg):
    return json.dumps(msg, separators=(",", ":"))


def parse(text):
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


def hello_problems(m, mode, namespaces):
    """Why a hello does not fit this world; an empty list when it does."""
    out = []
    if m.get("ros_distro") != ROS_DISTRO:
        out.append(f"ros_distro {m.get('ros_distro')!r}, the world uses {ROS_DISTRO}")
    if m.get("mode") != mode:
        out.append(f"mode {m.get('mode')!r}, the world runs {mode}")
    if m.get("ns") not in namespaces:
        there = ", ".join(sorted(namespaces)) or "none"
        out.append(f"instance {m.get('ns')!r} does not exist (there are: {there})")
    return out


def due(rate, k, dt):
    """Whether a topic at `rate` Hz (None: every physics step) publishes at step k: at each step
    that crosses a multiple of its period, so a rate that does not divide the step keeps its average."""
    if rate is None or k == 0:
        return True
    return math.floor(k * dt * rate + 1e-9) != math.floor((k - 1) * dt * rate + 1e-9)


def due_on_grid(rate, k, dt, grid):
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


def render_grid(rates, dt):
    """The shared render grid (Hz) for cameras at `rates` (None: every step): the fastest of them."""
    rates = [1 / dt if r is None else r for r in rates]
    return max(rates) if rates else None


def next_ns(used):
    """The first free instance name r1, r2, ..."""
    k = 1
    while f"r{k}" in used:
        k += 1
    return f"r{k}"
