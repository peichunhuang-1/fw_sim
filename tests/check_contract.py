#!/usr/bin/env python3
"""The world's protocol constants against the contract: fw's sim-protocol.md, zh and en.

  tests/check_contract.py <fw's source folder, e.g. ~/Desktop/code/fw/fw>

world/fw_world/protocol.py and robot_schema.py hold what the world speaks: the versions, the control topics with
their QoS (TOPICS), the sensor and actuator kinds with their message types and topics, the robots root, the name
rules and the hardware units; the extension has the robots root and the host's assets folder
(extension/src/shared/constants.ts). This reads the same from the contract's tables and lines and names every
difference.
It reads only fw's docs (the contract), never fw's code; the table of control messages is parsed with fw's own
regex (fw's tests/check_sim_protocol.py), whose format fw's tests hold fixed. Plain python3, no ROS.
"""

import ast
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "world"))

from fw_world import protocol, robot_schema

DOCS = ("docs/reference/sim-protocol.md", "docs/en/reference/sim-protocol.md")


def first(pattern, text, what, problems, cast=str):
    m = re.search(pattern, text, re.MULTILINE)
    if not m:
        problems.append(f"not found: {what} ({pattern})")
        return None
    return cast(m.group(1))


def control_topics(text):
    """name -> (latched, depth) from the table of control messages (fw's doc_topics); reliable, else None"""
    out = {}
    for name, qos in re.findall(r"^\| `(/[\w/]+)` \|[^|]*\| ([^|]*) \|", text, re.MULTILINE):
        depth = re.search(r"(?:depth|深度) (\d+)", qos)
        reliable = "reliable" in qos and "best_effort" not in qos
        out[name] = (("transient_local" in qos), int(depth.group(1))) if reliable and depth else None
    return out


def kind_rows(text):
    """kind -> (topics, types) from the tables of sensor and actuator kinds: `/<ns>/<name>` rows"""
    out = {"sensors": {}, "actuators": {}}
    for kind, topics, types in re.findall(r"^\| `(\w+)` \| (`/<ns>/[^|]*) \| ([^|]*) \|", text, re.MULTILINE):
        names = [t.replace("<名稱>", "<name>") for t in re.findall(r"`([^`]+)`", topics)]
        side = "actuators" if names[0].endswith("/cmd") else "sensors"
        # the entry's `type:` (custom) is no fixed type: its example is not one
        out[side][kind] = (names, [] if "`type:`" in types else re.findall(r"`(\w+/msg/\w+)`", types))
    return out


