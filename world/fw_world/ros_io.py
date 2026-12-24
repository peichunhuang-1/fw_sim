"""The world's ROS 2 node (rclpy): /clock, the /fw_sim/* control topics (protocol.TOPICS) and the robots' data topics.
`NullRosIO` stands in for it where there is no ROS 2 (--no-ros)."""

from __future__ import annotations

import importlib
import time
from collections.abc import Callable
from typing import Any

from . import protocol

SPIN_MOST = 64  # callbacks run in one spin_once at most: the physics goes on between


def msg_class(type_name: str) -> Any:
    """The rclpy message class of a type name such as sensor_msgs/msg/Imu."""
    pkg, _, name = type_name.split("/")
    return getattr(importlib.import_module(f"{pkg}.msg"), name)


def topic_qos(topic: str) -> Any:
    """The QoS of a protocol topic, as protocol.TOPICS has it: reliable; transient_local when latched."""
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy  # pyright: ignore[reportMissingImports]

    latched, depth = protocol.TOPICS[topic]
    return QoSProfile(
        depth=depth,
        reliability=ReliabilityPolicy.RELIABLE,
        durability=DurabilityPolicy.TRANSIENT_LOCAL if latched else DurabilityPolicy.VOLATILE,
    )


def data_qos() -> Any:
    """The QoS of every sensor, truth and command topic (protocol.DATA_DEPTH): reliable, volatile, keep_last."""
    from rclpy.qos import (  # pyright: ignore[reportMissingImports]
        DurabilityPolicy,
        HistoryPolicy,
        QoSProfile,
        ReliabilityPolicy,
    )

    return QoSProfile(
        depth=protocol.DATA_DEPTH,
        history=HistoryPolicy.KEEP_LAST,
        reliability=ReliabilityPolicy.RELIABLE,
        durability=DurabilityPolicy.VOLATILE,
    )


class ControlTopics:
    """The /fw_sim/* messages in: who handles each is set by the world server."""

    robots = True  # whether the robots have topics of their own here

    def __init__(self) -> None:
        self.on_hello: Callable[[str], None] = lambda _text: None
        self.on_status: Callable[[str], None] = lambda _text: None
        self.on_done: Callable[[str], None] = lambda _text: None


class RosIO(ControlTopics):
    def __init__(self, node_name: str = "fw_sim_world") -> None:
        super().__init__()
        import rclpy  # pyright: ignore[reportMissingImports]
        from builtin_interfaces.msg import Time  # pyright: ignore[reportMissingImports]
        from rosgraph_msgs.msg import Clock  # pyright: ignore[reportMissingImports]
        from std_msgs.msg import String  # pyright: ignore[reportMissingImports]

        self.rclpy: Any = rclpy
        if not rclpy.ok():
            rclpy.init()
        self.node: Any = rclpy.create_node(node_name)
        self.String, self.Clock, self.Time = String, Clock, Time
        self._calls = 0  # callbacks run: spin_once stops when a call runs none

        def pub(msg: Any, topic: str) -> Any:
            return self.node.create_publisher(msg, topic, topic_qos(topic))

        def sub(topic: str, handler: Callable[[str], None]) -> None:
            self._subscribe(String, topic, lambda m: handler(m.data), topic_qos(topic))

        self.world_pub = pub(String, "/fw_sim/world")
        self.control_pub = pub(String, "/fw_sim/control")
        self.step_pub = pub(String, "/fw_sim/step")
        self.clock_pub = pub(Clock, "/clock")
        sub("/fw_sim/hello", lambda text: self.on_hello(text))
        sub("/fw_sim/status", lambda text: self.on_status(text))
        sub("/fw_sim/done", lambda text: self.on_done(text))
        self._data_qos = data_qos()

    def _subscribe(self, msg: Any, topic: str, handler: Callable[[Any], None], qos: Any) -> Any:
        def call(m: Any) -> None:
            self._calls += 1
            handler(m)

        return self.node.create_subscription(msg, topic, call, qos)

    # -- the robots' topics ----------------------------------------------------------------------
    def publisher(self, type_name: str, topic: str) -> Any:
        return self.node.create_publisher(msg_class(type_name), topic, self._data_qos)

    def subscription(self, type_name: str, topic: str, handler: Callable[[Any], None]) -> Any:
        return self._subscribe(msg_class(type_name), topic, handler, self._data_qos)

    def count_subscribers(self, topic: str) -> int:
        """How many subscriptions to `topic` the ROS graph shows."""
        return self.node.count_subscribers(topic)

    def destroy_publisher(self, pub: Any) -> None:
        self.node.destroy_publisher(pub)

    def destroy_subscription(self, sub: Any) -> None:
        self.node.destroy_subscription(sub)

    # -- the world's own -------------------------------------------------------------------------
    def publish_world(self, msg: dict[str, Any]) -> None:
        self.world_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_control(self, msg: dict[str, Any]) -> None:
        self.control_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_step(self, msg: dict[str, Any]) -> None:
        self.step_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_clock(self, t_ns: int) -> None:
        self.clock_pub.publish(self.Clock(clock=self.Time(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000)))

    def spin(self, timeout: float) -> None:
        """Wait up to `timeout` seconds for a callback (lockstep: for the boxes' done)."""
        self.rclpy.spin_once(self.node, timeout_sec=timeout)

    def spin_once(self) -> None:
        """Run the callbacks waiting now: rclpy's spin_once runs at most one."""
        for _ in range(SPIN_MOST):
            before = self._calls
            self.rclpy.spin_once(self.node, timeout_sec=0)
            if self._calls == before:
                break

    def node_names(self) -> set[str]:
        """Full names of the nodes now in the ROS graph."""
        return {(ns.rstrip("/") + "/" + n) for n, ns in self.node.get_node_names_and_namespaces()}

    def close(self) -> None:
        self.node.destroy_node()
        self.rclpy.try_shutdown()


class NullRosIO(ControlTopics):
    """No ROS 2: nothing is published, and no fw launch is ever there."""

    robots = False

    def publish_world(self, msg: dict[str, Any]) -> None: ...

    def publish_control(self, msg: dict[str, Any]) -> None: ...

    def publish_step(self, msg: dict[str, Any]) -> None: ...

    def publish_clock(self, t_ns: int) -> None: ...

    def spin(self, timeout: float) -> None:
        time.sleep(timeout)

    def spin_once(self) -> None: ...

    def node_names(self) -> set[str]:
        return set()

    def close(self) -> None: ...
