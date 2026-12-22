"""Simulator-agnostic ROS 2 sensor publisher & actuator subscriber bridge.

Binds any `SimBackend` (`GenesisBackend`, `MuJoCoBackend`, `MockBackend`) to ROS 2 data topics
using `SceneState` + `core.sensor_math`, keeping ROS 2 message encoding out of individual backends.
Cameras, depths and lidars are sampled by `SensorSampler` in simulated time (the cameras on one shared render
grid, as Isaac does) and published here: camera rgb8 / depth 32FC1 Image with its CameraInfo, lidar LaserScan
(`scan: true`) or PointCloud2.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from typing import Any

import numpy as np

from .. import protocol
from . import ros_msgs, sensor_math
from .interfaces import SceneState, SimBackend
from .sensor_sampler import Sample, SensorSampler


def _deterministic_seed(epoch: int, ns: str, sensor: str) -> int:
    digest = hashlib.sha256(f"{epoch}:{ns}/{sensor}".encode()).digest()[:8]
    return int.from_bytes(digest, "little")


class CoreRosBridge:
    """Publishes robot sensors/truth from `SceneState` and routes ROS actuator commands to `SimBackend`."""

    def __init__(
        self,
        backend: SimBackend,
        node: Any,
        qos: Any,
        geo_origin: tuple[float, float, float],
        *,
        on_callback: Callable[[], None] | None = None,
        sampler: SensorSampler | None = None,
    ) -> None:
        self.backend = backend
        self.sampler = sampler if sampler is not None else SensorSampler(backend)
        self.node = node
        self.qos = qos
        self.geo_origin = geo_origin
        self._on_callback = on_callback
        self.pubs: dict[tuple[str, str], tuple[dict[str, Any], Any]] = {}
        self.truth_pubs: dict[tuple[str, str], tuple[str, Any]] = {}
        self.perception_pubs: dict[tuple[str, str], tuple[str, Any, Any]] = {}  # (topic, data pub, CameraInfo pub)
        self.subs: list[Any] = []
        self.sent: dict[str, int] = {}
        self.received: dict[str, int] = {}
        self.odom_origins: dict[tuple[str, str], tuple[list[float], list[float]]] = {}
        self.rngs: dict[tuple[str, str], np.random.Generator] = {}
        self.epoch = 0
        self.topology: str | None = None

    def rebuild(self) -> None:
        """Recreate publishers and subscriptions to match the backend's current robot instances.

        Kept as they are when the robots' topics did not change (a reset, a mode switch): new subscriptions are matched
        again by DDS, and the commands sent meanwhile would be lost."""
        from ..ros_io import CALLS, msg_class

        self.sampler.rebuild()
        described = self.backend.instances_describe()
        topology = json.dumps([described, sorted(self.sampler.sensors)], sort_keys=True, default=str)
        if topology == self.topology:
            return
        self.close()
        self.topology = topology
        for desc in described:
            ns = desc["ns"]
            for sname, sinfo in desc.get("sensors", {}).items():
                kind = sinfo["kind"]
                if kind in ("imu", "joint_state", "odometry", "gps"):
                    cls = msg_class(sinfo["type"])
                    pub = self.node.create_publisher(cls, sinfo["topic"], self.qos)
                    self.pubs[(ns, sname)] = (sinfo, pub)
                elif (ns, sname) in self.sampler.sensors:
                    topic = sinfo["topic"]
                    pub = self.node.create_publisher(msg_class(sinfo["type"]), topic, self.qos)
                    info = None
                    if kind in ("camera", "depth"):
                        info_cls = msg_class("sensor_msgs/msg/CameraInfo")
                        info = self.node.create_publisher(info_cls, topic + "/camera_info", self.qos)
                    self.perception_pubs[(ns, sname)] = (topic, pub, info)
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
                    if self._on_callback is not None:
                        self._on_callback()
                    else:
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
        self.sampler.reset(epoch)

    def publish_step(self, state: SceneState, k: int, dt: float) -> None:
        """Publish due sensors (proprioceptive, then camera / depth / lidar) and truth from `state`."""
        stamp = ros_msgs.make_stamp(state.t_ns)

        for (ns, sname), (sinfo, pub) in self.pubs.items():
            rstate = state.robots.get(ns)
            if rstate is None or not protocol.due(sinfo.get("rate"), k, dt):
                continue
            kind = sinfo["kind"]
            topic = sinfo["topic"]
            if kind == "joint_state":
                names = sorted(rstate.joint_positions)
                q = [float(rstate.joint_positions[j]) for j in names]
                qd = [float(rstate.joint_velocities.get(j, 0.0)) for j in names]
                pub.publish(ros_msgs.joint_msg(stamp, "", names, q, qd))
            elif kind == "imu":
                pub.publish(
                    ros_msgs.imu_msg(stamp, sname, rstate.root_pose.orientation, rstate.angular_vel, (0.0, 0.0, 9.81))
                )
            elif kind == "odometry":
                key = (ns, sname)
                if key not in self.odom_origins:
                    self.odom_origins[key] = (list(rstate.root_pose.position), list(rstate.root_pose.orientation))
                op, oq = self.odom_origins[key]
                rp, rq = sensor_math.odom_relative(op, oq, rstate.root_pose.position, rstate.root_pose.orientation)
                pub.publish(
                    ros_msgs.odom_msg(stamp, "odom", "base_link", rp, rq, rstate.linear_vel, rstate.angular_vel)
                )
            elif kind == "gps":
                key = (ns, sname)
                rng = self.rngs.setdefault(key, np.random.default_rng(_deterministic_seed(self.epoch, ns, sname)))
                lat, lon, alt = sensor_math.gps_sample(rstate.root_pose.position, self.geo_origin, rng=rng)
                pub.publish(ros_msgs.navsat_msg(stamp, sname, lat, lon, alt))
            self.sent[topic] = self.sent.get(topic, 0) + 1

        if self.perception_pubs:
            for sample in self.sampler.step(k, dt, state.t_ns, state, wanted=self.perception_pubs):
                self._publish_sample(sample)

        for (ns, link), (topic, pub) in self.truth_pubs.items():
            rstate = state.robots.get(ns)
            if rstate is None:
                continue
            pose = rstate.link_poses.get(link, rstate.root_pose)
            pub.publish(
                ros_msgs.odom_msg(
                    stamp, "world", link, pose.position, pose.orientation, rstate.linear_vel, rstate.angular_vel
                )
            )
            self.sent[topic] = self.sent.get(topic, 0) + 1

    def _publish_sample(self, sample: Sample) -> None:
        s = sample.sensor
        topic, pub, info = self.perception_pubs[s.key]
        stamp = ros_msgs.make_stamp(sample.t_ns)
        frame_id = s.frame_id
        if sample.frame is not None:
            img = sample.frame.data
            h, w = img.shape[:2]
            if s.kind == "camera":
                data = np.ascontiguousarray(img[:, :, :3], dtype=np.uint8)
                msg = ros_msgs.image_msg(stamp, frame_id, w, h, "rgb8", w * 3, data)
            else:
                data = np.ascontiguousarray(img, dtype=np.float32)
                msg = ros_msgs.image_msg(stamp, frame_id, w, h, "32FC1", w * 4, data)
            if info is not None and s.k is not None:
                dist_model, dist_d = protocol.camera_distortion(s.entry)
                info.publish(
                    ros_msgs.camera_info_msg(stamp, frame_id, w, h, s.k, distortion_model=dist_model, d=dist_d)
                )
            pub.publish(msg)
        elif sample.ranges is not None:
            lidar = s.lidar
            if s.entry.get("scan"):
                pub.publish(ros_msgs.laser_msg(stamp, frame_id, lidar, sample.ranges))
            else:
                pub.publish(ros_msgs.cloud_msg(stamp, frame_id, lidar, sample.ranges))
        else:
            return
        self.sent[topic] = self.sent.get(topic, 0) + 1

    def close(self) -> None:
        for _, pub in self.pubs.values():
            self.node.destroy_publisher(pub)
        for _, pub, info in self.perception_pubs.values():
            self.node.destroy_publisher(pub)
            if info is not None:
                self.node.destroy_publisher(info)
        for _, pub in self.truth_pubs.values():
            self.node.destroy_publisher(pub)
        for sub in self.subs:
            self.node.destroy_subscription(sub)
        self.pubs.clear()
        self.perception_pubs.clear()
        self.truth_pubs.clear()
        self.subs.clear()
        self.topology = None
