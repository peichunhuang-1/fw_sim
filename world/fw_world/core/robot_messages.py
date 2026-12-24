"""What a robot's imu, joint_state, odometry, gps and truth say (sim-protocol.md): the same messages from every simulator.
A simulator only reads its frames and joints (`Reading`)."""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Sequence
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


Make = Callable[[int, Reading], Any]  # (simulated time in ns, the robot now) -> the message, for a publisher


class RobotMessages:
    """What makes the messages of one robot: `sensor(name)` and `truth(link)` are each called at every step it is due.
    `serialize`: ros_msgs.Repeated's."""

    def __init__(self, inst: Instance, geo_origin: tuple[float, float, float], serialize: Any = None) -> None:
        self.inst, self.geo_origin, self.serialize = inst, geo_origin, serialize
        self._odom_origin: dict[str, tuple[km.Vec, km.Vec]] = {}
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

    def sensor(self, name: str) -> Make:
        e = self.inst.sensor(name)
        return getattr(self, f"_{e['kind']}")(name, e, e.get("frame") or name)

    def _joint_state(self, _name: str, e: dict[str, Any], frame: str) -> Make:
        joints, message = e["joints"], ros_msgs.joint_state(frame, e["joints"], self.serialize)

        def make(t_ns: int, robot: Reading) -> Any:
            positions, velocities = robot.joints(joints)
            return message(t_ns, [*positions, *velocities])

        return make

    def _imu(self, _name: str, e: dict[str, Any], frame: str) -> Make:
        link, message = e.get("frame"), ros_msgs.imu(frame, self.serialize)

        def make(t_ns: int, robot: Reading) -> Any:
            q, w, a = km.imu_reading(robot.frame(link, acceleration=True), robot.gravity)
            return message(t_ns, [*q, *w, *a])

        return make

    def _odometry(self, name: str, e: dict[str, Any], frame: str) -> Make:
        link, message = e.get("frame"), ros_msgs.odometry("odom", frame, self.serialize)

        def make(t_ns: int, robot: Reading) -> Any:
            s = robot.frame(link)
            p, q = km.relative(*self._odom_origin.setdefault(name, (s.p, s.q)), s.p, s.q)
            v, w = km.body_twist(s)
            return message(t_ns, [*p.tolist(), *q.tolist(), *v, *w])

        return make

    def _gps(self, name: str, e: dict[str, Any], frame: str) -> Make:
        h, v = robot_schema.gps_noise(e)
        link, message = e.get("frame"), ros_msgs.navsat(frame, h, v, self.serialize)

        def make(t_ns: int, robot: Reading) -> Any:
            p = robot.frame(link).p
            if h or v:
                p = [x + n * sigma for x, n, sigma in zip(p, self.rng(name).normal(0.0, 1.0, 3).tolist(), (h, h, v))]
            return message(t_ns, km.navsat(p, self.geo_origin))

        return make

    def truth(self, link: str) -> Make:
        message = ros_msgs.odometry("world", link, self.serialize)

        def make(t_ns: int, robot: Reading) -> Any:
            s = robot.frame(link)
            v, w = km.body_twist(s)
            return message(t_ns, [*s.p, *s.q, *v, *w])

        return make
