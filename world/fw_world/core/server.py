"""The world server of any simulator: fw's protocol on one side (the /fw_sim/* topics, sim-protocol.md), the extension's
control channel on the other (spec/control-protocol-v2.md), and the loop that steps the world between the two.

A simulator's own server gives it the physics (`PhysicsEngine`), the views, and what the cameras and lidars publish:
`BackendServer` for a `SimBackend`, `IsaacServer` for Isaac Sim, which renders and streams on the GPU in its own way.
"""

from __future__ import annotations

import argparse
import json
import os
import threading
import time
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, fields
from functools import partial
from typing import Any

from .. import protocol, world_schema
from ..common import StepMetrics, punctual
from ..control import ControlServer
from ..coordination import LockstepGate, ResetWait
from ..kinematics import FrameState
from ..participants import GONE_AFTER_S, Participants
from . import ros_msgs
from .interfaces import PhysicsEngine
from .robot_io import RobotTopics
from .sensor_sampler import Sample
from .views import Views

WORLD_ENV = "FW_SIM_WORLD"  # the world to build, as JSON: not an argument, on which Isaac's libcarb crashes
IDLE_S = 0.002  # between two looks at ROS 2 and the control channel while the world stands still
WAIT_S = 0.005  # and between two at the control channel while lockstep waits for a message of ROS 2's
LATE_S = 0.5  # realtime: further behind than this, the world gives the lost time up instead of catching up
QUIET_NS = 100_000_000  # lockstep: the longest simulated time in which fw hears of no step
UNRATED_SHARE = 0.33  # lockstep names the sensors without a `rate` that alone cost it this much of the steps
BURST_S = 0.001  # and the longest in which nothing that comes in is looked at while such steps are taken
STALE_S = 0.5  # a box whose hello comes this soon after an epoch's end may have read of that one, not of the next

# These change the scene: only while the world is paused
EDITS = frozenset(
    {
        "add_instance",
        "remove_instance",
        "upsert_object",
        "update_object_pose",
        "remove_object",
        "set_object_joint",
        "reload_world",
    }
)


def world_from_env() -> dict[str, Any]:
    """The checked world (world_schema.world_spec) to build. Raises ValueError."""
    try:
        return world_schema.world_spec(json.loads(os.environ.get(WORLD_ENV, "")))
    except ValueError as e:
        raise ValueError(f"{WORLD_ENV} (the world, as JSON): {e}") from e


@dataclass(frozen=True)
class ServerConfig:
    host: str = "127.0.0.1"
    port: int = 47811
    view_port: int = 47820
    render_dt: float = 0.0
    rtf: float = 1.0
    paused: bool = False
    mode: str = "realtime"
    step_timeout: float = 2.0
    reset_timeout: float = 10.0
    smooth_views: bool = False
    alone_limit: float = 0.0

    @classmethod
    def add_arguments(cls, p: argparse.ArgumentParser) -> None:
        p.add_argument("--host", default=cls.host)
        p.add_argument("--port", type=int, default=cls.port, help="control channel port (default %(default)s)")
        p.add_argument(
            "--view-port",
            type=int,
            default=cls.view_port,
            help="the first of the views' ports, one per open view (default %(default)s)",
        )
        p.add_argument(
            "--render-dt",
            type=float,
            default=cls.render_dt,
            help="Isaac: seconds between rendered frames; 0 (default): render only when a camera or a view needs one",
        )
        p.add_argument("--rtf", type=float, default=cls.rtf, help="speed relative to wall time; 0: as fast as possible")
        p.add_argument("--paused", action="store_true", help="open paused")
        p.add_argument(
            "--mode",
            choices=protocol.MODES,
            default=cls.mode,
            help="the mode it opens in (realtime: step on wall time; lockstep: step when every fw box has handled the "
            "last step); it runs in the mode of the fw launch that connects, and goes back to this one after it",
        )
        p.add_argument(
            "--step-timeout",
            type=float,
            default=cls.step_timeout,
            help="lockstep: how long a step waits for a short link or command topic before stepping on "
            "(s, default %(default)s)",
        )
        p.add_argument(
            "--reset-timeout",
            type=float,
            default=cls.reset_timeout,
            help="how long a reset waits for the fw boxes' ready (s, default %(default)s)",
        )
        p.add_argument(
            "--smooth-views",
            action="store_true",
            help="Isaac, lockstep with robot cameras: render the open views between the cameras' renders too. The "
            "cameras' images come at the same steps and show the same moments, but their pixels differ a little "
            "from a run without a view",
        )
        p.add_argument(
            "--alone-limit",
            type=float,
            default=cls.alone_limit,
            help="end once nobody has been connected to the control channel for this long (s); 0 (default): never",
        )

    @classmethod
    def from_args(cls, args: argparse.Namespace, physics_dt: float) -> ServerConfig:
        """Raises ValueError."""
        if args.alone_limit < 0:
            raise ValueError("need --alone-limit >= 0")
        if args.rtf < 0 or args.render_dt < 0 or 0 < args.render_dt < physics_dt:
            raise ValueError("need --render-dt 0 or >= the world's physics_dt, and --rtf >= 0")
        args.render_dt = round(args.render_dt / physics_dt) * physics_dt  # a whole number of steps
        return cls(**{f.name: getattr(args, f.name) for f in fields(cls)})


