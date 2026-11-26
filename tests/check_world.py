#!/usr/bin/env python3
"""Checks a running world against the fw simulator protocol, from the outside (rclpy).

    python3 tests/check_world.py [--seconds 5] [--min-rtf 0.5]

S0 checks: /fw_sim/world arrives (latched) and is well formed; /clock moves at every physics
step: each message advances by physics_dt, never goes back, and arrives at about 1/physics_dt
per simulated second. Run it against fw's tools/fw_sim_mock.py first: that proves the checker.
Exit status 0 when everything holds.
"""

import argparse
import json
import sys
import time


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--seconds", type=float, default=5.0, help="how long to watch /clock (wall seconds)")
    p.add_argument("--timeout", type=float, default=10.0, help="how long to wait for /fw_sim/world")
    p.add_argument("--min-rtf", type=float, default=0.0, help="fail when the world runs slower than this")
    p.add_argument("--show", action="store_true", help="print the /fw_sim/world message")
    p.add_argument("--instance", action="append", default=[], metavar="NS",
                   help="fail unless the world lists this instance (repeatable)")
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
    node.create_subscription(Clock, "/clock", lambda m: clocks.append((m.clock.sec * 1_000_000_000 + m.clock.nanosec, time.monotonic())),
                             QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE))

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
    dt_ns = round(w.get("physics_dt", 0) * 1e9)
    print(f"world '{w.get('name')}': {w.get('mode')}, physics_dt {w.get('physics_dt')}, epoch {w.get('epoch')}, "
          f"{len(w.get('instances', []))} instance(s)")

    clocks.clear()
    end = time.monotonic() + args.seconds
    while time.monotonic() < end:
        rclpy.spin_once(node, timeout_sec=0.01)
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
        print(f"/clock: {len(clocks)} messages, {sim:.3f} sim s in {wall:.3f} wall s (rtf {rtf:.2f}), "
              f"{per_sim_s:.1f} per sim s (want {1e9 / dt_ns:.1f})")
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


if __name__ == "__main__":
    sys.exit(main())
