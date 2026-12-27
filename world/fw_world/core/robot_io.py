"""One robot's data topics on ROS 2: its sensors and truth out, its commands in, and how many of each this epoch."""

from __future__ import annotations

import math
import threading
from collections.abc import Callable
from typing import Any

from .. import protocol, robot_schema
from ..common import WarnOnceMixin
from . import ros_msgs
from .robot_messages import Make, Reading, RobotMessages
from .scene import Instance


class Commands(WarnOnceMixin):
    """fw's commands to one robot. `tell(actuator, payload)` passes each on as PhysicsEngine.set_command takes it: a
    command holds until the next (sim-protocol.md, message conventions), so holding is the simulator's."""

    def __init__(
        self, inst: Instance, ros: Any, tell: Callable[[str, Any], None], log: Callable[[str, str], None]
    ) -> None:
        self.inst, self.ros, self.tell, self.log = inst, ros, tell, log
        self.warned = set()
        self.received: dict[str, int] = {}
        self._subs = []
        for name, e in inst.robot["actuators"].items():
            if e["kind"] == "custom":
                continue
            topic = protocol.actuator_topic(inst.ns, name)
            self._subs.append(
                ros.subscription(
                    robot_schema.actuator_type(e),
                    topic,
                    lambda m, name=name, topic=topic: self.on_message(name, topic, m),
                )
            )

    def on_message(self, name: str, topic: str, m: Any) -> None:
        self.received[topic] = self.received.get(topic, 0) + 1
        if name not in self.inst.actuators:
            return
        e = self.inst.actuator(name)
        payload = ros_msgs.command_payload(e["kind"], m)
        if e["kind"] == "base_twist":
            if not all(math.isfinite(x) for v in payload for x in v):
                self.warn_once(name, f"{self.inst.ns}/{name}: a command that is not finite ({payload}); ignored")
                return
        else:
            for joint, value in list(payload.items()):
                if joint not in e["joints"]:
                    self.warn_once(
                        (name, joint),
                        f"{self.inst.ns}/{name}: joint '{joint}' is not one of {e['joints']}; ignored",
                    )
                    del payload[joint]
                elif not math.isfinite(value):
                    self.warn_once(name, f"{self.inst.ns}/{name}: {joint} is told {value}; ignored")
                    del payload[joint]
        if payload:
            self.tell(name, payload)

    def reset(self) -> None:
        self.received.clear()

    def close(self) -> None:
        for sub in self._subs:
            self.ros.destroy_subscription(sub)
        self._subs = []


class Publishers:
    """The publishers of one robot's built sensors and truth. The proprioceptive ones (robot_messages.KINDS) publish
    here; a camera's, depth's or lidar's messages are made where their data is: send_image, send_scan."""

    def __init__(self, inst: Instance, ros: Any, geo_origin: tuple[float, float, float]) -> None:
        self.inst, self.ros = inst, ros
        self._lock = threading.Lock()
        self.messages = RobotMessages(inst, geo_origin, ros.serialize)
        self.sent: dict[str, int] = {}  # this epoch
        self.published = 0  # all of them, ever
        self.unrated: dict[str, int] = {}  # the sensors without a `rate`: how many messages each has at every step
        self._pubs: dict[str, Any] = {}  # by topic
        self._due: list[tuple[float | None, str, Make]] = []  # the proprioceptive sensors, with their rates
        self._truth: list[tuple[str, Make]] = []
        self.sync()

    def sync(self) -> None:
        """Publish what the instance has built now: the same topics keep their publishers."""
        ns, wanted = self.inst.ns, {}
        due: list[tuple[float | None, str, Make]] = []
        truth: list[tuple[str, Make]] = []
        unrated: dict[str, int] = {}
        for name in self.inst.sensors:
            e = self.inst.sensor(name)
            topic = protocol.sensor_topic(ns, name)
            wanted[topic] = robot_schema.sensor_type(e)
            pictures = e["kind"] in ("camera", "depth")
            if e.get("rate") is None:
                unrated[name] = 2 if pictures else 1
            if pictures:
                wanted[f"{topic}/camera_info"] = "sensor_msgs/msg/CameraInfo"
            elif e["kind"] != "lidar":
                due.append((e.get("rate"), topic, self.messages.sensor(name)))
        for link in self.inst.truth:
            topic = protocol.truth_topic(ns, link)
            wanted[topic] = "nav_msgs/msg/Odometry"
            truth.append((topic, self.messages.truth(link)))
        with self._lock:
            self._due, self._truth, self.unrated = due, truth, unrated
            for topic in [t for t in self._pubs if t not in wanted]:
                self.ros.destroy_publisher(self._pubs.pop(topic))
            for topic, type_name in wanted.items():
                if topic not in self._pubs:
                    self._pubs[topic] = self.ros.publisher(type_name, topic)

    def publish(self, k: int, dt: float, t_ns: int, robot: Reading) -> None:
        """The proprioceptive sensors due at step k, and the truth, which is due at every step while somebody listens."""
        with self._lock:
            due, truth = list(self._due), list(self._truth)
        for rate, topic, make in due:
            if rate is None or protocol.due(rate, k, dt):
                self.send(topic, make(t_ns, robot))
        for topic, make in truth:
            with self._lock:
                pub = self._pubs.get(topic)
                has_subs = pub is not None and bool(pub.get_subscription_count())
            if has_subs:
                self.send(topic, make(t_ns, robot))

    def send(self, topic: str, m: Any) -> None:
        with self._lock:
            pub = self._pubs.get(topic)
            if pub is None:
                return
            pub.publish(m)
            self.sent[topic] = self.sent.get(topic, 0) + 1
            self.published += 1

    def send_image(self, name: str, info: Any, image: Any) -> None:
        """A camera's or depth's CameraInfo and Image: a topic each, so each is counted."""
        topic = protocol.sensor_topic(self.inst.ns, name)
        self.send(f"{topic}/camera_info", info)
        self.send(topic, image)

    def send_scan(self, name: str, m: Any) -> None:
        self.send(protocol.sensor_topic(self.inst.ns, name), m)

    def unmatched(self, subscribed: dict[str, int]) -> list[str]:
        """The topics whose publisher DDS has not yet matched with every subscription there is: as many as `subscribed`
        says, and as many as the ROS graph shows. What it sends before is lost to them."""
        out: list[str] = []
        with self._lock:
            pubs = list(self._pubs.items())
        for topic, pub in pubs:
            want, have = max(subscribed.get(topic, 0), self.ros.count_subscribers(topic)), pub.get_subscription_count()
            if have < want:
                out.append(f"{topic}: {have} of {want} subscription(s) matched")
        return out

    def reset(self) -> None:
        with self._lock:
            self.sent.clear()
            self.messages.reset()

    def close(self) -> None:
        with self._lock:
            pubs = list(self._pubs.values())
            self._pubs, self._due, self._truth = {}, [], []
        for pub in pubs:
            self.ros.destroy_publisher(pub)


class RobotTopics:
    """All the topics of one robot."""

    def __init__(
        self,
        inst: Instance,
        ros: Any,
        geo_origin: tuple[float, float, float],
        tell: Callable[[str, Any], None],
        log: Callable[[str, str], None],
    ) -> None:
        self.inst = inst
        self.pubs = Publishers(inst, ros, geo_origin)
        self.commands = Commands(inst, ros, tell, log)

    def reset(self) -> None:
        self.pubs.reset()
        self.commands.reset()

    def close(self) -> None:
        self.pubs.close()
        self.commands.close()
