"""The world's own ROS node (rclpy): /clock and the /fw_sim/* control topics.

Every protocol topic is made from protocol.TOPICS (name, QoS); the sensors, truth and commands of
the instances use the same node (sensors.py, actuators.py).
"""

from __future__ import annotations

import importlib
from collections.abc import Callable
from typing import Any, Protocol

from . import protocol

CALLS = [0]  # ROS callbacks run so far (backwards-compatible counter bumped alongside RosIO.note_callback)


class RosIOProtocol(Protocol):
    on_hello: Callable[[str], None] | None
    on_status: Callable[[str], None] | None
    on_done: Callable[[str], None] | None

    def publish_world(self, msg: dict[str, Any]) -> None: ...
    def publish_control(self, msg: dict[str, Any]) -> None: ...
    def publish_step(self, msg: dict[str, Any]) -> None: ...
    def publish_clock(self, t_ns: int) -> None: ...
    def spin(self, timeout: float) -> None: ...
    def spin_once(self, most: int = 64) -> None: ...
    def node_names(self) -> set[str]: ...
    def close(self) -> None: ...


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


class RosIO:
    def __init__(self, node_name: str = "fw_sim_world") -> None:
        import rclpy  # pyright: ignore[reportMissingImports]
        from builtin_interfaces.msg import Time  # pyright: ignore[reportMissingImports]
        from rosgraph_msgs.msg import Clock  # pyright: ignore[reportMissingImports]
        from std_msgs.msg import String  # pyright: ignore[reportMissingImports]

        self.rclpy: Any = rclpy
        if not rclpy.ok():
            rclpy.init()
        self.node: Any = rclpy.create_node(node_name)
        self.String: Any = String
        self.Clock: Any = Clock
        self.Time: Any = Time
        self._calls = 0
        n = self.node

        def pub(msg: Any, topic: str) -> Any:
            return n.create_publisher(msg, topic, topic_qos(topic))

        def sub(topic: str, handler: Callable[[Any], None]) -> Any:
            return n.create_subscription(String, topic, handler, topic_qos(topic))

        self.world_pub = pub(String, "/fw_sim/world")
        self.control_pub = pub(String, "/fw_sim/control")
        self.step_pub = pub(String, "/fw_sim/step")
        self.clock_pub = pub(Clock, "/clock")
        self.on_hello: Callable[[str], None] | None = None
        self.on_status: Callable[[str], None] | None = None
        self.on_done: Callable[[str], None] | None = None
        sub("/fw_sim/hello", lambda m: self._call(self.on_hello, m))
        sub("/fw_sim/status", lambda m: self._call(self.on_status, m))
        sub("/fw_sim/done", lambda m: self._call(self.on_done, m))

    def note_callback(self) -> None:
        self._calls += 1
        CALLS[0] += 1

    def _call(self, handler: Callable[[str], None] | None, m: Any) -> None:
        self.note_callback()
        if handler:
            handler(m.data)

    def publish_world(self, msg: dict[str, Any]) -> None:
        self.world_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_control(self, msg: dict[str, Any]) -> None:
        self.control_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_step(self, msg: dict[str, Any]) -> None:
        self.step_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_clock(self, t_ns: int) -> None:
        self.clock_pub.publish(
            self.Clock(clock=self.Time(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000))
        )

    def spin(self, timeout: float) -> None:
        """Wait up to `timeout` seconds for ROS callbacks (lockstep: for the boxes' done)."""
        self.rclpy.spin_once(self.node, timeout_sec=timeout)

    def spin_once(self, most: int = 64) -> None:
        """Run the callbacks waiting now (rclpy's spin_once runs at most one): until a call runs none."""
        for _ in range(most):
            before = (self._calls, CALLS[0])
            self.rclpy.spin_once(self.node, timeout_sec=0)
            if (self._calls, CALLS[0]) == before:
                break

    def node_names(self) -> set[str]:
        """Full names of the nodes now in the ROS graph."""
        return {(ns.rstrip("/") + "/" + n) for n, ns in self.node.get_node_names_and_namespaces()}

    def close(self) -> None:
        self.node.destroy_node()
        self.rclpy.try_shutdown()
