"""A whole world server for the tests, without ROS 2 or a simulator: BackendServer on the mock backend, its node a
`FakeRos` that keeps what the world publishes and plays fw's part."""

from __future__ import annotations

import copy
import json
import os
import sys
from collections.abc import Callable
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, "..", "world"), HERE]
import ros_stubs
from fw_world import protocol, world_schema
from fw_world.backends.mock import MockBackend
from fw_world.core.backend_server import BackendServer
from fw_world.core.server import ServerConfig
from fw_world.ros_io import ControlTopics

ros_stubs.install()
ROVER_DIR = os.path.abspath(os.path.join(HERE, "..", "examples", "rover"))
ROVER = os.path.join(ROVER_DIR, "robot.yaml")


class Publisher:
    def __init__(self, ros: FakeRos, topic: str) -> None:
        self.ros, self.topic = ros, topic
        self.matched = 1  # subscriptions DDS has matched it with

    def publish(self, m: Any) -> None:
        self.ros.log.append((self.topic, copy.deepcopy(m)))  # the world fills the same message in again

    def get_subscription_count(self) -> int:
        return self.matched


class FakeRos(ControlTopics):
    """RosIO's part of a world, in memory."""

    distro = "humble"

    def __init__(self) -> None:
        super().__init__()
        self.log: list[tuple[str, Any]] = []  # (topic, message), in the order they were published
        self.nodes: set[str] = set()  # those in the ROS graph
        self.publishers: dict[str, Publisher] = {}
        self.subscriptions: dict[str, Callable[[Any], None]] = {}
        self.subscribers: dict[str, int] = {}  # how many the ROS graph shows, by topic
        self.inbox: list[Callable[[], None]] = []  # callbacks that wait for the next spin
        self.closed = False

    def msgs(self, topic: str) -> list[Any]:
        return [m for t, m in self.log if t == topic]

    # -- what the world calls ----------------------------------------------------------------------
    def publisher(self, _type_name: str, topic: str) -> Publisher:
        self.publishers[topic] = Publisher(self, topic)
        return self.publishers[topic]

    def subscription(self, _type_name: str, topic: str, handler: Callable[[Any], None]) -> str:
        self.subscriptions[topic] = handler
        return topic

    def count_subscribers(self, topic: str) -> int:
        return self.subscribers.get(topic, 0)

    def destroy_publisher(self, pub: Publisher) -> None:
        del self.publishers[pub.topic]

    def destroy_subscription(self, sub: str) -> None:
        del self.subscriptions[sub]

    def _json(self, topic: str, msg: dict[str, Any]) -> None:
        self.log.append((topic, json.loads(protocol.encode(msg))))

    def publish_world(self, msg: dict[str, Any]) -> None:
        self._json("/fw_sim/world", msg)

    def publish_control(self, msg: dict[str, Any]) -> None:
        self._json("/fw_sim/control", msg)

    def publish_step(self, msg: dict[str, Any]) -> None:
        self._json("/fw_sim/step", msg)

    def publish_clock(self, t_ns: int) -> None:
        self.log.append(("/clock", t_ns))

    def spin(self, _timeout: float) -> None:
        self.spin_once()

    def spin_once(self) -> int:
        waiting, self.inbox = self.inbox, []
        for call in waiting:
            call()
        return len(waiting)

    def node_names(self) -> set[str]:
        return set(self.nodes)

    def close(self) -> None:
        self.closed = True

    # -- what a box says ---------------------------------------------------------------------------
    def say(self, topic: str, op: str, box: str = "ctl", launch: str = "L", **fields: Any) -> None:
        """A box's message, as the world gets it. It is taken for a node that is in the graph."""
        m = {"proto": protocol.PROTO, "op": op, "launch": launch, "box": box, **fields}
        {"hello": self.on_hello, "status": self.on_status, "done": self.on_done}[topic](json.dumps(m))

    def hello(self, mode: str = "realtime", box: str = "ctl", launch: str = "L", op: str = "hello", **fields: Any):
        m = {
            "boxes": [box],
            "ns": "r1",
            "mode": mode,
            "ros_distro": self.distro,
            "node": f"/fw/{box}",
            **fields,
        }
        self.say("hello", op, box, launch, **m)

    def done(self, k: int, epoch: int, box: str = "ctl", launch: str = "L", **fields: Any) -> None:
        self.say("done", "done", box, launch, k=k, epoch=epoch, **fields)


def world(**spec: Any) -> dict[str, Any]:
    """The checked world of the tests: the rover r1 and what `spec` says."""
    spec = {"fw_world": 1, "name": "yard", "physics_dt": 0.01, "robots": {"r1": {"robot_yaml": ROVER}}, **spec}
    return world_schema.world_spec(spec)


def start(ir: dict[str, Any], ros: Any = None, backend: Any = None, **config: Any) -> tuple[BackendServer, FakeRos]:
    """A server of world `ir` that has not run yet; its events and logs go to `server.events`, not to stdout."""
    ros = ros or FakeRos()
    backend = backend or MockBackend()
    backend.startup(ir)
    server = Recorded(backend, ir, ServerConfig(**{"port": 0, "view_port": 0, **config}), ros)  # 0: any free port
    return server, ros


class Beside(MockBackend):
    """The mock drawn by a thread of its own, as MuJoCo is."""

    draws_beside = True


class Recorded(BackendServer):
    """Keeps the events a client of the control channel would get."""

    def __init__(self, *args: Any) -> None:
        self.events: list[dict[str, Any]] = []
        super().__init__(*args)
        self.control.broadcast = self.events.append  # type: ignore[method-assign]

    def log(self, text: str, level: str = "info") -> None:
        self.events.append({"event": "log", "level": level, "text": text})

    def logs(self, *, level: str | None = None) -> list[str]:
        return [e["text"] for e in self.events if e["event"] == "log" and level in (None, e["level"])]


def robot(folder: str, sensors: str, actuators: str = "base: { kind: base_twist }", truth: str = "[]") -> str:
    """A robot.yaml on the rover's model, written into `folder`; its path. `sensors`: YAML lines."""
    urdf = os.path.join(folder, "urdf")
    if not os.path.exists(urdf):
        os.symlink(os.path.join(ROVER_DIR, "urdf"), urdf)
    path = os.path.join(folder, "robot.yaml")
    with open(path, "w") as f:
        f.write(
            f"fw_robot: 1\nname: eyes\nmodel: urdf/rover.urdf\nsensors:\n{sensors}\nactuators:\n  {actuators}\n"
            f"truth: {truth}\n"
        )
    return path
