#!/usr/bin/env python3
"""Are a camera's image and a lidar's scan the scene at their stamp? (plan S4 to-dos "render 的延遲", lidar on the
GPU), from outside (rclpy).

    python3 tests/check_render_latency.py [--ns r1] [--wall-x 2.9] [--cam-x 0.20] [--lidar-x 0.05] [--speed 0.3]

Run by tests/check_render_latency.sh, which places a rover with one depth camera (on cam_link, looking along +x)
and a lidar (on lidar_link) at the origin and a wall whose near face is at x = --wall-x. This drives the rover's
base (base_twist) at --speed towards the wall and, for every depth image, compares the depth at its centre with the
wall's distance from the camera in the world's truth at the image's stamp: wall_x - (truth x + cam_x); for every
lidar scan, the same with the x of its points on the wall ahead (the wall is square to the rover: every point on
it has that x in the lidar's frame). A sensor that shows an older scene reads farther than the truth by
speed * lag; the lag is reported in ms, in physics steps and in sensor periods. Exit status 0 when each is the
scene of its own step (|lag| within one physics step). A robot without a lidar is checked for its camera only.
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
    p.add_argument("--lidar-x", type=float, default=0.05, help="the lidar frame's x on base_link (m)")
    p.add_argument("--speed", type=float, default=0.3, help="m/s towards the wall")
    p.add_argument("--seconds", type=float, default=4.0, help="world time to drive")
    p.add_argument("--show", action="store_true", help="print every image's depth against the truth's")
    a = p.parse_args()

    import numpy as np
    import rclpy
    from geometry_msgs.msg import Twist
    from nav_msgs.msg import Odometry
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from sensor_msgs.msg import Image, PointCloud2
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("render_latency")
    rel = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    big = QoSProfile(depth=1000, reliability=ReliabilityPolicy.RELIABLE)
    st = {"world": None, "truth": {}, "images": [], "scans": []}
    ns = lambda t: t.sec * 1_000_000_000 + t.nanosec  # noqa: E731

    def on_truth(m):
        st["truth"][ns(m.header.stamp)] = (m.pose.pose.position.x, m.twist.twist.linear.x)

    def on_depth(m):
        img = np.frombuffer(bytes(m.data), dtype=np.float32).reshape(m.height, m.width)
        c = img[m.height // 2 - 2 : m.height // 2 + 2, m.width // 2 - 2 : m.width // 2 + 2]
        st["images"].append((ns(m.header.stamp), float(np.median(c))))

    def on_scan(m):
        pts = np.frombuffer(bytes(m.data), dtype=np.float32).reshape(-1, m.point_step // 4)[:, :3]
        wall = pts[(np.abs(pts[:, 1]) < 0.3) & (np.abs(pts[:, 2]) < 0.15) & (pts[:, 0] > 0.3)]  # ahead, not the ground
        st["scans"].append((ns(m.header.stamp), float(np.median(wall[:, 0])) if len(wall) else math.nan))

    node.create_subscription(PointCloud2, f"/{a.ns}/lidar", on_scan, big)
    node.create_subscription(
        String,
        "/fw_sim/world",
        lambda m: st.__setitem__("world", json.loads(m.data)),
        QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL),
    )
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
    lidar = inst["sensors"].get("lidar")
    st["images"].clear()
    st["scans"].clear()
    t0 = max(st["truth"])
    cmd = Twist()
    cmd.linear.x = a.speed
    base.publish(cmd)
    spin_until(lambda: max(st["truth"]) - t0 > a.seconds * 1e9, 120)
    base.publish(Twist())  # stop: zero once, then let go
    spin_until(lambda: False, 0.5)

    def lag_of(what, readings, offset, hz):
        lags = []
        for stamp, reading in readings:
            x, v = st["truth"].get(stamp, (None, None))
            if x is None or v < 0.5 * a.speed or not math.isfinite(reading):  # no truth then, or not up to speed
                continue
            want = a.wall_x - (x + offset)
            lags.append((reading - want) / v)  # > 0: older than its stamp
            if a.show:
                print(
                    f"  {what} t {stamp / 1e9:7.3f} s: {reading:.4f} m, the truth's {want:.4f} m (x {x:.4f}, v {v:.3f})"
                )
        if len(lags) < 5:
            print(f"FAIL: {what}: only {len(lags)} readings while moving ({len(readings)} in all)")
            return False
        lag = statistics.median(lags)
        spread = statistics.pstdev(lags)
        print(f"{what}: {len(lags)} readings at {hz} Hz while driving at {a.speed} m/s; physics_dt {dt * 1e3:g} ms")
        print(
            f"  older than its stamp by {lag * 1e3:+.2f} ms (median; spread {spread * 1e3:.2f} ms) = "
            f"{lag / dt:+.2f} physics steps = {lag * hz:+.3f} periods"
        )
        good = math.isfinite(lag) and abs(lag) <= dt
        print(
            f"  OK: each {what} reading is the scene of its own step"
            if good
            else f"  FAIL: the {what} reading is not the scene of its stamp's step"
        )
        return good

    ok = lag_of("depth", st["images"], a.cam_x, rate)
    if lidar:
        ok = lag_of("lidar", st["scans"], a.lidar_x, lidar["rate"]) and ok
    else:
        print("(no lidar on this robot: the camera only)")
    node.destroy_node()
    rclpy.try_shutdown()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
