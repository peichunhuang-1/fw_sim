#!/usr/bin/env python3
"""S3 check: commands reach a running world's robot, and its truth reacts (rclpy, from outside).

    python3 tests/check_actuators.py [--ns r1]

Needs the rover (examples/rover) placed as `ns`, standing still. In world time:
  1. wheels (joint_velocity) at 5 rad/s for 2 s: joints read back about 5 rad/s and truth moves
     forward (about 0.3 m/s: wheel radius 0.06); then 0: it stops
  2. a joint not in the entry is ignored (the world warns once; nothing breaks)
  3. base (base_twist) 0.3 m/s and 0.5 rad/s for 2 s: truth moves and turns; then 0: it stops
Exit status 0 when everything holds.
"""

import argparse
import math
import sys
import time


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ns", default="r1")
    a = p.parse_args()

    import rclpy
    from geometry_msgs.msg import Twist
    from nav_msgs.msg import Odometry
    from rclpy.qos import QoSProfile, ReliabilityPolicy
    from rosgraph_msgs.msg import Clock
    from sensor_msgs.msg import JointState

    rclpy.init()
    node = rclpy.create_node("fw_sim_check_actuators")
    qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    st = {"t": None, "truth": None, "js": None}
    node.create_subscription(Clock, "/clock", lambda m: st.__setitem__("t", m.clock.sec + m.clock.nanosec * 1e-9), qos)
    node.create_subscription(Odometry, f"/{a.ns}/truth/base_link", lambda m: st.__setitem__("truth", m), qos)
    node.create_subscription(JointState, f"/{a.ns}/joints", lambda m: st.__setitem__("js", m), qos)
    wheels = node.create_publisher(JointState, f"/{a.ns}/wheels/cmd", qos)
    base = node.create_publisher(Twist, f"/{a.ns}/base/cmd", qos)
    problems = []

    def spin_until(cond, timeout=15.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end and not cond():
            rclpy.spin_once(node, timeout_sec=0.01)
        return cond()

    def wait_sim(seconds, every=None):
        """Run for `seconds` of world time, calling every() each 50 ms of wall time (a command stream)."""
        t0 = st["t"]
        last = 0.0
        while st["t"] - t0 < seconds:
            if every and time.monotonic() - last > 0.05:
                every()
                last = time.monotonic()
            rclpy.spin_once(node, timeout_sec=0.01)

    def pose():
        m = st["truth"].pose.pose
        yaw = 2 * math.atan2(m.orientation.z, m.orientation.w)
        return m.position.x, m.position.y, yaw

    if not spin_until(lambda: st["t"] is not None and st["truth"] is not None and st["js"] is not None):
        print(f"FAIL: no /clock, /{a.ns}/truth/base_link or /{a.ns}/joints (world, instance or ROS_DOMAIN_ID?)")
        return 1
    while wheels.get_subscription_count() == 0 or base.get_subscription_count() == 0:
        if not spin_until(lambda: wheels.get_subscription_count() and base.get_subscription_count(), 5):
            print(f"FAIL: the world does not subscribe /{a.ns}/wheels/cmd and /{a.ns}/base/cmd")
            return 1

    def speeds(v, names=("fl", "fr", "rl", "rr")):
        def send():
            wheels.publish(JointState(name=list(names), velocity=[float(v)] * len(names)))

        return send

    x0, y0, _ = pose()
    wait_sim(2.0, speeds(5.0))
    js = st["js"]
    got = dict(zip(js.name, js.velocity))
    x1, y1, _ = pose()
    print(f"wheels 5 rad/s: joints {', '.join(f'{k} {v:.3f}' for k, v in got.items())}; moved {x1 - x0:.3f} m in x")
    if any(abs(got.get(j, 0) - 5.0) > 0.05 for j in ("fl", "fr", "rl", "rr")):
        problems.append(f"wheels: the joints do not follow 5 rad/s: {got}")
    if not 0.3 < x1 - x0 < 0.8:
        problems.append(f"wheels: the rover moved {x1 - x0:.3f} m in x in 2 s, want about 0.6")
    wait_sim(1.0, speeds(0.0))
    xa, _, _ = pose()
    wait_sim(1.0, speeds(0.0))
    xb, _, _ = pose()
    print(f"wheels 0: moved {xb - xa:.4f} m in the last second")
    if abs(xb - xa) > 0.01:
        problems.append(f"wheels 0: the rover still moves ({xb - xa:.4f} m/s)")

    wheels.publish(JointState(name=["fl", "nope"], velocity=[0.0, 1.0]))  # 'nope' is ignored, with a warning
    wait_sim(0.2)

    x0, y0, yaw0 = pose()
    wait_sim(2.0, lambda: base.publish(Twist(linear=type(Twist().linear)(x=0.3), angular=type(Twist().angular)(z=0.5))))
    x1, y1, yaw1 = pose()
    dyaw = math.remainder(yaw1 - yaw0, 2 * math.pi)
    dist = math.hypot(x1 - x0, y1 - y0)
    print(f"base 0.3 m/s, 0.5 rad/s: moved {dist:.3f} m, turned {dyaw:.3f} rad")
    if not 0.4 < dist < 0.8:
        problems.append(f"base: moved {dist:.3f} m in 2 s, want about 0.6")
    if not 0.7 < dyaw < 1.3:
        problems.append(f"base: turned {dyaw:.3f} rad in 2 s, want about 1.0")
    wait_sim(1.0, lambda: base.publish(Twist()))
    xa, ya, _ = pose()
    wait_sim(1.0)
    xb, yb, _ = pose()
    print(f"base 0: moved {math.hypot(xb - xa, yb - ya):.4f} m in the last second")
    if math.hypot(xb - xa, yb - ya) > 0.01:
        problems.append("base 0: the rover still moves")

    node.destroy_node()
    rclpy.shutdown()
    for pr in problems:
        print("FAIL:", pr)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
