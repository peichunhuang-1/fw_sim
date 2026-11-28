#!/usr/bin/env python3
"""Is a camera's image the scene at its stamp? (plan S4 to-do "render 的延遲"), from outside (rclpy).

    python3 tests/check_render_latency.py [--ns r1] [--wall-x 2.9] [--cam-x 0.20] [--speed 0.3] [--seconds 4]

Run by tests/check_render_latency.sh, which places a rover with one depth camera (on cam_link, looking along +x)
at the origin and a wall whose near face is at x = --wall-x. This drives the rover's base (base_twist) at --speed
towards the wall and, for every depth image, compares the depth at its centre with the wall's distance from the
camera in the world's truth at the image's stamp: wall_x - (truth x + cam_x). A camera that shows an older frame
reads farther than the truth by speed * lag; the lag is reported in ms, in physics steps and in camera periods.
Exit status 0 when the image is the scene of its own step (|lag| within one physics step).
"""

import argparse
import json
import math
import statistics
import sys
import time


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ns", default="r1")
    p.add_argument("--wall-x", type=float, default=2.9, help="x of the wall's near face (m)")
    p.add_argument("--cam-x", type=float, default=0.20, help="the camera frame's x on base_link (m)")
    p.add_argument("--speed", type=float, default=0.3, help="m/s towards the wall")
    p.add_argument("--seconds", type=float, default=4.0, help="world time to drive")
    p.add_argument("--show", action="store_true", help="print every image's depth against the truth's")
    a = p.parse_args()

    import numpy as np
    import rclpy
    from geometry_msgs.msg import Twist
    from nav_msgs.msg import Odometry
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from sensor_msgs.msg import Image
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("render_latency")
    rel = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    big = QoSProfile(depth=1000, reliability=ReliabilityPolicy.RELIABLE)
    st = {"world": None, "truth": {}, "images": []}
    ns = lambda t: t.sec * 1_000_000_000 + t.nanosec  # noqa: E731

    def on_truth(m):
        st["truth"][ns(m.header.stamp)] = (m.pose.pose.position.x, m.twist.twist.linear.x)

    def on_depth(m):
        img = np.frombuffer(bytes(m.data), dtype=np.float32).reshape(m.height, m.width)
        c = img[m.height // 2 - 2:m.height // 2 + 2, m.width // 2 - 2:m.width // 2 + 2]
        st["images"].append((ns(m.header.stamp), float(np.median(c))))

    node.create_subscription(String, "/fw_sim/world", lambda m: st.__setitem__("world", json.loads(m.data)),
                             QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL))
    node.create_subscription(Odometry, f"/{a.ns}/truth/base_link", on_truth, big)
    node.create_subscription(Image, f"/{a.ns}/depth", on_depth, big)
    base = node.create_publisher(Twist, f"/{a.ns}/base/cmd", rel)

    def spin_until(cond, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end and not cond():
            rclpy.spin_once(node, timeout_sec=0.01)
        return cond()

    if not spin_until(lambda: st["world"] and st["truth"] and st["images"], 30):
        print("FAIL: no /fw_sim/world, truth or depth image")
        return 1
    dt = st["world"]["physics_dt"]
    inst = next(i for i in st["world"]["instances"] if i["ns"] == a.ns)
    rate = inst["sensors"]["depth"]["rate"]
    st["images"].clear()
    t0 = max(st["truth"])
    cmd = Twist()
    cmd.linear.x = a.speed
    base.publish(cmd)
    spin_until(lambda: max(st["truth"]) - t0 > a.seconds * 1e9, 120)
    base.publish(Twist())  # stop: zero once, then let go
    spin_until(lambda: False, 0.5)

    lags = []
    for stamp, depth in st["images"]:
        x, v = st["truth"].get(stamp, (None, None))
        if x is None or v < 0.5 * a.speed:  # no truth at that step, or not up to speed yet
            continue
        want = a.wall_x - (x + a.cam_x)
        lags.append((depth - want) / v)  # > 0: the image is older than its stamp
        if a.show:
            print(f"  t {stamp / 1e9:7.3f} s: depth {depth:.4f} m, the truth's {want:.4f} m (x {x:.4f}, v {v:.3f})")
    if len(lags) < 5:
        print(f"FAIL: only {len(lags)} images while moving ({len(st['images'])} in all)")
        return 1
    lag = statistics.median(lags)
    spread = statistics.pstdev(lags)
    print(f"{len(lags)} depth images at {rate} Hz while driving at {a.speed} m/s; physics_dt {dt * 1e3:g} ms")
    print(f"image older than its stamp by {lag * 1e3:+.2f} ms (median; spread {spread * 1e3:.2f} ms) = "
          f"{lag / dt:+.2f} physics steps = {lag * rate:+.3f} camera periods")
    ok = math.isfinite(lag) and abs(lag) <= dt
    print("OK: each image is the scene of its own step" if ok else
          "FAIL: the image is not the scene of its stamp's step")
    node.destroy_node()
    rclpy.try_shutdown()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