def check(doc, text):
    problems = []
    say = lambda s: problems.append(f"{doc}: {s}")  # noqa: E731
    got = []

    # versions
    for key, ours in (("fw_robot", robot_schema.FW_ROBOT), ("proto", protocol.PROTO)):
        v = first(rf"`{key}: (\d+)`", text, key, got, int)
        if v is not None and v != ours:
            say(f"{key} is {v}; fw_sim has {ours}")
    minors = [int(x) for x in re.findall(r"minor (\d+)", text)]
    if not minors or max(minors) != protocol.PROTO_MINOR:
        say(f"the newest proto_minor is {max(minors) if minors else None}; fw_sim has {protocol.PROTO_MINOR}")

    # control topics and their QoS
    topics = control_topics(text)
    for name in sorted(set(topics) | set(protocol.TOPICS)):
        if topics.get(name) != protocol.TOPICS.get(name):
            say(f"{name} is {topics.get(name)} (latched, depth); fw_sim's TOPICS has {protocol.TOPICS.get(name)}")

    # the data topics (sensors, truth, commands): reliable in lockstep and, since fw 21ff02e, in realtime too, at the
    # depth fw's bridges subscribe with (data_qos: reliable, keep_last DATA_DEPTH; no setting changes it)
    for mode, pattern in (
        ("lockstep", r"^(?:lockstep 時|In lockstep)[,，][^\n]*\*\*reliable\*\*[^\n]*(?:depth|深度) (\d+)"),
        ("realtime", r"^(?:realtime 時|In realtime too)[,，][^\n]*\*\*reliable\*\*[^\n]*(?:depth|深度) (\d+)"),
    ):
        depth = first(pattern, text, f"the {mode} rule for data topics (reliable, depth N)", got, int)
        if depth is not None and depth != protocol.DATA_DEPTH:
            say(f"{mode} data topics are reliable at depth {depth}; fw_sim's DATA_DEPTH is {protocol.DATA_DEPTH}")

    # sensor and actuator kinds: their message type and their topics
    rows = kind_rows(text)
    for side, table, topic in (
        ("sensors", robot_schema.SENSORS, protocol.sensor_topic),
        ("actuators", robot_schema.ACTUATORS, protocol.actuator_topic),
    ):
        doc_kinds = rows[side]
        if list(doc_kinds) != list(table):
            say(f"{side} kinds are {list(doc_kinds)}; fw_sim has {list(table)}")
        for kind in doc_kinds.keys() & table.keys():
            topics_, types = doc_kinds[kind]
            if (types[0] if types else None) != table[kind].type:
                say(f"{side} kind {kind} is {types[0] if types else 'the entry type:'}; fw_sim has {table[kind].type}")
            want = [t.replace("<ns>", "NS").replace("<name>", "NAME") for t in topics_]
            ours = [topic("NS", "NAME")] + (
                [topic("NS", "NAME") + "/camera_info"] if kind in ("camera", "depth") else []
            )
            if want != ours:
                say(f"{side} kind {kind} publishes on {want}; the world on {ours}")
    lidar = rows["sensors"].get("lidar", ([], []))[1]
    if len(lidar) < 2 or robot_schema.sensor_type({"kind": "lidar", "scan": True}) != lidar[1]:
        say(
            f"lidar with scan: true is {lidar[1:]}; fw_sim gives {robot_schema.sensor_type({'kind': 'lidar', 'scan': True})}"
        )
    truth = first(r"`(/<ns>/truth/<link>)`", text, "the truth topic", got)
    if truth and truth.replace("<ns>", "NS").replace("<link>", "LINK") != protocol.truth_topic("NS", "LINK"):
        say(f"truth is on {truth}; the world on {protocol.truth_topic('<ns>', '<link>')}")

    # names, the robots root, hardware
    if "`[a-z0-9_]`" not in text or robot_schema.NAME.pattern != "^[a-z0-9_]+$":
        say(f"a robot's names use [a-z0-9_]; fw_sim's NAME is {robot_schema.NAME.pattern}")
    root = first(r"(?:唯讀掛在|read-only at) `(/\w+)`", text, "the robots root", got)
    if root and root != robot_schema.ROBOTS_ROOT:
        say(f"the robots root is {root}; fw_sim has {robot_schema.ROBOTS_ROOT}")
    # The extension's copies (shared/constants.ts): the robots root and the host's assets folder, which the extension
    # alone uses (it fetches and manages the robots there); fw's own tests hold sim_protocol.hpp to the same lines
    ts = (HERE.parent / "extension/src/shared/constants.ts").read_text()
    ts_root = first(r'^export const ROBOTS_ROOT = "([^"]+)";', ts, "ROBOTS_ROOT in shared/constants.ts", got)
    if root and ts_root and ts_root != root:
        say(f"the robots root is {root}; shared/constants.ts ROBOTS_ROOT is {ts_root}")
    host = first(r"`~/([\w./-]+?)/?`", text, "the host's assets folder", got)
    ts_host = first(r'^export const HOST_ASSETS_REL = "([^"]+)";', ts, "HOST_ASSETS_REL in shared/constants.ts", got)
    if host and ts_host and ts_host != host:
        say(f"the host's assets folder is ~/{host}; shared/constants.ts HOST_ASSETS_REL is {ts_host}")
    hw_name = first(r"`(\[A-Za-z_\][^`]*)`", text, "the hardware name rule", got)
    if hw_name and f"^{hw_name}$" != robot_schema.HW_NAME.pattern:
        say(f"a hardware name matches {hw_name}; fw_sim's HW_NAME is {robot_schema.HW_NAME.pattern}")
    units = first(r"`(m cm mm [^`]*)`", text, "the hardware units", got)
    if units and units.split() + ["1"] != list(robot_schema.UNITS):
        say(f"the units are {units} and 1; fw_sim's UNITS is {' '.join(robot_schema.UNITS)}")
    radius = first(r"R = (\d+)", text, "the gps radius", got, float)
    kin = {
        n.targets[0].id: n.value
        for n in ast.parse((HERE.parent / "world/fw_world/kinematics.py").read_text()).body
        if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name)
    }
    ours = ast.literal_eval(kin["EARTH_R"]) if "EARTH_R" in kin else None
    if radius is not None and radius != ours:
        say(f"the gps conversion uses R = {radius:g}; kinematics.py EARTH_R is {ours}")
    return problems + [f"{doc}: {g}" for g in got]


def main():
    if len(sys.argv) != 2:
        print(__doc__.strip().splitlines()[2].strip())
        return 2
    source = Path(os.path.expanduser(sys.argv[1]))
    if not (source / DOCS[0]).is_file() and (source / "fw" / DOCS[0]).is_file():
        source = source / "fw"  # the checkout's root, not its fw/ folder
    problems = []
    for doc in DOCS:
        problems += check(doc, (source / doc).read_text())
    for line in problems:
        print(f"FAIL {line}")
    print(f"{'FAIL' if problems else 'ok'}: the world's constants against {source} ({', '.join(DOCS)})")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
