#!/usr/bin/env python3
"""Lockstep on a running world (opened in either mode: it takes lockstep from this box's hello), with this script as
a fw box (rclpy, from outside).

    python3 tests/check_lockstep.py [--port 47812] [--ns r1] [--steps 300]

The box says hello (mode lockstep), waits for the world to run lockstep, then answers each /fw_sim/step with done
once the step's `sent` of /<ns>/imu and /<ns>/truth/base_link have all arrived, sending a wheel command every 10
steps and reporting it in `cmds`. It expects:
  - step 0 with nothing sent, then steps 1, 2, ... one at a time, never ahead of its done
  - every message `sent` counts arrives (reliable), stamped with the step's time
  - the world waits while the box holds back its done
  - a reset with ready.cmds starts a new epoch at step 0
  - after the bye the world goes back to realtime by itself, at once (when it was opened so)
  - a launch run again starts from step 0 of a new epoch, however soon: right after the bye, and after a launch that
    ended without one (when it was opened in realtime)
Exit status 0 when everything holds.
"""

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
from world_ctl import request


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47812)
    p.add_argument("--ns", default="r1")
    p.add_argument("--steps", type=int, default=300)
    a = p.parse_args()

    import rclpy
    from nav_msgs.msg import Odometry
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from sensor_msgs.msg import Imu, JointState
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("ctl", namespace=f"/{a.ns}")
    rel = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
    latched1 = QoSProfile(depth=1, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
    latched = QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL)
    imu_t, truth_t = f"/{a.ns}/imu", f"/{a.ns}/truth/base_link"
    got = {imu_t: 0, truth_t: 0}
    st = {"world": None, "step": None, "steps": [], "control": [], "bad_stamp": 0}
    st["ready_as"] = None  # the launch that answers a reset at once

    def on_data(topic):
        def cb(m):
            got[topic] += 1
            s, w = st["step"], st["world"]
            # Not beside the last step of an earlier launch: /fw_sim/step is transient_local, and the world has gone on
            # in realtime since
            if (
                s
                and w
                and w["mode"] == "lockstep"
                and s["epoch"] == w["epoch"]
                and m.header.stamp.sec * 1_000_000_000 + m.header.stamp.nanosec > s["t_ns"] + 2_000_000
            ):
                st["bad_stamp"] += 1  # data from a step the world should not have taken yet

        return cb

    node.create_subscription(Imu, imu_t, on_data(imu_t), QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE))
    node.create_subscription(
        Odometry, truth_t, on_data(truth_t), QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE)
    )
    node.create_subscription(String, "/fw_sim/world", lambda m: st.__setitem__("world", json.loads(m.data)), latched1)

    def on_step(m):
        s = json.loads(m.data)
        st["step"] = s
        st["steps"].append(s)

    node.create_subscription(String, "/fw_sim/step", on_step, latched1)

    def on_control(m):  # as an fw box: a reset is answered with ready
        c = json.loads(m.data)
        st["control"].append(c)
        if c.get("op") == "reset" and st["ready_as"]:
            ready = {"proto": 1, "op": "ready", "launch": st["ready_as"], "box": "ctl", "epoch": c["epoch"], "cmds": {}}
            status_pub.publish(String(data=json.dumps(ready)))

    node.create_subscription(String, "/fw_sim/control", on_control, rel)
    hello_pub = node.create_publisher(String, "/fw_sim/hello", latched)
    done_pub = node.create_publisher(
        String, "/fw_sim/done", QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE)
    )
    status_pub = node.create_publisher(
        String, "/fw_sim/status", QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE)
    )
    wheels = node.create_publisher(JointState, f"/{a.ns}/wheels/cmd", rel)
    problems = []

    def spin(cond, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end and not cond():
            rclpy.spin_once(node, timeout_sec=0.005)
        return cond()

    if not spin(lambda: st["world"] is not None, 15):
        print("FAIL: no /fw_sim/world")
        return 1
    if not spin(lambda: wheels.get_subscription_count() > 0, 10):
        print(f"FAIL: the world does not subscribe /{a.ns}/wheels/cmd")
        return 1
    opened = st["world"]["mode"]
    launch = f"check{os.getpid()}"
    base = {
        "proto": 1,
        "launch": launch,
        "box": "ctl",
        "boxes": ["ctl"],
        "node": f"/{a.ns}/ctl",
        "ns": a.ns,
        "mode": "lockstep",
        "fw_version": "check",
        "ros_distro": "humble",
    }
    hello_pub.publish(String(data=json.dumps({**base, "op": "hello"})))
    # the world runs in the mode of the launch that connects (sim-protocol.md, hello): after the hello, its
    # /fw_sim/world says lockstep, and its steps are of that message's epoch (a new one when it switched)
    if not spin(
        lambda: (
            st["world"]["mode"] == "lockstep" and st["step"] is not None and st["step"]["epoch"] == st["world"]["epoch"]
        ),
        10,
    ):
        print(f"FAIL: the world did not take lockstep from the hello: it runs {st['world']['mode']}")
        return 1
    if opened != "lockstep":
        print(f"the world opened in {opened} and took lockstep from the hello: epoch {st['world']['epoch']}")
    first = st["step"]
    print(f"first step seen: k {first['k']}, sent {first['sent']}")
    if first["k"] == 0 and first["sent"]:
        problems.append(f"step 0 carries data: {first['sent']} (rule 1)")
    epoch = st["world"]["epoch"]
    k0 = st["step"]["k"]
    seen0 = {t: got[t] for t in got}
    sent0 = {t: first["sent"].get(t, 0) for t in got}  # counted before this box joined: it does not wait for them
    cmds = 0
    t_wall = time.monotonic()
    ahead = 0
    for _ in range(a.steps):
        s = st["step"]
        if not spin(lambda s=s: all(got[t] - seen0[t] >= s["sent"].get(t, 0) - sent0[t] for t in got), 5):
            problems.append(f"step {s['k']}: sent {s['sent']}, arrived {got} (counted from step {k0})")
            break
        if s["k"] % 10 == 0:
            wheels.publish(JointState(name=["fl", "fr", "rl", "rr"], velocity=[2.0] * 4))
            cmds += 1
        done_pub.publish(
            String(
                data=json.dumps(
                    {
                        "proto": 1,
                        "op": "done",
                        "launch": launch,
                        "box": "ctl",
                        "epoch": epoch,
                        "k": s["k"],
                        "links": {},
                        "cmds": {f"/{a.ns}/wheels/cmd": cmds},
                        "next_ns": None,
                    }
                )
            )
        )
        k = s["k"]
        if not spin(lambda k=k: st["step"]["k"] > k, 5):
            problems.append(f"no step after {k} (the world did not step on after done)")
            break
        if st["step"]["k"] != k + 1:
            ahead += 1
    wall = time.monotonic() - t_wall
    s = st["step"]
    print(
        f"{s['k'] - k0} steps in {wall:.2f} s wall ({(s['k'] - k0) / wall:.0f} steps/s); sent {s['sent']}; arrived {got}"
    )
    if ahead:
        problems.append(
            f"{ahead} time(s) the world skipped steps (allowed only when nothing is due; truth is due every step)"
        )
    if st["bad_stamp"]:
        problems.append(f"{st['bad_stamp']} message(s) stamped after the step the box was handling")

    k = st["step"]["k"]  # hold back the done: the world must wait, and says for whom
    spin(lambda: False, 1.5)
    waiting = request(a.port, "status").get("waiting")
    if waiting != [f"ctl (step {k} not done)"]:
        problems.append(f"the world does not say that it waits for ctl's done of step {k}: {waiting}")
    if st["step"]["k"] != k:
        problems.append(f"the world stepped from {k} to {st['step']['k']} without the box's done")
    else:
        print(f"held back the done for 1.5 s: the world waited at step {k}")

    st["control"].clear()
    request(a.port, "reset")
    spin(lambda: any(c.get("op") == "reset" for c in st["control"]), 5)
    ep = next((c["epoch"] for c in st["control"] if c.get("op") == "reset"), None)
    status_pub.publish(
        String(
            data=json.dumps(
                {
                    "proto": 1,
                    "op": "ready",
                    "launch": launch,
                    "box": "ctl",
                    "epoch": ep,
                    "cmds": {f"/{a.ns}/wheels/cmd": cmds},
                }
            )
        )
    )
    if not spin(lambda: any(c.get("op") == "start" for c in st["control"]) and st["step"]["epoch"] == ep, 15):
        problems.append("no start / step of the new epoch after ready")
    else:
        s = st["step"]
        print(f"after the reset: epoch {s['epoch']}, step {s['k']}, sent {s['sent']}")
        if s["k"] != 0 or s["sent"]:
            problems.append(f"the new epoch starts at step {s['k']} with {s['sent']}, want step 0 with nothing")

    def answer(name, steps):  # done for each step as launch `name`, from the epoch the world is in now
        for _ in range(steps):
            s = st["step"]
            m = {"proto": 1, "op": "done", "launch": name, "box": "ctl", "epoch": s["epoch"], "k": s["k"]}
            done_pub.publish(String(data=json.dumps({**m, "links": {}, "cmds": {}, "next_ns": None})))
            if not spin(lambda s=s: (st["step"]["epoch"], st["step"]["k"]) > (s["epoch"], s["k"]), 5):
                problems.append(f"{name}: no step after {s['k']}")
                return

    def say(op, name):
        hello_pub.publish(String(data=json.dumps({**base, "launch": name, "op": op})))

    if opened != "realtime":
        say("bye", launch)
        spin(lambda: False, 1.0)
        waiting = request(a.port, "status").get("waiting")
        if waiting != ["an fw launch"]:
            problems.append(f"without its launch the world does not say that it waits for one: {waiting}")
    else:
        answer(launch, 50)
        was = st["step"]
        say("bye", launch)  # run again with no pause between: from step 0 all the same
        st["ready_as"] = launch + "b"
        say("hello", launch + "b")
        if not spin(lambda: st["step"]["epoch"] > was["epoch"] and st["world"]["epoch"] == st["step"]["epoch"], 5):
            problems.append(f"run again right after the bye: the world went on from step {was['k']}, no new epoch")
        elif st["step"]["k"] != 0:
            problems.append(f"run again right after the bye: starts at step {st['step']['k']}, want 0")
        else:
            print(f"run again right after the bye: from step {was['k']} to epoch {st['step']['epoch']}, step 0")
        answer(launch + "b", 50)
        was = st["step"]
        st["ready_as"] = launch + "c"
        say("hello", launch + "c")  # no bye before it: the launch before was killed
        spin(lambda: st["step"]["epoch"] > was["epoch"], 15)
        if st["step"]["epoch"] <= was["epoch"] or st["step"]["k"] != 0:
            problems.append(
                f"run again after a kill: at epoch {st['step']['epoch']}, step {st['step']['k']}, want step 0"
            )
        else:
            print(f"run again after a kill: from step {was['k']} to epoch {st['step']['epoch']}, step 0")
        answer(launch + "c", 50)
        say("bye", launch + "c")  # nobody steps it any more: it goes on by itself, from where it is
        if not spin(lambda: st["world"]["mode"] == "realtime", 1):
            problems.append("the world stayed in lockstep after its only launch had ended")
        else:
            t0 = request(a.port, "status")["t_ns"]
            spin(lambda: False, 1.0)
            t1 = request(a.port, "status")["t_ns"]
            print(f"after the bye: back in realtime, {(t1 - t0) / 1e9:.2f} s simulated in the next 1 s")
            if t1 - t0 < 200_000_000:
                problems.append(f"back in realtime, but it hardly runs: {t1 - t0} ns in 1 s")
    node.destroy_node()
    rclpy.shutdown()
    for pr in problems:
        print("FAIL:", pr)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
