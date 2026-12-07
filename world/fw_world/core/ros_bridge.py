"""Simulator-agnostic ROS 2 sensor publisher & actuator subscriber bridge.

Binds any `SimBackend` (`GenesisBackend`, `MuJoCoBackend`, `MockBackend`) to ROS 2 data topics
using `SceneState` + `core.sensor_math`, keeping ROS 2 message encoding out of individual backends.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from .. import protocol
from . import sensor_math
from .interfaces import SceneState, SimBackend


class CoreRosBridge:
    """Publishes robot sensors/truth from `SceneState` and routes ROS actuator commands to `SimBackend`."""

    def __init__(self, backend: SimBackend, node: Any, qos: Any, geo_origin: tuple[float, float, float]) -> None:
        self.backend = backend
        self.node = node
        self.qos = qos
        self.geo_origin = geo_origin
        self.pubs: dict[tuple[str, str], tuple[dict[str, Any], Any]] = {}
        self.truth_pubs: dict[tuple[str, str], Any] = {}
        self.subs: list[Any] = []
        self.sent: dict[str, int] = {}
        self.received: dict[str, int] = {}
        self.odom_origins: dict[tuple[str, str], tuple[list[float], list[float]]] = {}
        self.rngs: dict[tuple[str, str], np.random.Generator] = {}
        self.epoch = 0

    def rebuild(self) -> None:
        """Recreate publishers and subscriptions to match the backend's current robot instances."""
        from ..ros_io import CALLS, msg_class

        self.close()
        for desc in self.backend.instances_describe():
            ns = desc["ns"]
            for sname, sinfo in desc.get("sensors", {}).items():
                kind = sinfo["kind"]
                if kind in ("imu", "joint_state", "odometry", "gps"):
                    cls = msg_class(sinfo["type"])
                    pub = self.node.create_publisher(cls, sinfo["topic"], self.qos)
                    self.pubs[(ns, sname)] = (sinfo, pub)
            for link, topic in desc.get("truth", {}).items():
                cls = msg_class("nav_msgs/msg/Odometry")
                self.truth_pubs[(ns, link)] = (topic, self.node.create_publisher(cls, topic, self.qos))
            for aname, ainfo in desc.get("actuators", {}).items():
                kind = ainfo["kind"]
                if kind == "custom":
                    continue
                cls = msg_class(ainfo["type"])
                topic = ainfo["topic"]

                def _cb(msg: Any, _ns: str = ns, _aname: str = aname, _kind: str = kind, _topic: str = topic) -> None:
                    CALLS[0] += 1
                    self.received[_topic] = self.received.get(_topic, 0) + 1
                    if _kind == "base_twist":
                        payload: Any = (
                            (msg.linear.x, msg.linear.y, msg.linear.z),
                            (msg.angular.x, msg.angular.y, msg.angular.z),
                        )
                    else:
                        field = {
                            "joint_position": "position",
                            "joint_velocity": "velocity",
                            "joint_effort": "effort",
                        }[_kind]
                        vals = getattr(msg, field)
                        payload = {j: float(vals[i]) for i, j in enumerate(msg.name) if i < len(vals)}
                    self.backend.set_command(_ns, _aname, payload)

                self.subs.append(self.node.create_subscription(cls, topic, _cb, self.qos))

    def reset(self, epoch: int) -> None:
        self.epoch = epoch
        self.sent.clear()
        self.received.clear()
        self.odom_origins.clear()
        self.rngs.clear()

    def publish_step(self, state: SceneState, k: int, dt: float) -> None:
        """Publish due proprioceptive sensors and truth from `state`."""
        from builtin_interfaces.msg import Time  # pyright: ignore[reportMissingImports]
        from nav_msgs.msg import Odometry  # pyright: ignore[reportMissingImports]
        from sensor_msgs.msg import Imu, JointState, NavSatFix  # pyright: ignore[reportMissingImports]

        stamp = Time(sec=state.t_ns // 1_000_000_000, nanosec=state.t_ns % 1_000_000_000)

        for (ns, sname), (sinfo, pub) in self.pubs.items():
            rstate = state.robots.get(ns)
            if rstate is None or not protocol.due(sinfo.get("rate"), k, dt):
                continue
            kind = sinfo["kind"]
            topic = sinfo["topic"]
            if kind == "joint_state":
                msg = JointState()
                msg.header.stamp = stamp
                names = sorted(rstate.joint_positions)
                msg.name = names
                msg.position = [float(rstate.joint_positions[j]) for j in names]
                msg.velocity = [float(rstate.joint_velocities.get(j, 0.0)) for j in names]
                pub.publish(msg)
            elif kind == "imu":
                msg = Imu()
                msg.header.stamp = stamp
                msg.header.frame_id = sname
                q = rstate.root_pose.orientation
                msg.orientation.x, msg.orientation.y, msg.orientation.z, msg.orientation.w = q
                msg.angular_velocity.x, msg.angular_velocity.y, msg.angular_velocity.z = rstate.angular_vel
                msg.linear_acceleration.z = 9.81
                pub.publish(msg)
            elif kind == "odometry":
                key = (ns, sname)
                if key not in self.odom_origins:
                    self.odom_origins[key] = (list(rstate.root_pose.position), list(rstate.root_pose.orientation))
                op, oq = self.odom_origins[key]
                rp, rq = sensor_math.odom_relative(op, oq, rstate.root_pose.position, rstate.root_pose.orientation)
                msg = Odometry()
                msg.header.stamp = stamp
                msg.header.frame_id = "odom"
                msg.child_frame_id = "base_link"
                msg.pose.pose.position.x, msg.pose.pose.position.y, msg.pose.pose.position.z = (
                    float(rp[0]),
                    float(rp[1]),
                    float(rp[2]),
                )
                (
                    msg.pose.pose.orientation.x,
                    msg.pose.pose.orientation.y,
                    msg.pose.pose.orientation.z,
                    msg.pose.pose.orientation.w,
                ) = (
                    float(rq[0]),
                    float(rq[1]),
                    float(rq[2]),
                    float(rq[3]),
                )
                msg.twist.twist.linear.x, msg.twist.twist.linear.y, msg.twist.twist.linear.z = rstate.linear_vel
                msg.twist.twist.angular.x, msg.twist.twist.angular.y, msg.twist.twist.angular.z = rstate.angular_vel
                pub.publish(msg)
            elif kind == "gps":
                key = (ns, sname)
                rng = self.rngs.setdefault(key, np.random.default_rng(self.epoch + hash(key) % 10000))
                lat, lon, alt = sensor_math.gps_sample(rstate.root_pose.position, self.geo_origin, rng=rng)
                msg = NavSatFix()
                msg.header.stamp = stamp
                msg.header.frame_id = sname
                msg.latitude, msg.longitude, msg.altitude = lat, lon, alt
                pub.publish(msg)
            self.sent[topic] = self.sent.get(topic, 0) + 1

        for (ns, link), (topic, pub) in self.truth_pubs.items():
            rstate = state.robots.get(ns)
            if rstate is None:
                continue
            pose = rstate.link_poses.get(link, rstate.root_pose)
            msg = Odometry()
            msg.header.stamp = stamp
            msg.header.frame_id = "world"
            msg.child_frame_id = link
            msg.pose.pose.position.x, msg.pose.pose.position.y, msg.pose.pose.position.z = pose.position
            (
                msg.pose.pose.orientation.x,
                msg.pose.pose.orientation.y,
                msg.pose.pose.orientation.z,
                msg.pose.pose.orientation.w,
            ) = pose.orientation
            msg.twist.twist.linear.x, msg.twist.twist.linear.y, msg.twist.twist.linear.z = rstate.linear_vel
            msg.twist.twist.angular.x, msg.twist.twist.angular.y, msg.twist.twist.angular.z = rstate.angular_vel
            pub.publish(msg)
            self.sent[topic] = self.sent.get(topic, 0) + 1

    def close(self) -> None:
        for _, pub in self.pubs.values():
            self.node.destroy_publisher(pub)
        for _, pub in self.truth_pubs.values():
            self.node.destroy_publisher(pub)
        for sub in self.subs:
            self.node.destroy_subscription(sub)
        self.pubs.clear()
        self.truth_pubs.clear()
        self.subs.clear()
