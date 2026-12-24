#!/usr/bin/env python3
"""The real fw in lockstep in a world that passes the steps at which there is nothing for it (sim-protocol.md: "The
world may skip steps it need not wait on"): what it reads and commands must be what they are when it is told of every
step. The world tells of every step while somebody listens to the truth, which has data at each.

Run by tests/check_fw_sim.sh <fw checkout> quiet: in fw's dev image, against the test world, with a rover whose sensors
all have a rate. Exit status 0 when both runs are the same.
"""

import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time

import rclpy
from nav_msgs.msg import Odometry
from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
from sensor_msgs.msg import Imu, JointState
from std_msgs.msg import String

sys.path.insert(0, os.path.dirname(__file__))
from world_ctl import request

FW, SAMPLE, PORT = "/cache/b", "/cache/sample", 47812  # as fw's docker/isaac_smoke.sh builds it; tests/test_world.sh
SECONDS = 5.0  # of the world's time
GRAPH = """version: 1
ros_distro: humble
robots:
  rover: { kind: rover, path: /robots/rover/robot.yaml, instance: r1 }
sim: { mode: lockstep }
boxes:
  ctl:
    blocks:
      wave:     { algorithm: JsWave }
      imu:      { driver: imu_serial, sim: { imu: imu } }
      imu_seen: { ros: imu_out, topics: { imu: /fw_quiet/imu } }
      act:      { algorithm: JsCmd }
      wheels:   { device: WheelJs, sim: { speeds: joints, cmd: wheels } }
      speeds:   { ros: js_out, topics: { js: /fw_quiet/speeds } }
edges:
  - imu.imu -> imu_seen.imu
  - wave.out -> act.cmd
  - act.out -> wheels.cmd
  - wheels.speeds -> speeds.js
"""


def imu(m):
    w, a = m.angular_velocity, m.linear_acceleration
    return [w.x, w.y, w.z, a.x, a.y, a.z]


def joints(m):
    return [list(m.name), list(m.position), list(m.velocity)]


TOPICS = {
    "/r1/imu": (Imu, imu),
    "/r1/joints": (JointState, joints),
    "/r1/wheels/cmd": (JointState, joints),
    "/fw_quiet/imu": (Imu, imu),
    "/fw_quiet/speeds": (JointState, joints),
}


def run(graph, env, told_of_every_step):
    """One epoch of the box, from a reset: ({topic: [(t_ns, message)]}, the steps it was told of)."""
    node = rclpy.create_node("fw_quiet_check")
    heard, steps = {t: [] for t in TOPICS}, []  # since the time last went back
    deep = QoSProfile(depth=10000, reliability=ReliabilityPolicy.RELIABLE)

    def keep(topic, read):
        def on(m):
            t_ns = m.header.stamp.sec * 1_000_000_000 + m.header.stamp.nanosec
            if heard[topic] and t_ns < heard[topic][-1][0]:
                heard[topic].clear()
            heard[topic].append((t_ns, read(m)))

        return on

    def on_step(m):
        s = json.loads(m.data)
        if steps and s["epoch"] != steps[-1]["epoch"]:
            steps.clear()
        steps.append(s)

    for topic, (kind, read) in TOPICS.items():
        node.create_subscription(kind, topic, keep(topic, read), deep)
    if told_of_every_step:
        node.create_subscription(Odometry, "/r1/truth/base_link", lambda _m: None, deep)
    latched = QoSProfile(
        depth=1000, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL
    )
    node.create_subscription(String, "/fw_sim/step", on_step, latched)

    def spin(until, timeout):
        end = time.monotonic() + timeout
        while not until() and time.monotonic() < end:
            rclpy.spin_once(node, timeout_sec=0.05)
        return until()

    spin(lambda: False, 1.0)  # the world finds the subscriptions
    steps.clear()
    command = [f"{FW}/fw_container", "--graph", graph, "--box", "ctl", "--autostart", "--target", "sim"]
    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as box:
        ran = spin(lambda: steps and steps[-1]["k"] > 100, 30)
        epoch = steps[-1]["epoch"] if ran else None
        request(PORT, "reset")
        ran = ran and spin(lambda: steps[-1]["epoch"] != epoch and steps[-1]["t_ns"] >= SECONDS * 1e9, 60)
        box.send_signal(signal.SIGINT)
        said = box.communicate(timeout=30)[0]
    node.destroy_node()
    if not ran:
        sys.exit(f"FAIL: fw did not run in lockstep for {SECONDS:g} s; the steps: {steps[-1:]}\n{said[-3000:]}")
    end = (SECONDS - 0.1) * 1e9  # what came with the last steps may be on its way still
    return {t: [m for m in ms if m[0] <= end] for t, ms in heard.items()}, [s["k"] for s in steps]


def main():
    scratch = pathlib.Path(tempfile.mkdtemp())
    (scratch / "graphs").mkdir()
    (scratch / "package.xml").write_text("<package/>")
    graph = scratch / "graphs" / "quiet.graph.yaml"
    graph.write_text(GRAPH)
    env = {**os.environ, "XDG_RUNTIME_DIR": str(scratch)}
    env["AMENT_PREFIX_PATH"] = f"{SAMPLE}:{env.get('AMENT_PREFIX_PATH', '')}"
    rclpy.init()
    every, all_steps = run(str(graph), env, True)
    quiet, some_steps = run(str(graph), env, False)
    rclpy.shutdown()

    failures = 0

    def check(holds, what):
        nonlocal failures
        failures += not holds
        print(("ok:   " if holds else "FAIL: ") + what)

    check(all_steps == list(range(len(all_steps))), f"a listener on the truth: told of all {len(all_steps)} steps")
    check(
        some_steps[:2] == [0, 1] and len(some_steps) < 0.8 * some_steps[-1],
        f"none: told of {len(some_steps)} of {some_steps[-1]}",
    )
    for topic in TOPICS:
        a, b = every[topic], quiet[topic]
        differ = next(
            (f"at {x[0] / 1e9:g} s {x[1]}, not {y[1]} of {y[0] / 1e9:g} s" for x, y in zip(a, b) if x != y), ""
        )
        check(len(a) > 100 and a == b, f"{topic}: the same {len(a)} messages {differ or f'({len(b)})'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
