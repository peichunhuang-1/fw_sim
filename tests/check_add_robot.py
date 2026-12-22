#!/usr/bin/env python3
"""Adding a robot to a world leaves the robots already there where they are (plan S2 to-do), from outside.

    python3 tests/check_add_robot.py [--port 47812] [--ns r1] [--robot-yaml /robots/rover/robot.yaml]

With r1 in the world (tests/test_world.sh rover), this drives r1's base 0.3 m/s for 2 s of world time, stops it,
then adds a static box 2 m away, places a second rover (r9, 1 m to the side) and removes it again. The world changes
only while paused (plan 2026-11-28-plan-viewer-and-world-folder.md, W9), so each of the three is made paused and the
world resumed. It expects r9 to be built in full (at the first physics step after the resume), and r1 not to move at
any of the three (it jumped back to where it was placed while omni.physx.fabric did not track a robot added mid-run,
and a robot added while paused loaded the physics again: the plans).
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
    p.add_argument("--robot-yaml", default="/robots/rover/robot.yaml")
    a = p.parse_args()

    import rclpy
    from geometry_msgs.msg import Twist
    from nav_msgs.msg import Odometry
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("check_add_robot")
    rel = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    st = {"truth": None, "world": None, "t": 0}

    def on_truth(m):
        st["truth"] = (m.pose.pose.position.x, m.pose.pose.position.y)
        st["t"] = m.header.stamp.sec + m.header.stamp.nanosec * 1e-9

    node.create_subscription(Odometry, f"/{a.ns}/truth/base_link", on_truth, rel)
    node.create_subscription(
        String,
        "/fw_sim/world",
        lambda m: st.__setitem__("world", json.loads(m.data)),
        QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL),
    )
    base = node.create_publisher(Twist, f"/{a.ns}/base/cmd", rel)

    def spin(cond, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end and not cond():
            rclpy.spin_once(node, timeout_sec=0.01)
        return cond()

    if not spin(lambda: st["truth"] is not None and st["world"] is not None, 15):
        print("FAIL: no truth or /fw_sim/world")
        return 1
    problems = []
    start = st["t"]
    cmd = Twist()
    cmd.linear.x = 0.3
    base.publish(cmd)
    spin(lambda: st["t"] - start > 2.0, 60)
    base.publish(Twist())
    t_stop = st["t"]
    spin(lambda: st["t"] - t_stop > 0.5, 30)
    before = st["truth"]
    print(f"{a.ns} drove to ({before[0]:.3f}, {before[1]:.3f})")
    if math.hypot(*before) < 0.3:
        problems.append(f"{a.ns} did not move ({before})")

    def jumped(what):
        """r1 where it was before `what` (each step compared with the one before it)"""
        nonlocal before
        t = st["t"]
        spin(lambda: st["t"] - t > 0.5, 30)
        now = st["truth"]
        d = math.hypot(now[0] - before[0], now[1] - before[1])
        print(f"after {what}: {a.ns} at ({now[0]:.3f}, {now[1]:.3f}), {d:.4f} m from before")
        if d > 0.01:
            problems.append(f"{what} moved {a.ns} by {d:.3f} m")
        before = now

    def paused(cmd, **fields):
        """`cmd` with the world paused (it changes only then), resumed after"""
        request(a.port, "pause")
        try:
            return request(a.port, cmd, **fields)
        finally:
            request(a.port, "resume")

    refused = request(a.port, "add_box", name="check_add_robot", size=[0.2, 0.2, 0.2], position=[0, 0, 0])
    if refused.get("ok") or "paused" not in str(refused.get("error")):
        problems.append(f"a change while the world runs was not refused: {refused}")
    r = paused(
        "add_box", name="check_add_robot", size=[0.2, 0.2, 0.2], position=[before[0] - 2.0, before[1] - 2.0, 0.1]
    )
    if not r.get("ok"):
        problems.append(f"add a box: {r.get('error')}")
    jumped("adding a box")
    r = paused("add_instance", robot_yaml=a.robot_yaml, ns="r9", position=[before[0], before[1] + 1.0, 0.0])
    if not r.get("ok"):
        problems.append(f"add r9: {r.get('error')}")
    else:
        declared = r["instance"]["declared"]
        jumped("adding r9")
        # built a step after it is placed (PhysX takes it in when it simulates): /fw_sim/world has it by now
        r9 = next((i for i in st["world"]["instances"] if i["ns"] == "r9"), None)
        if r9 is None or sorted(r9["sensors"]) != declared["sensors"] or list(r9["truth"]) != declared["truth"]:
            problems.append(f"r9 not built in full: {r9 and (sorted(r9['sensors']), list(r9['truth']))} of {declared}")
        r = paused("remove_instance", ns="r9")
        if not r.get("ok"):
            problems.append(f"remove r9: {r.get('error')}")
        jumped("removing r9")
    for line in problems:
        print(f"FAIL: {line}")
    print("OK" if not problems else "FAIL")
    node.destroy_node()
    rclpy.try_shutdown()
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
