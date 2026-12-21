#!/usr/bin/env python3
"""P2 check: a reset of a running world, with this script as a fw box (rclpy, from outside).

    python3 tests/check_reset.py [--port 47812] [--ns r1]

The box says hello (its node is this script's), drives the rover's wheels for 1 s of world time,
then asks the world for a reset on the control channel. It expects:
  - op reset with epoch e+1 on /fw_sim/control, and no /clock while it has not said ready
  - after its ready: op start with the same epoch, /fw_sim/world with that epoch, /clock from 0 again
  - the rover back where it was placed and at rest, and the old wheel command no longer held
A second reset with a box that never says ready must start anyway after the world's timeout.
Exit status 0 when everything holds.
"""

import argparse
import json
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
from world_ctl import request  # noqa: E402


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47812)
    p.add_argument("--ns", default="r1")
    p.add_argument("--timeout", type=float, default=10.0, help="the world's --reset-timeout")
    a = p.parse_args()

    import rclpy
    from nav_msgs.msg import Odometry
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from rosgraph_msgs.msg import Clock
    from sensor_msgs.msg import JointState
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("ctl", namespace=f"/{a.ns}")
    rel = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    latched = QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
    st = {"t": None, "truth": None, "world": None, "control": [], "clock_n": 0}

    def on_clock(m):
        st["t"] = m.clock.sec + m.clock.nanosec * 1e-9
        st["clock_n"] += 1

    node.create_subscription(Clock, "/clock", on_clock, rel)
    node.create_subscription(Odometry, f"/{a.ns}/truth/base_link", lambda m: st.__setitem__("truth", m), rel)
    node.create_subscription(
        String,
        "/fw_sim/world",
        lambda m: st.__setitem__("world", json.loads(m.data)),
        QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL),
    )
    node.create_subscription(
        String,
        "/fw_sim/control",
        lambda m: st["control"].append(json.loads(m.data)),
        QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE),
    )
    hello_pub = node.create_publisher(String, "/fw_sim/hello", latched)
    status_pub = node.create_publisher(
        String, "/fw_sim/status", QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE)
    )
    wheels = node.create_publisher(JointState, f"/{a.ns}/wheels/cmd", rel)
    problems = []

    def spin(cond, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end and not cond():
            rclpy.spin_once(node, timeout_sec=0.01)
        return cond()

    if not spin(lambda: st["t"] is not None and st["truth"] is not None and st["world"] is not None, 15):
        print("FAIL: no /clock, truth or /fw_sim/world")
        return 1
    epoch0 = st["world"]["epoch"]
    launch = f"check{os.getpid()}"
    base = {
        "proto": 1,
        "launch": launch,
        "box": "ctl",
        "boxes": ["ctl"],
        "node": f"/{a.ns}/ctl",
        "ns": a.ns,
        "mode": st["world"]["mode"],
        "fw_version": "check",
        "ros_distro": "humble",
    }
    hello_pub.publish(String(data=json.dumps({**base, "op": "hello"})))
    spin(lambda: False, 1.0)  # the world hears the hello

    def pos():
        q = st["truth"].pose.pose.position
        return (q.x, q.y, q.z)

    def drive():  # a command the reset must drop
        t0 = st["t"]
        while st["t"] - t0 < 1.0:
            wheels.publish(JointState(name=["fl", "fr", "rl", "rr"], velocity=[5.0] * 4))
            spin(lambda: False, 0.05)

    before = pos()
    drive()
    print(f"drove {math.dist(before, pos()):.3f} m before the reset")

    st["control"].clear()
    request(a.port, "reset")
    if not spin(lambda: any(c.get("op") == "reset" for c in st["control"]), 5):
        problems.append("no op reset on /fw_sim/control")
    rc = [c for c in st["control"] if c.get("op") == "reset"]
    epoch = rc[0]["epoch"] if rc else None
    if epoch != epoch0 + 1:
        problems.append(f"reset epoch {epoch}, want {epoch0 + 1}")
    s1 = request(a.port, "status")
    spin(lambda: False, 1.0)
    s2 = request(a.port, "status")  # the world's own clock: messages already on the way do not count
    if not s2.get("resetting") or s2["t_ns"] != s1["t_ns"]:
        problems.append(
            f"the world's time moved during the reset ({s1['t_ns']} -> {s2['t_ns']} ns) before the box was ready"
        )
    status_pub.publish(
        String(data=json.dumps({"proto": 1, "op": "ready", "launch": launch, "box": "ctl", "epoch": epoch}))
    )
    if not spin(lambda: any(c.get("op") == "start" and c.get("epoch") == epoch for c in st["control"]), 5):
        problems.append("no op start after ready")
    spin(lambda: st["world"]["epoch"] == epoch, 3)
    if st["world"]["epoch"] != epoch:
        problems.append(f"/fw_sim/world epoch {st['world']['epoch']}, want {epoch}")
    spin(lambda: False, 0.3)
    if st["t"] > 1.0:
        problems.append(f"/clock at {st['t']:.3f} s after start, want it from 0 again")
    t0 = st["t"]
    spin(lambda: st["t"] - t0 > 1.0, 10)  # 1 s of world time with no command
    start = pos()  # where the reset put it: where it was placed (the state when the timeline started playing)
    v = st["truth"].twist.twist.linear
    print(
        f"after the reset: at ({start[0]:.3f}, {start[1]:.3f}, {start[2]:.3f}), speed {math.hypot(v.x, v.y):.4f} m/s "
        f"(the held command was dropped), /clock {st['t']:.3f} s"
    )
    if math.hypot(v.x, v.y) > 0.01:
        problems.append("the rover still moves after the reset: the old command is still held")
    drive()
    print(f"drove {math.dist(start, pos()):.3f} m again")

    # a reset with a box that never answers: the world starts after its timeout
    st["control"].clear()
    t = time.monotonic()
    request(a.port, "reset")
    ok = spin(lambda: any(c.get("op") == "start" for c in st["control"]), a.timeout + 10)
    waited = time.monotonic() - t
    print(f"reset without a ready: start after {waited:.1f} s")
    if not ok:
        problems.append("a reset without a ready never started")
    elif waited < a.timeout - 1:
        problems.append(f"started after {waited:.1f} s without the box's ready (timeout {a.timeout:g} s)")
    spin(lambda: False, 1.0)
    off = math.dist(start, pos())
    print(f"after the second reset: {off:.4f} m from where the first one put it")
    if off > 0.02:
        problems.append(
            f"the second reset put the rover {off:.3f} m from where the first one did (not back where it was placed)"
        )

    hello_pub.publish(String(data=json.dumps({**base, "op": "bye"})))
    spin(lambda: False, 0.5)
    node.destroy_node()
    rclpy.shutdown()
    for pr in problems:
        print("FAIL:", pr)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
