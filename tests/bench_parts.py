#!/usr/bin/env python3
"""What the parts of a world cost that run at every step or for every sample, each on its own (pyperf), on the CPU and
without ROS 2 (tests/ros_stubs.py stands in for its messages):

    python tests/bench_parts.py [words ...] [-o new.json]       only the parts whose names have one of the words
    python -m pyperf compare_to old.json new.json --table

A whole world: bench_backends.py.
"""

from __future__ import annotations

import functools
import math
import os
import sys
import time
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pyperf

import harness  # finds world/, and puts the message classes in place
import ros_stubs
from fw_world import robot_schema, world_schema
from fw_world.backends.base import configure_headless_gl
from fw_world.coordination import LockstepGate
from fw_world.core import encoders, ros_msgs, sensor_math
from fw_world.core.robot_io import RobotTopics
from fw_world.core.robot_messages import sensor_rng
from fw_world.core.server import _Robot
from fw_world.lidar import Lidar
from fw_world.participants import Launch

DT = 0.002
PARTS: dict[str, Callable[[], Callable[[], Any]]] = {}


def part(name: str) -> Callable[[Callable[[], Callable[[], Any]]], Any]:
    """Register what prepares part `name` and returns the call to be timed."""

    def add(prepare: Callable[[], Callable[[], Any]]) -> Any:
        PARTS[name] = prepare
        return prepare

    return add


@functools.cache
def rover(lidar_rays: int = 360) -> Any:
    """The example rover on MuJoCo, among eight boxes. Its lidar's rays are MuJoCo's, not the GPU's."""
    configure_headless_gl("MUJOCO_GL")
    from fw_world.backends.mujoco import MuJoCoBackend

    backend = MuJoCoBackend(gpu_rays=math.inf)
    boxes = {f"box{i}": {"box": [0.4, 0.4, 1], "position": [3, i - 4, 0.5]} for i in range(8)}
    backend.startup(harness.world(physics_dt=DT, objects=boxes))
    for _ in range(100):
        backend.step(DT)
    return backend


