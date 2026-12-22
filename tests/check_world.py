#!/usr/bin/env python3
"""Checks a running world against the fw simulator protocol, from the outside (rclpy).

    python3 tests/check_world.py [--seconds 5] [--min-rtf 0.5]

S0 checks: /fw_sim/world arrives (latched) and is well formed; /clock moves at every physics
step: each message advances by physics_dt, never goes back, and arrives at about 1/physics_dt
per simulated second.
S2 checks, for every sensor and truth topic /fw_sim/world lists (imu, joint_state, odometry,
truth): it arrives at its rate per simulated second (none: every step), stamped on the step grid
and never going back, with the protocol's frames; an IMU at rest reads about +9.81 up. Run it against fw's tools/fw_sim_mock.py first: that proves the checker.
D10 checks: proto_minor >= 1; an instance built from the robots root has robot_dir /robots/<robot>, any other has none;
its hardware entries are {value, unit, doc} with a unit exactly on numbers.
gps: NavSatFix with a fix and a diagonal covariance; at rest (--at-rest), around the truth and spread as declared.
Exit status 0 when everything holds.
"""

import argparse
import json
import math
import sys
import time

UNITS = ("m", "cm", "mm", "rad", "deg", "s", "ms", "kg", "m/s", "rad/s", "rpm", "N", "N*m", "A", "V", "Hz", "1")


def check_d10(i, minor):
    """D10 (proto_minor 1): instances[].hardware is name -> {value, unit, doc} as robot.yaml writes it;
    robot_dir is /robots/<robot> exactly when the instance was built from the robots root."""
    out, ns = [], i.get("ns")
    from_root = str(i.get("robot_yaml", "")).startswith(f"/robots/{i.get('robot')}/")
    if minor < 1:
        return [f"instance {ns!r}: proto_minor {minor}, want >= 1 (hardware, robot_dir)"] if from_root else []
    if from_root and i.get("robot_dir") != f"/robots/{i.get('robot')}":
        out.append(
            f"instance {ns!r}: built from {i.get('robot_yaml')}, robot_dir {i.get('robot_dir')!r}, want '/robots/{i.get('robot')}'"
        )
    if not from_root and "robot_dir" in i:
        out.append(f"instance {ns!r}: robot_dir {i['robot_dir']!r} for a robot not in the robots root")
    for n, e in (i.get("hardware") or {}).items():
        if not isinstance(e, dict) or "value" not in e or set(e) - {"value", "unit", "doc"}:
            out.append(f"instance {ns!r}: hardware.{n} is {e!r}, want {{value, unit, doc}}")
        elif isinstance(e["value"], (bool, str)) == ("unit" in e) or ("unit" in e and e["unit"] not in UNITS):
            out.append(f"instance {ns!r}: hardware.{n}: value {e['value']!r} with unit {e.get('unit')!r}")
    hw = i.get("hardware")
    print(
        f"{ns}: robot_dir {i.get('robot_dir', '(none)')}, hardware "
        + (", ".join(f"{n} {e.get('value')} {e.get('unit', '')}".strip() for n, e in hw.items()) if hw else "(none)")
    )
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--seconds", type=float, default=5.0, help="how long to watch /clock (wall seconds)")
    p.add_argument("--timeout", type=float, default=10.0, help="how long to wait for /fw_sim/world")
    p.add_argument("--min-rtf", type=float, default=0.0, help="fail when the world runs slower than this")
    p.add_argument("--show", action="store_true", help="print the /fw_sim/world message")
    p.add_argument(
        "--instance",
        action="append",
        default=[],
        metavar="NS",
        help="fail unless the world lists this instance (repeatable)",
    )
    p.add_argument("--at-rest", action="store_true", help="the robots stand still: check what the IMU reads")
    args = p.parse_args()

    import rclpy
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from rosgraph_msgs.msg import Clock
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("fw_sim_check")
    world, clocks, problems = [], [], []
    latched = QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
    node.create_subscription(String, "/fw_sim/world", lambda m: world.append(m.data), latched)
    node.create_subscription(
        Clock,
        "/clock",
        lambda m: clocks.append((m.clock.sec * 1_000_000_000 + m.clock.nanosec, time.monotonic())),
        QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE),
    )

    end = time.monotonic() + args.timeout
    while not world and time.monotonic() < end:
        rclpy.spin_once(node, timeout_sec=0.1)
    if not world:
        print(f"FAIL: no /fw_sim/world within {args.timeout:g} s (world not open, or ROS_DOMAIN_ID / RMW differ)")
        return 1
    w = json.loads(world[-1])
    for key, want in (("proto", 1), ("op", "world"), ("ros_distro", "humble")):
        if w.get(key) != want:
            problems.append(f"/fw_sim/world: {key} is {w.get(key)!r}, want {want!r}")
    for key in ("name", "mode", "physics_dt", "epoch", "instances"):
        if key not in w:
            problems.append(f"/fw_sim/world: no {key}")
    if args.show:
        print(json.dumps(w, indent=1))
    listed = {i.get("ns") for i in w.get("instances", [])}
    for ns in args.instance:
        if ns not in listed:
            problems.append(f"/fw_sim/world: no instance {ns!r} (there are: {', '.join(sorted(listed)) or 'none'})")
    for i in w.get("instances", []):
        for key in ("ns", "robot", "fw_robot", "sensors", "actuators", "truth"):
            if key not in i:
                problems.append(f"/fw_sim/world: instance {i.get('ns')!r} has no {key}")
        problems += check_d10(i, w.get("proto_minor", 0))
    dt_ns = round(w.get("physics_dt", 0) * 1e9)
    print(
        f"world '{w.get('name')}': {w.get('mode')}, physics_dt {w.get('physics_dt')}, epoch {w.get('epoch')}, "
        f"{len(w.get('instances', []))} instance(s)"
    )

    topics = watch_sensors(node, w)
    clocks.clear()
    end = time.monotonic() + args.seconds
    while time.monotonic() < end:
        rclpy.spin_once(node, timeout_sec=0.01)
    problems += check_sensors(topics, dt_ns, args.at_rest, w.get("geo_origin"))
    node.destroy_node()
    rclpy.shutdown()

    if len(clocks) < 2:
        problems.append("/clock did not move (paused, or not published)")
    else:
        steps = [b[0] - a[0] for a, b in zip(clocks, clocks[1:])]
        back = sum(1 for s in steps if s < 0)
        off = [s for s in steps if s != dt_ns]
        sim = (clocks[-1][0] - clocks[0][0]) / 1e9
        wall = clocks[-1][1] - clocks[0][1]
        rtf = sim / wall if wall > 0 else 0
        per_sim_s = (len(clocks) - 1) / sim if sim > 0 else 0
        print(
            f"/clock: {len(clocks)} messages, {sim:.3f} sim s in {wall:.3f} wall s (rtf {rtf:.2f}), "
            f"{per_sim_s:.1f} per sim s (want {1e9 / dt_ns:.1f})"
        )
        if back:
            problems.append(f"/clock went back {back} time(s)")
        if off:
            problems.append(f"/clock: {len(off)} of {len(steps)} steps are not physics_dt ({dt_ns} ns), e.g. {off[:5]}")
        if rtf < args.min_rtf:
            problems.append(f"rtf {rtf:.2f} is below {args.min_rtf}")

    for pr in problems:
        print("FAIL:", pr)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


