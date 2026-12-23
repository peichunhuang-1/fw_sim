"""What a robot's imu, joint_state, odometry, gps and truth say (sim-protocol.md): the same messages from every simulator.
A simulator only reads its frames and joints (`Reading`)."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from typing import Any, Protocol

import numpy as np

from .. import kinematics as km
from .. import robot_schema
from . import ros_msgs
from .scene import Instance

KINDS = ("imu", "joint_state", "odometry", "gps")


def sensor_rng(ns: str, sensor: str) -> np.random.Generator:
    """The noise of one sensor. It is made anew at every reset from the same seed, so every epoch has the same noise at
    the same step: a lockstep run gives the same result each time (sim-protocol.md, GPS)."""
    digest = hashlib.sha256(f"{ns}/{sensor}".encode()).digest()
    return np.random.default_rng(int.from_bytes(digest[:8], "little"))


class Reading(Protocol):
    """One robot at one step, as its simulator reads it."""

    @property
    def gravity(self) -> Sequence[float]: ...

    def frame(self, name: str | None, acceleration: bool = False) -> km.FrameState: ...

    def joints(self, names: Sequence[str]) -> tuple[Sequence[float], Sequence[float]]: ...


class RobotMessages:
    """The messages of one robot. Each is made once and filled in again at every step after."""

    def __init__(self, inst: Instance, geo_origin: tuple[float, float, float]) -> None:
        self.inst, self.geo_origin = inst, geo_origin
        self._messages: dict[str, Any] = {}  # by sensor name, and "truth/<link>"
        self._odom_origin: dict[str, tuple[np.ndarray, np.ndarray]] = {}
        self._rngs: dict[str, np.random.Generator] = {}

    def reset(self) -> None:
        """A new epoch: odometry starts where the robot is, the noise starts over."""
        self._odom_origin.clear()
        self._rngs.clear()

    def rng(self, sensor: str) -> np.random.Generator:
        rng = self._rngs.get(sensor)
        if rng is None:
            rng = self._rngs[sensor] = sensor_rng(self.inst.ns, sensor)
        return rng

    def sensor(self, name: str, stamp: Any, robot: Reading) -> Any:
        e = self.inst.sensor(name)
        frame = e.get("frame") or name
        m = self._messages.get(name)
        if e["kind"] == "joint_state":
            m = ros_msgs.joint_msg(stamp, frame, e["joints"], *robot.joints(e["joints"]), m=m)
        else:
            s = robot.frame(e.get("frame"), acceleration=e["kind"] == "imu")
            m = getattr(self, f"_{e['kind']}")(name, e, stamp, frame, s, robot, m)
        self._messages[name] = m
        return m

    def _imu(self, _n: str, _e: Any, stamp: Any, frame: str, s: km.FrameState, robot: Reading, m: Any) -> Any:
        return ros_msgs.imu_msg(stamp, frame, *km.imu_reading(s, robot.gravity), m=m)

    def _odometry(self, n: str, _e: Any, stamp: Any, frame: str, s: km.FrameState, _robot: Reading, m: Any) -> Any:
        p, q = km.relative(*self._odom_origin.setdefault(n, (s.p, s.q)), s.p, s.q)
        return ros_msgs.odom_msg(stamp, "odom", frame, p, q, *km.body_twist(s), m=m)

    def _gps(self, n: str, e: Any, stamp: Any, frame: str, s: km.FrameState, _robot: Reading, m: Any) -> Any:
        h, v = robot_schema.gps_noise(e)
        p = s.p + self.rng(n).normal(0.0, 1.0, 3) * (h, h, v) if h or v else s.p
        return ros_msgs.navsat_msg(stamp, frame, *km.navsat(p.tolist(), self.geo_origin), h, v, m=m)

    def truth(self, link: str, stamp: Any, robot: Reading) -> Any:
        s = robot.frame(link)
        key = f"truth/{link}"
        m = ros_msgs.odom_msg(stamp, "world", link, s.p, s.q, *km.body_twist(s), m=self._messages.get(key))
        self._messages[key] = m
        return m