@functools.cache
def picture(width: int, height: int) -> np.ndarray:
    """Something like a rendered picture: smooth, with edges and a little noise."""
    y, x = np.mgrid[0:height, 0:width]
    tiles = 40 * ((x // 64 + y // 64) % 2)
    noise = np.random.default_rng(0).integers(0, 4, (height, width))
    return np.stack([(x * 200 // width + tiles + noise), y * 200 // height + tiles, 90 + tiles], -1).astype(np.uint8)


@functools.cache
def lidar(channels: int, samples: int) -> tuple[Lidar, np.ndarray]:
    """One, and the ranges of a scan in which every fourth ray hits nothing."""
    entry = {"kind": "lidar", "frame": "lidar_link", "rate": 10, "channels": channels, "samples": samples}
    entry = {**entry, "noise": {"range": 0.01, "dropout": 0.01}}
    it = Lidar("lidar", entry, "r1")
    ranges = np.random.default_rng(0).uniform(0.5, 9.0, it.n).astype(np.float32)
    ranges[::4] = np.inf
    return it, ranges


STAMP = ros_msgs.make_stamp(1_234_567_890)


@part("step: MuJoCo, the rover")
def _() -> Callable[[], Any]:
    backend = rover()
    return lambda: backend.step(DT)


@part("step: messages, all of the rover's due")
def _() -> Callable[[], Any]:
    backend, topic = rover(), SimpleNamespace(publish=lambda _m: None, get_subscription_count=lambda: 1)
    ros = SimpleNamespace(publisher=lambda *_: topic, subscription=lambda *_: None, serialize=ros_stubs.serializer())
    topics = RobotTopics(backend.instance("r1"), ros, (25.0, 121.5, 10.0), print, print)
    reading = _Robot(backend, "r1")
    return lambda: topics.pubs.publish(0, DT, 1_234_567_890, reading)


@part("step: lockstep, whether two boxes are done")
def _() -> Callable[[], Any]:
    gate, boxes = LockstepGate(), {"ctl", "io"}
    launches = {"L": Launch(ns="r1", boxes=boxes, joined=boxes)}
    links = {"a>b": [7, 7]}
    dones = [{"op": "done", "launch": "L", "box": b, "epoch": 0, "k": 5, "links": links, "cmds": {}} for b in boxes]

    def step() -> None:
        gate.stepped(0.0)
        for m in dones:
            gate.on_done(m, 0)
        gate.may_step(launches, 5, {}, 0.0)

    return step


def state(backend: Any) -> Callable[[], Any]:
    """What a renderer with a scene of its own is given for each picture: the poses of 30 boxes and 10 doors."""
    leaf = {"box": [1, 0.04, 2], "position": [0.5, 0, 1], "joint": {"type": "hinge", "at": [-0.5, 0, 0]}}
    frame = {"box": [0.1, 0.1, 2], "position": [-0.05, 0, 1]}
    doors = {f"door{i}": {"position": [2 * i, 4, 0], "group": {"frame": frame, "leaf": leaf}} for i in range(10)}
    boxes = {f"box{i}": {"box": [0.4, 0.4, 1], "position": [i, -4, 0.5]} for i in range(30)}
    backend.startup(harness.world(physics_dt=DT, objects={**boxes, **doors}))
    return lambda: backend.export_state(0)


@part("state: 40 objects for a renderer, MuJoCo")
def _() -> Callable[[], Any]:
    from fw_world.backends.mujoco import MuJoCoBackend

    return state(MuJoCoBackend())


@part("state: 40 objects for a renderer, mock")
def _() -> Callable[[], Any]:
    from fw_world.backends.mock import MockBackend

    return state(MockBackend())


def scan(channels: int, samples: int) -> Callable[[], Any]:
    backend, (it, _) = rover(), lidar(channels, samples)
    rng = sensor_rng("r1", "lidar")
    return lambda: backend.lidar_ranges("r1", "lidar", it, rng)


part("lidar: 360 rays, MuJoCo")(lambda: scan(1, 360))
part("lidar: 16 x 1024 rays, MuJoCo")(lambda: scan(16, 1024))


@part("lidar: noise, 16 x 1024")
def _() -> Callable[[], Any]:
    (it, ranges), rng = lidar(16, 1024), sensor_rng("r1", "lidar")
    return lambda: it.apply_noise(ranges, rng)


@part("lidar: LaserScan, 360")
def _() -> Callable[[], Any]:
    it, ranges = lidar(1, 360)
    return lambda: ros_msgs.laser_msg(STAMP, "lidar_link", it, ranges)


@part("lidar: PointCloud2, 16 x 1024")
def _() -> Callable[[], Any]:
    it, ranges = lidar(16, 1024)
    return lambda: ros_msgs.cloud_msg(STAMP, "lidar_link", it, ranges)


@part("camera: rendered 640 x 480, MuJoCo")
def _() -> Callable[[], Any]:
    backend = rover()
    view = world_schema.view_spec("chase", {"follow": "r1", "offset": [-3, 0, 1.5]})
    return lambda: backend.render_view(view, 640, 480, 0)


@part("camera: Image, 1280 x 720")
def _() -> Callable[[], Any]:
    rgb = picture(1280, 720)
    return lambda: ros_msgs.image_msg(STAMP, "cam_link", 1280, 720, "rgb8", 3 * 1280, rgb)


@part("depth: noise, 640 x 480")
def _() -> Callable[[], Any]:
    depth, rng = picture(640, 480)[:, :, 0].astype(np.float32) / 25, sensor_rng("r1", "depth")
    return lambda: sensor_math.apply_depth_noise(
        depth, rmin=0.2, rmax=8.0, range_sigma=0.005, range_scale=0.004, dropout=0.02, rng=rng
    )


@part("view: H.264, 960 x 540")
def _() -> Callable[[], Any]:
    encoder, rgb = encoders.H264Encoder(), picture(960, 540)
    frames = [np.roll(rgb, 4 * i, axis=1) for i in range(16)]  # something moves
    at = [0]

    def encode() -> None:
        at[0] += 1
        encoder.encode(frames[at[0] % 16], 16_667 * at[0])

    return encode


@part("view: PNG, 640 x 480")
def _() -> Callable[[], Any]:
    rgb = picture(640, 480)
    return lambda: encoders.encode_png(rgb)


@part("start: a world.yaml of 200 objects checked")
def _() -> Callable[[], Any]:
    objects = {f"o{i}": {"box": [1, 1, 1], "position": [i, 0, 0.5], "color": [1, 0, 0]} for i in range(200)}
    spec = {"fw_world": 1, "name": "yard", "objects": objects}
    return lambda: world_schema.world_spec(spec)


@part("start: a robot.yaml read and checked")
def _() -> Callable[[], Any]:
    return lambda: robot_schema.load_robot(harness.ROVER)


def timed(prepare: Callable[[], Callable[[], Any]]) -> Callable[[int], float]:
    def run(loops: int) -> float:
        call = prepare()
        call()
        t0 = time.perf_counter()
        for _ in range(loops):
            call()
        return time.perf_counter() - t0

    return run


def main() -> None:
    def pass_on(cmd: list[str], args: Any) -> None:
        cmd.extend(args.words)

    # each part in 4 processes of 3 values: enough to see 5 %, the whole in about a minute (--rigorous: 40 processes)
    runner = pyperf.Runner(processes=4, values=3, warmups=1, min_time=0.05, add_cmdline_args=pass_on)
    runner.argparser.add_argument("words", nargs="*")
    runner.argparser.set_defaults(inherit_environ=["MUJOCO_GL", "PYTHONPATH", "LD_LIBRARY_PATH"])
    words = runner.parse_args().words
    for name, prepare in PARTS.items():
        if not words or any(w in name for w in words):
            runner.bench_time_func(name, timed(prepare))


if __name__ == "__main__":
    main()