TYPES = {
    "sensor_msgs/msg/Imu": ("sensor_msgs.msg", "Imu"),
    "sensor_msgs/msg/JointState": ("sensor_msgs.msg", "JointState"),
    "nav_msgs/msg/Odometry": ("nav_msgs.msg", "Odometry"),
    "sensor_msgs/msg/Image": ("sensor_msgs.msg", "Image"),
    "sensor_msgs/msg/PointCloud2": ("sensor_msgs.msg", "PointCloud2"),
    "sensor_msgs/msg/LaserScan": ("sensor_msgs.msg", "LaserScan"),
    "sensor_msgs/msg/CameraInfo": ("sensor_msgs.msg", "CameraInfo"),
    "sensor_msgs/msg/NavSatFix": ("sensor_msgs.msg", "NavSatFix"),
}


def from_navsat(m, origin):
    """The protocol's gps formula inverted: (x east, y north, z up) in m from a NavSatFix."""
    R = 6378137.0
    lat0, lon0, alt0 = origin["lat"], origin["lon"], origin["alt"]
    return (
        math.radians(m.longitude - lon0) * R * math.cos(math.radians(lat0)),
        math.radians(m.latitude - lat0) * R,
        m.altitude - alt0,
    )


def check_gps(topic, got, origin, truth, at_rest):
    """NavSatFix: a GPS fix, covariance diagonal and known; at rest, the fixes around the robot's
    truth (the antenna's offset from base_link is under 0.5 m) and spread as the covariance says."""
    out, m = [], got[-1]
    c = list(m.position_covariance)
    if (m.status.status, m.status.service, m.position_covariance_type) != (0, 1, 2):
        out.append(
            f"{topic}: status {m.status.status}, service {m.status.service}, covariance type {m.position_covariance_type}, want 0, 1, 2"
        )
    if c[0] != c[4] or any(c[i] for i in (1, 2, 3, 5, 6, 7)):
        out.append(f"{topic}: covariance {c}, want diag(h², h², v²)")
    pts = [from_navsat(x, origin) for x in got]
    mean = [sum(p[i] for p in pts) / len(pts) for i in range(3)]
    h = math.sqrt(c[0])
    spread = math.sqrt(sum((p[0] - mean[0]) ** 2 + (p[1] - mean[1]) ** 2 for p in pts) / (2 * max(1, len(pts) - 1)))
    print(
        f"  mean fix ({mean[0]:.3f}, {mean[1]:.3f}, {mean[2]:.3f}) m from geo_origin, horizontal spread {spread:.3f} m (sigma {h:g})"
    )
    if at_rest and truth:
        tp = truth[-1].pose.pose.position
        off = math.hypot(mean[0] - tp.x, mean[1] - tp.y)
        if off > 0.5 + 3 * h / math.sqrt(len(pts)):
            out.append(f"{topic}: the fixes average {off:.2f} m from the robot's truth ({tp.x:.2f}, {tp.y:.2f})")
        if h and len(pts) >= 20 and not 0.6 * h < spread < 1.5 * h:
            out.append(f"{topic}: horizontal spread {spread:.3f} m, the covariance says {h:g}")
        if not h and spread > 1e-3:
            out.append(f"{topic}: no noise declared, but the fixes spread {spread:.3f} m")
    return out