class _Robot:
    """One robot of the physics, as its messages read it (robot_messages.Reading)."""

    def __init__(self, physics: PhysicsEngine, ns: str) -> None:
        self.physics, self.ns, self.gravity = physics, ns, physics.gravity

    def frame(self, name: str | None, acceleration: bool = False) -> FrameState:
        return self.physics.frame_state(self.ns, name, acceleration)

    def joints(self, names: Sequence[str]) -> tuple[Sequence[float], Sequence[float]]:
        return self.physics.joint_state(self.ns, names)


class WorldServer(ABC):
    views: Views
    render_grid: float | None = None  # the rate (Hz) the robots' cameras render at together; None: there are none

    def __init__(self, scene: PhysicsEngine, world: dict[str, Any], config: ServerConfig, ros: Any) -> None:
        """`scene` was started with `world` (world_schema.world_spec)."""
        self._thread = threading.get_ident()  # the one that runs the loop
        self._unsaid: deque[tuple[str, str]] = deque()  # what others logged: (text, level)
        self.scene, self.cfg, self.ros = scene, config, ros
        scene.log = self.log
        self.name = str(world["name"])
        self.dt = float(world["physics_dt"])
        self.dt_ns = round(self.dt * 1e9)
        self.geo_origin: tuple[float, float, float] = world["geo_origin"]
        self.built = {k: world[k] for k in ("ground", "light")}
        self.mode = config.mode
        self.paused = config.paused
        self.quit = False
        self.alone_limit = config.alone_limit
        self._alone_since: float | None = None  # when it was first seen that nobody is on the control channel
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.quiet = False  # lockstep: fw has not been told of step k, at which there is nothing for it
        self._fw_until = 0.0  # lockstep: until when (simulated ns) it need not be
        self.unrated: list[str] = []  # lockstep: the sensors without a `rate` for which alone it was told of many steps
        self._said_unrated: list[str] = []  # the last ones the log named

        self.control = ControlServer()
        self.topics: dict[str, RobotTopics] = {}  # by instance
        self.participants = Participants(ros.distro)
        self.reset_wait = ResetWait(config.reset_timeout)
        self.gate = LockstepGate(config.step_timeout)
        self._held: list[tuple[float, dict[str, Any]]] = []  # hellos that wait to switch the mode: (since, hello)
        self._next_held = self._next_prune = self._waiting_logged = 0.0
        self._said = (self.mode, self.epoch)  # as /fw_sim/world says, where a box that starts reads it
        self._epoch_ended = float("-inf")  # when it last stopped saying so of an epoch that a box may count from
        self._next_wall = time.monotonic()  # realtime: when the next step is due

        self.cost = StepMetrics()
        self.timings = self.cost.means(0.0)
        self.rtf = 0.0
        self._window = (time.monotonic(), 0)  # what `measure` is over: its start and the step then

        ros.on_hello, ros.on_status, ros.on_done = self.on_hello, self.on_status, self.on_done

    # -- each simulator's --------------------------------------------------------------------------
    @abstractmethod
    def about(self) -> str:
        """The simulator and how it runs, for the log."""

    @abstractmethod
    def look(self) -> None:
        """What the cameras, depths and lidars due at step k see, published, and what the views need rendered."""

    @abstractmethod
    def rebind(self) -> None:
        """Robots or objects were added, moved or removed: the sensors and topics follow."""

    def settle(self) -> None:  # noqa: B027  not every simulator does anything beside the steps
        """Until everything of the steps so far is published and shown: before the scene changes other than by a step,
        and before anybody hears that the epoch is over."""

    def running(self) -> bool:
        return not self.quit

    # -- log and topics ----------------------------------------------------------------------------
    def log(self, text: str, level: str = "info") -> None:
        if threading.get_ident() != self._thread:  # the control channel is the loop's
            self._unsaid.append((text, level))
            return
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        self.control.broadcast({"event": "log", "level": level, "text": line})

    def sync_topics(self) -> None:
        """Topics for the robots there are now. A robot that stays keeps its own: new ones are matched again by DDS, and
        what is sent meanwhile is lost."""
        if not self.ros.robots:
            return
        instances = self.scene.instances
        for ns in [ns for ns, t in self.topics.items() if instances.get(ns) is not t.inst]:
            self.topics.pop(ns).close()
        for ns, inst in sorted(instances.items()):
            if ns in self.topics:
                self.topics[ns].pubs.sync()
            else:
                tell = partial(self.scene.set_command, ns)
                self.topics[ns] = RobotTopics(inst, self.ros, self.geo_origin, tell, self.log)

    def readable(self) -> Iterable[str]:
        """The robots whose sensors can be read."""
        return self.topics

    def publish_robots(self) -> None:
        """The proprioceptive sensors due at step k, and the truth."""
        t0 = time.perf_counter()
        for ns in self.readable():
            self.topics[ns].pubs.publish(self.k, self.dt, self.t_ns, _Robot(self.scene, ns))
        self.cost.publish += time.perf_counter() - t0

    def publish_scan(self, sample: Sample, stamp: Any) -> None:
        s = sample.sensor
        assert sample.ranges is not None
        build = ros_msgs.laser_msg if s.entry.get("scan") else ros_msgs.cloud_msg
        self.topics[s.ns].pubs.send_scan(s.name, build(stamp, s.frame_id, s.lidar, sample.ranges))

    def sent(self) -> dict[str, int]:
        """{topic: messages published this epoch}"""
        return {topic: n for t in self.topics.values() for topic, n in t.pubs.sent.items()}

    def received(self) -> dict[str, int]:
        """{topic: commands that arrived this epoch}"""
        return {topic: n for t in self.topics.values() for topic, n in t.commands.received.items()}

    def _unmatched(self, subscribed: dict[str, int]) -> list[str]:
        return [line for t in self.topics.values() for line in t.pubs.unmatched(subscribed)]

    def publish_world(self) -> None:
        says = (self.mode, self.epoch)
        # Not realtime's when lockstep follows it: a lockstep box reads on until the world runs in lockstep
        if says != self._said and (self._said[0] == "lockstep" or self.mode == "realtime"):
            self._epoch_ended = time.monotonic()
        self._said = says
        msg = protocol.world_message(
            self.name, self.mode, self.dt, self.epoch, self.scene.instances_describe(), self.geo_origin, self.ros.distro
        )
        self.ros.publish_world(msg)
        self.control.broadcast({"event": "world", "world": msg, "instances": self.scene.instances_summary()})

    def tell(self) -> None:
        """Where the world is, once the step's data is out: /clock, and then in lockstep the step itself, with what was
        sent this epoch."""
        self.quiet = False
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            step = {"epoch": self.epoch, "k": self.k, "t_ns": self.t_ns, "sent": self.sent()}
            self.ros.publish_step({"proto": protocol.PROTO, "op": "step", **step})
            self.gate.stepped(time.monotonic())

    def broadcast_participants(self) -> None:
        self.control.broadcast({"event": "participants", **self.participants.snapshot()})

    # -- fw ----------------------------------------------------------------------------------------
    def _parse(self, what: str, text: str) -> dict[str, Any] | None:
        m, why = protocol.parse(text)
        if m is None:
            self.log(f"{what}: {why}", "warn")
        return m

    def on_hello(self, text: str) -> None:
        m = self._parse("hello", text)
        if m is not None:
            self._hello(m)

    def _hello(self, m: dict[str, Any]) -> None:
        # What this box said before no longer counts, nor what one of an earlier launch did by the same node name
        who, node, mode = (m.get("launch"), m.get("box")), m.get("node"), m.get("mode")
        self._fw_until = 0.0  # the world stands where this box finds it
        self._held = [
            (since, h) for since, h in self._held if (h.get("launch"), h.get("box")) != who and h.get("node") != node
        ]
        for line in self.participants.supersede(m):
            self.log(line)
        now, resetting, robots = time.monotonic(), self.reset_wait.pending, self.scene.namespaces()
        fits = not protocol.hello_problems(
            m, robots, self.ros.distro
        )  # one that is refused in any mode changes nothing
        if m.get("op") == "hello" and mode in protocol.MODES and mode != self.mode and fits:
            # Only a box that is there now chooses the mode: hellos are latched, so one of a node that is gone comes too
            if not resetting and not self.participants.others(who[0]) and node in self.ros.node_names():
                self.switch_mode(mode, f"launch {who[0]} said hello in {mode}")
            else:
                self._held.append((now, m))
        line = self.participants.hello(m, self.mode, robots, now, (self.epoch, self.k))
        # It may count from an epoch that is over, having read of that one (_epoch_ended) or missed the reset under way
        if resetting or (self.mode == "lockstep" and now - self._epoch_ended < STALE_S):
            self.participants.tell(who)
        if line:
            self.log(line, "warn" if "refused" in line else "info")
            self.broadcast_participants()

    def _retry_held(self, now: float) -> None:
        """A hello in the other mode whose node was not in the ROS graph yet, once it is; one that came during a reset,
        after it; one that another launch was in the way of, once that is gone."""
        if not self._held or now < self._next_held or self.reset_wait.pending:
            return
        self._next_held = now + 0.1
        held, self._held, present = self._held, [], self.ros.node_names()
        for since, m in held:
            there = m.get("node") in present
            if there and (m["mode"] == self.mode or not self.participants.others(m.get("launch"))):
                self._hello(m)
            elif there or now - since < GONE_AFTER_S:
                self._held.append((now if there else since, m))

    def on_status(self, text: str) -> None:
        m = self._parse("status", text)
        if m is not None and self.reset_wait.on_ready(m):
            self.log(f"ready from {m.get('launch')}/{m.get('box')}")

    def on_done(self, text: str) -> None:
        m = self._parse("done", text)
        line = self.gate.on_done(m, self.epoch) if m is not None else None
        if line:
            self.log(line, "warn")

    def _prune(self, now: float) -> None:
        if now < self._next_prune:
            return
        self._next_prune = now + 1.0
        lines = self.participants.prune(self.ros.node_names(), now)
        for line in lines:
            self.log(line)
        if lines:
            self.broadcast_participants()

    def follow_launches(self) -> None:
        """A lockstep launch always starts from step 0, however soon it follows the one before, and one that may not know
        of the epoch is told of it. Once no launch takes part any more, the world is as it was opened: in that mode (left
        in lockstep it would stand still and look as if it ran), and at step 0 if that is lockstep."""
        if self.reset_wait.pending:
            return
        if self.participants.launches:
            if self.participants.needs_reset(self.mode, (self.epoch, self.k)):
                self.begin_reset()
        elif self.mode != self.cfg.mode:
            self.switch_mode(self.cfg.mode, "no fw launch takes part any more")
        elif self.mode == "lockstep" and self.k > 0:
            self.log("no fw launch takes part any more: back to step 0")
            self.new_epoch()

    def switch_mode(self, mode: str, why: str) -> None:
        old, self.mode = self.mode, mode
        self.log(f"mode: {old} -> {mode} ({why})")
        if mode == "lockstep":
            self.new_epoch()
        else:
            self.gate.reset()
            self.publish_world()
        self.control.broadcast({"event": "mode", "mode": mode})

    # -- reset -------------------------------------------------------------------------------------
    def begin_reset(self) -> None:
        if self.reset_wait.pending:
            return
        self.settle()
        self.epoch += 1
        self.participants.untold.clear()  # those that take part now hear of it
        self.reset_wait.begin(self.epoch, time.monotonic())
        self.log(f"reset: epoch {self.epoch}, waiting for {len(self.participants.keys())} box(es) to be ready")
        sent = {"sent": self.sent()} if self.mode == "lockstep" else {}
        self.ros.publish_control({"proto": protocol.PROTO, "op": "reset", "epoch": self.epoch, **sent})
        self.control.broadcast({"event": "reset", "epoch": self.epoch})

    def _poll_reset(self, now: float) -> None:
        received = self.gate.with_lost(self.received())
        boxes = self.participants.keys() - self.participants.untold  # one that came since has not heard of it
        finished, lines = self.reset_wait.check(boxes, received, now, self.gate.link_offset)
        for line in lines:
            self.log(line, "warn")
        if finished:
            self.start_epoch()

    def new_epoch(self) -> None:
        """From step 0, without a word to the boxes: none is active."""
        self.epoch += 1
        self.start_epoch(announce=False)

    def start_epoch(self, announce: bool = True) -> None:
        """The scene as it was placed, the clock at 0. `announce`: the boxes were told of the reset, so they are told of
        its start."""
        self.settle()
        self.reset_scene()
        for t in self.topics.values():
            t.reset()
        self.gate.reset()
        self.k, self.t_ns = 0, 0
        self.views.reset()
        self._window = (time.monotonic(), 0)
        self.publish_world()
        # Said before it is announced: boxes act on op start at once, so a log read after a box started again has it
        self.log("start")
        if announce:
            self.ros.publish_control({"proto": protocol.PROTO, "op": "start", "epoch": self.epoch})
        self.tell()
        self.control.broadcast({"event": "start", "epoch": self.epoch})

    # -- the control channel -----------------------------------------------------------------------
    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        """The reply to a request; ValueError: it is refused, and why."""
        cmd = req.get("cmd")
        run: Callable[[dict[str, Any]], dict[str, Any]] | None = getattr(self, f"cmd_{cmd}", None)
        if run is None:
            raise ValueError(f"unknown command {cmd!r}")
        if cmd in EDITS:
            if not self.paused:
                raise ValueError("the world changes only while it is paused (or stopped): pause it first")
            self.settle()
        return run(req)

    @staticmethod
    def need(req: dict[str, Any], key: str) -> Any:
        if key not in req:
            raise ValueError(f"{req.get('cmd')}: missing required field {key!r}")
        return req[key]

    def scene_changed(self) -> None:
        self.rebind()
        self.views.mark_dirty()
        for line in self.participants.recheck(self.scene.namespaces()):
            self.log(line, "warn")
        self.publish_world()
        self.broadcast_participants()

    def cmd_capabilities(self, _req: dict[str, Any]) -> dict[str, Any]:
        return {
            "protocol_version": 2,
            "backend": self.scene.backend_name,
            "physics_backend": self.scene.backend_name,
            "render_backend": self.scene.render_backend_name,
            "capabilities": self.scene.capabilities().to_dict(),
        }

    def cmd_status(self, req: dict[str, Any]) -> dict[str, Any]:
        return {
            **self.cmd_capabilities(req),
            "mode": self.mode,
            "name": self.name,
            "paused": self.paused,
            "k": self.k,
            "t_ns": self.t_ns,
            "epoch": self.epoch,
            "resetting": self.reset_wait.pending,
            "waiting": self.waiting_for(),
            "unrated": self.unrated,
            "physics_dt": self.dt,
            "geo_origin": dict(zip(("lat", "lon", "alt"), self.geo_origin)),
            **self.built,
            "render_dt": self.cfg.render_dt,
            "rtf_target": self.cfg.rtf,
            "alone_limit": self.alone_limit,
            "rtf": self.rtf,
            **self.timings,
            "instances": self.scene.instances_summary(),
            "objects": self.scene.objects_spec(),
            **self.views.describe(),
            **self.participants.snapshot(),
        }

    def cmd_pause(self, req: dict[str, Any]) -> dict[str, Any]:
        self.paused = True
        self.views.mark_dirty()  # what they show may be a few steps old
        self.log("paused")
        return self.cmd_status(req)

    def cmd_resume(self, req: dict[str, Any]) -> dict[str, Any]:
        self.paused = False
        self.log("resumed")
        return self.cmd_status(req)

    def cmd_reset(self, req: dict[str, Any]) -> dict[str, Any]:
        self.begin_reset()
        return self.cmd_status(req)

    def cmd_quit(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.quit = True
        return {}

    def cmd_set_alone_limit(self, req: dict[str, Any]) -> dict[str, Any]:
        limit = self.need(req, "seconds")
        if isinstance(limit, bool) or not isinstance(limit, (int, float)) or not 0 <= limit < float("inf"):
            raise ValueError("set_alone_limit: seconds must be a number >= 0 (0: never)")
        self.alone_limit = float(limit)
        return {"alone_limit": self.alone_limit}

    def cmd_add_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        placed = self.scene.add_instance(
            self.need(req, "robot_yaml"),
            ns=req.get("ns") or None,
            position=req.get("position"),
            yaw=float(req.get("yaw", 0.0)),
        )
        self.scene_changed()
        return {"instance": self.scene.instance(placed["ns"]).summary()}

    def cmd_remove_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        self.scene.remove_instance(self.need(req, "ns"))
        self.scene_changed()
        return {}

    def cmd_upsert_object(self, req: dict[str, Any]) -> dict[str, Any]:
        reply = self.scene.upsert_object(self.need(req, "name"), self.need(req, "spec"))
        self.scene_changed()
        return reply

    def cmd_update_object_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        reply = self.scene.update_object_pose(
            self.need(req, "name"), self.need(req, "position"), yaw=req.get("yaw"), rotation=req.get("rotation")
        )
        self.scene_changed()
        return reply

    def cmd_object_joints(self, _req: dict[str, Any]) -> dict[str, Any]:
        return {"joints": {name: joint.describe() for name, joint in sorted(self.scene.object_joints().items())}}

    def cmd_set_object_joint(self, req: dict[str, Any]) -> dict[str, Any]:
        name = self.need(req, "name")
        reply = {"name": name, "joint": self.scene.set_object_joint(name, self.need(req, "position"))}
        self.scene_changed()
        return reply

    def cmd_remove_object(self, req: dict[str, Any]) -> dict[str, Any]:
        self.scene.remove_object(self.need(req, "name"))
        self.scene_changed()
        return {}

    def cmd_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        """Where a robot's link is in the world (without `link`: its base)."""
        ns, link = self.need(req, "ns"), req.get("link")
        self.scene.instance(ns)
        pose = self.scene.link_pose(ns, link)
        if pose is None:
            raise ValueError(f"{ns}: no link {link!r}")
        return {"position": [round(float(x), 4) for x in pose[0]]}

    def cmd_open_view(self, req: dict[str, Any]) -> dict[str, Any]:
        reply = self.views.open_view(self.need(req, "name"), req.get("width"), req.get("height"))
        self.log(f"view {reply['name']} open: {reply['url']}, {reply['width']}x{reply['height']}")
        return reply

    def cmd_close_view(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.close_view(self.need(req, "name"))
        return {}

    def cmd_move_view(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.views.move_view(self.need(req, "name"), req)

    def cmd_set_views(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.set_specs({n: world_schema.view_spec(n, v) for n, v in (req.get("views") or {}).items()})
        return self.views.describe()

    # -- the loop ----------------------------------------------------------------------------------
    def step_physics(self) -> None:
        """One physics step, with the commands told so far."""
        t0 = time.perf_counter()
        self.scene.step(self.dt)
        self.cost.step += time.perf_counter() - t0

    def reset_scene(self) -> None:
        """Everything back where the world placed it, at rest."""
        self.scene.reset()

    def step(self) -> None:
        """One physics step, its data and its /clock. In realtime that does not wait for the pictures and scans, which
        take long. In lockstep all the data comes before it, and a step without any is quiet: fw is told of it only when
        the next one could be too late for it (_lockstep_tick)."""
        before = self._published()
        self.step_physics()
        self.k += 1
        self.t_ns += self.dt_ns
        self.publish_robots()
        if self.mode == "lockstep":
            self.look()
            self.settle()
            sent = self._published() - before
            # Step 1 never is: ROS 2 has no time at 0, so the periods of fw's boxes count from the first step after it
            self.quiet = self.k > 1 and not sent
            if not self.quiet:
                if self.t_ns < self._fw_until and sent == sum(
                    sum(t.pubs.unrated.values()) for t in self.topics.values()
                ):
                    self.cost.unrated += 1
                self.tell()
        else:
            self.tell()
            self.look()
        self.views.stepped()
        self.cost.steps += 1

    def _published(self) -> int:
        """How many messages the robots' topics have published so far."""
        return sum(t.pubs.published for t in self.topics.values())

    def waiting_for(self) -> list[str]:
        """What lockstep stands still for now, for the extension; empty: it runs, or a person paused it."""
        if self.mode != "lockstep" or self.quiet or self.paused or self.reset_wait.pending:
            return []
        return self.gate.waiting_for(self.participants.launches, self.k, self.received(), time.monotonic())

    def _lockstep_tick(self, now: float) -> None:
        """A step, once fw is done with the last one it was told of, and for as long as there is nothing for it to do
        (sim-protocol.md: "The world may skip steps it need not wait on")."""
        if self.quiet and self.t_ns + self.dt_ns > self._fw_until:
            self.tell()
        if not self.quiet:
            launches, received = self.participants.launches, self.received()
            go, line = self.gate.may_step(launches, self.k, received, now, self._unmatched)
            if line:
                self.log(line, "warn")
            if not go:
                if now - max(self.gate.waited_since, self._waiting_logged) > 5:
                    self._waiting_logged = now
                    blockers = self.gate.blockers(launches, self.k, received)
                    self.log("lockstep waiting: " + "; ".join(blockers[:5]) + (" ..." if len(blockers) > 5 else ""))
                self.ros.spin(WAIT_S)
                return
            self._fw_until = min(self.gate.next_due(), self.t_ns + QUIET_NS)
        self.step()
        while self.quiet and self.t_ns + self.dt_ns <= self._fw_until and time.monotonic() - now < BURST_S:
            self.step()

    def _note_unrated(self) -> None:
        """Whether lockstep could take many more steps on its own but for sensors without a `rate`, which have data at each.
        Not so where a box of fw has something to do that often itself: then it has a use for them."""
        share = self.cost.unrated / max(self.cost.steps, 1)
        many = share >= UNRATED_SHARE
        self.unrated = [f"{ns}/{n}" for ns, t in self.topics.items() for n in t.pubs.unrated] if many else []
        if self.unrated and self.unrated != self._said_unrated:
            self._said_unrated = self.unrated
            self.log(
                f"lockstep waits for fw at every step for the data of {', '.join(self.unrated)}: with a `rate` in "
                f"robot.yaml the world could take up to {share:.0%} of the steps on its own"
            )

    def _end_alone(self, now: float) -> None:
        """Ends the world once nobody has been connected for `alone_limit`. A window whose remote link is down still is:
        its extension host lives on beside the world."""
        if not self.control.alone:
            self._alone_since = None
        elif self._alone_since is None:
            self._alone_since = now
        elif self.alone_limit and now - self._alone_since >= self.alone_limit:
            self.log(f"nobody has been connected for {self.alone_limit:g} s: the world ends")
            self.quit = True

    def _measure(self, now: float) -> None:
        """Once a second: the speed, and where the time went."""
        start, k0 = self._window
        window_s = now - start
        if window_s < 1.0:
            return
        self._window = (now, self.k)
        self._end_alone(now)
        self.rtf = round((self.k - k0) * self.dt / window_s, 3)
        self._note_unrated()
        self.timings = self.cost.take_means(window_s)
        if self.mode == "realtime" and not self.paused:
            self.views.pace(self.rtf, self.cfg.rtf)
        self.control.broadcast(
            {
                "event": "tick",
                "k": self.k,
                "t_ns": self.t_ns,
                "rtf": self.rtf,
                "paused": self.paused,
                "waiting": self.waiting_for(),
                "unrated": self.unrated,
                "late_ms": self.timings["late_ms"],
                "step_ms": self.timings["step_ms"],
                "render_ms": self.timings["render_ms"],
                "views": self.views.take_stats(window_s),
            }
        )

    def run(self) -> None:
        self._thread = threading.get_ident()
        punctual()
        self.open()
        while self.running():
            self.turn()

    def open(self) -> None:
        """What it says first, and the control channel."""
        self.publish_world()
        self.tell()
        self.control.listen(self.cfg.host, self.cfg.port)
        self.log(f"world '{self.name}' up: {self.mode}, dt {self.dt * 1e3:g} ms, {self.about()}")
        self._next_wall = time.monotonic()

    def turn(self) -> None:
        """One turn of the loop: what came in, then a step when it is time for one."""
        while self._unsaid:
            self.log(*self._unsaid.popleft())
        self.ros.spin_once()
        self.control.poll(self.handle)
        now = time.monotonic()
        self._measure(now)
        self._prune(now)
        self._retry_held(now)
        self.follow_launches()  # after everything a hello can come by: no step is taken before it has seen who is there
        self.views.tick(now)
        if self.reset_wait.pending:
            self._poll_reset(now)
        elif self.mode == "lockstep" and not self.paused:
            self._lockstep_tick(now)
        elif not self.paused:
            self._realtime_step(now)
            return
        if self.reset_wait.pending or self.paused:
            time.sleep(IDLE_S)
        self._next_wall = time.monotonic()

    def _realtime_step(self, now: float) -> None:
        if self.cfg.rtf > 0:
            if now < self._next_wall:
                time.sleep(self._next_wall - now)
                now = time.monotonic()
            self.cost.late = max(self.cost.late, now - self._next_wall)
            self._next_wall += self.dt / self.cfg.rtf
        self.step()
        if time.monotonic() - self._next_wall > LATE_S:
            self._next_wall = time.monotonic()

    def close(self) -> None:
        first_err: Exception | None = None
        for step in (
            self.settle,
            self.views.close_all,
            *(t.close for t in list(self.topics.values())),
            self.control.close,
            self.ros.close,
        ):
            try:
                step()
            except Exception as e:
                if first_err is None:
                    first_err = e
        if first_err is not None:
            raise first_err
