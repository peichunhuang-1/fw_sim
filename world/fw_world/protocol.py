"""The fw simulator protocol, world side: the messages, the topics, and which steps a topic publishes at.

The contract is fw's docs/reference/sim-protocol.md (proto: 1), and the behaviour follows fw's reference world,
tools/fw_sim_mock.py. It imports neither a simulator nor ROS. What a robot.yaml may say is robot_schema.py's, what a
world may say world_schema.py's.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable
from typing import Any

from .robot_schema import actuator_type, robot_dir, sensor_type

PROTO = 1
# Additive fields an old reader ignores. 1: instances[].hardware and robot_dir, geo_origin; 2: in lockstep, sent in
# reset and links in ready
PROTO_MINOR = 2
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
# (sim-protocol.md); the depth holds at least one step's messages of a topic
DATA_DEPTH = 10
ROS_DISTRO = "humble"
MODES = ("realtime", "lockstep")  # the world runs in the one the connecting fw launch says in its hello


# The topics of an instance (sim-protocol.md): every name below the instance's namespace
def sensor_topic(ns: str, name: str) -> str:
    return f"/{ns}/{name}"


def actuator_topic(ns: str, name: str) -> str:
    return f"/{ns}/{name}/cmd"


def truth_topic(ns: str, link: str) -> str:
    return f"/{ns}/truth/{link}"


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
        # the hardware as robot.yaml writes it (absent: no section), and the robot's folder under the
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
    geo_origin: tuple[float, float, float],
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