def watch_sensors(node, w):
    """Subscribe to every imu / joint_state / odometry / truth topic the world lists."""
    from rclpy.qos import QoSProfile, ReliabilityPolicy

    topics = {}
    for i in w.get("instances", []):
        entries = [(n, e["topic"], e["type"], e["kind"], e.get("rate")) for n, e in i.get("sensors", {}).items()]
        entries += [
            (
                n + "/camera_info",
                e["topic"] + "/camera_info",
                "sensor_msgs/msg/CameraInfo",
                "camera_info",
                e.get("rate"),
            )
            for n, e in i.get("sensors", {}).items()
            if e["kind"] in ("camera", "depth")
        ]
        entries += [(link, t, "nav_msgs/msg/Odometry", "truth", None) for link, t in i.get("truth", {}).items()]
        for name, topic, type_name, kind, rate in entries:
            if type_name not in TYPES:
                continue
            mod, cls = TYPES[type_name]
            got = []
            topics[topic] = {"kind": kind, "name": name, "rate": rate, "got": got}
            node.create_subscription(
                getattr(__import__(mod, fromlist=[cls]), cls),
                topic,
                got.append,
                QoSProfile(depth=1000, reliability=ReliabilityPolicy.RELIABLE),
            )
    return topics


def check_sensors(topics, dt_ns, at_rest, origin=None):
    problems = []
    for topic, t in sorted(topics.items()):
        got = t["got"]
        if len(got) < 3:
            problems.append(f"{topic}: {len(got)} message(s)")
            continue
        stamps = [m.header.stamp.sec * 1_000_000_000 + m.header.stamp.nanosec for m in got]
        sim = (stamps[-1] - stamps[0]) / 1e9
        want = t["rate"] or 1e9 / dt_ns
        per_s = (len(got) - 1) / sim if sim > 0 else 0
        print(f"{topic}: {len(got)} messages, {per_s:.1f} per sim s (want {want:g})")
        if abs(per_s - want) > 0.05 * want:
            problems.append(f"{topic}: {per_s:.1f} per sim s, want {want:g}")
        if any(b <= a for a, b in zip(stamps, stamps[1:])):
            problems.append(f"{topic}: stamps do not always go forward")
        if any(s % dt_ns for s in stamps):
            problems.append(f"{topic}: stamps off the physics step grid")
        m = got[-1]
        kind = t["kind"]
        if kind == "truth" and (m.header.frame_id != "world" or m.child_frame_id != t["name"]):
            problems.append(
                f"{topic}: frames {m.header.frame_id!r} -> {m.child_frame_id!r}, want 'world' -> {t['name']!r}"
            )
        if kind == "odometry" and m.header.frame_id != "odom":
            problems.append(f"{topic}: frame {m.header.frame_id!r}, want 'odom'")
        if kind == "joint_state" and (not m.name or len(m.position) != len(m.name) or len(m.velocity) != len(m.name)):
            problems.append(f"{topic}: names {list(m.name)}, {len(m.position)} positions, {len(m.velocity)} velocities")
        if kind == "imu" and at_rest:
            a = m.linear_acceleration
            if abs(a.z - 9.81) > 0.5 or abs(a.x) > 0.5 or abs(a.y) > 0.5:
                problems.append(f"{topic}: at rest reads ({a.x:.2f}, {a.y:.2f}, {a.z:.2f}), want about (0, 0, 9.81)")
        if kind in ("camera", "depth"):
            want_enc = "rgb8" if kind == "camera" else "32FC1"
            if m.encoding != want_enc or len(m.data) != m.step * m.height or m.width == 0:
                problems.append(f"{topic}: {m.width}x{m.height} {m.encoding}, {len(m.data)} bytes")
            print(f"  {m.width}x{m.height} {m.encoding}, mean byte {sum(m.data[::97]) / max(1, len(m.data[::97])):.1f}")
        if kind == "gps":
            if not origin:
                problems.append(f"{topic}: a gps sensor, but /fw_sim/world has no geo_origin")
            else:
                ns = topic.split("/")[1]
                problems += check_gps(topic, got, origin, topics.get(f"/{ns}/truth/base_link", {}).get("got"), at_rest)
        if kind == "lidar":
            n = m.width * m.height if hasattr(m, "point_step") else sum(1 for r in m.ranges if r < float("inf"))
            print(f"  {n} points")
        if kind == "truth":
            p = m.pose.pose.position
            print(f"  {t['name']} at ({p.x:.3f}, {p.y:.3f}, {p.z:.3f})")
    return problems


if __name__ == "__main__":
    sys.exit(main())
