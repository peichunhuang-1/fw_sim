"""Simulator-agnostic WorldServer speaking Control Protocol v2 and the fw ROS 2 protocol.

Drives any `SimBackend` (Mock, Genesis, MuJoCo, or wrapped Isaac) through `PhysicsEngine` +
`RenderEngine` interfaces, with optional `--no-ros` fallback for headless/non-ROS environments.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .. import protocol
from ..common import StepMetrics
from ..control import ControlServer
from ..coordination import LockstepGate, ResetWait
from ..participants import Participants
from .interfaces import SimBackend
from .ros_bridge import CoreRosBridge
from .sensor_sampler import SensorSampler
from .view_manager import DRAG_EVERY_S, DRAG_HOLD_S, IDLE_EVERY_S, VIEW_EVERY_S, VIEW_PORTS, OpenHttpView, ViewManager

__all__ = [
    "DRAG_EVERY_S",
    "DRAG_HOLD_S",
    "GenericWorldServer",
    "IDLE_EVERY_S",
    "NullRosIO",
    "ServerConfig",
    "VIEW_EVERY_S",
    "VIEW_PORTS",
]

# commands that change nothing a view shows: the others make every open view render again while paused
_VIEW_NEUTRAL = frozenset({"capabilities", "status", "pose", "open_view", "close_view", "move_view", "quit"})
_MUTATING_CMDS = frozenset(
    {
        "add_instance",
        "remove_instance",
        "add_box",
        "remove_box",
        "upsert_object",
        "update_object_pose",
        "remove_object",
        "reload_world",
    }
)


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
    use_ros: bool = True


class NullRosIO:
    """Drop-in no-op replacement for RosIO when running with --no-ros (e.g. unit tests, macOS dev)."""

    def __init__(self) -> None:
        self.on_hello: Any = None
        self.on_status: Any = None
        self.on_done: Any = None

    def publish_world(self, _msg: dict[str, Any]) -> None:
        return

    def publish_control(self, _msg: dict[str, Any]) -> None:
        return

    def publish_step(self, _msg: dict[str, Any]) -> None:
        return

    def publish_clock(self, _t_ns: int) -> None:
        return

    def spin(self, timeout: float) -> None:
        time.sleep(timeout)

    def spin_once(self, _most: int = 64) -> None:
        return

    def node_names(self) -> set[str]:
        return set()

    def close(self) -> None:
        return


class GenericWorldServer:
    """Simulator-agnostic server driving any `SimBackend` over Control Protocol v2."""

    def __init__(
        self,
        backend: SimBackend,
        world_ir: dict[str, Any],
        *,
        config: ServerConfig | None = None,
        host: str = "127.0.0.1",
        port: int = 47811,
        view_port: int = 47820,
        render_dt: float = 0.0,
        rtf: float = 1.0,
        paused: bool = False,
        mode: str = "realtime",
        step_timeout: float = 2.0,
        reset_timeout: float = 10.0,
        use_ros: bool = True,
    ) -> None:
        cfg = config or ServerConfig(
            host=host,
            port=port,
            view_port=view_port,
            render_dt=render_dt,
            rtf=rtf,
            paused=paused,
            mode=mode,
            step_timeout=step_timeout,
            reset_timeout=reset_timeout,
            use_ros=use_ros,
        )
        self.backend = backend
        self.world_ir = world_ir
        self.name = str(world_ir["name"])
        self.dt = float(world_ir["physics_dt"])
        self.dt_ns = round(self.dt * 1e9)
        self.geo_origin = world_ir["geo_origin"]
        self.render_every = max(1, round(cfg.render_dt / self.dt)) if cfg.render_dt else None
        self.rtf_target = float(cfg.rtf)
        self.mode = self.opened_mode = cfg.mode
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.paused = cfg.paused
        self.quit = False
        self.view_port = cfg.view_port

        self.participants = Participants()
        self.reset_wait = ResetWait(cfg.reset_timeout)
        self.gate = LockstepGate(cfg.step_timeout)
        self.next_prune = 0.0
        self.cost = StepMetrics()
        self.rate_window = (time.monotonic(), 0)
        self.rtf = 0.0
        self.step_ms = 0.0
        self.render_ms = 0.0
        self.renders_per_s = 0.0

        self.backend.startup(world_ir)
        self.sampler = SensorSampler(self.backend)
        self.sampler.rebuild()

        if cfg.use_ros:
            from ..ros_io import RosIO, data_qos

            self.ros: Any = RosIO()
            self.ros_bridge: CoreRosBridge | None = CoreRosBridge(
                self.backend,
                self.ros.node,
                data_qos(),
                self.geo_origin,
                on_callback=self.ros.note_callback,
                sampler=self.sampler,
            )
            self.ros_bridge.rebuild()
        else:
            self.ros = NullRosIO()
            self.ros_bridge = None
        self.ros.on_hello = self.on_hello
        self.ros.on_status = self.on_status
        self.ros.on_done = self.on_done

        self.control = ControlServer(cfg.host, cfg.port)
        self.views = ViewManager(
            self.backend,
            view_port=cfg.view_port,
            views_spec=dict(world_ir.get("views") or {}),
            broadcast=lambda ev: self.control.broadcast(ev),
            sampler=self.sampler,
        )

    @property
    def views_spec(self) -> dict[str, Any]:
        return self.views.views_spec

    @property
    def view_moves(self) -> dict[str, dict[str, Any]]:
        return self.views.view_moves

    @property
    def open_views(self) -> dict[str, OpenHttpView]:
        return self.views.open_views

    def _open_view(self, name: str, width: int | None, height: int | None) -> dict[str, Any]:
        return self.views.open(name, width, height, self.t_ns)

    def _close_view(self, name: str, why: str = "closed") -> None:
        self.views.close(name, why)

    def _view_spec(self, name: str) -> dict[str, Any]:
        return self.views.spec_for(name)

    def _tick_views(self, now: float) -> None:
        self.views.tick(
            now,
            paused=self.paused,
            t_ns=self.t_ns,
            cost=self.cost,
            k=self.k,
            dt=self.dt,
            rtf_target=self.rtf_target if self.mode == "realtime" else 0.0,
        )

    def log(self, text: str, level: str = "info") -> None:
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        self.control.broadcast({"event": "log", "level": level, "text": line})

    def publish_world(self) -> None:
        if self.ros_bridge is not None:
            self.ros_bridge.rebuild()  # rebuilds the sampler too
        else:
            self.sampler.rebuild()
        msg = protocol.world_message(
            self.name,
            self.mode,
            self.dt,
            self.epoch,
            self.backend.instances_describe(),
            self.geo_origin,
        )
        self.ros.publish_world(msg)
        self.control.broadcast({"event": "world", "world": msg, "instances": self.backend.instances_summary()})

    def _sent_counts(self) -> dict[str, int]:
        return dict(self.ros_bridge.sent) if self.ros_bridge is not None else {}

    def _received_counts(self) -> dict[str, int]:
        return dict(self.ros_bridge.received) if self.ros_bridge is not None else {}

    def on_hello(self, text: str) -> None:
        m, why = protocol.parse(text)
        if m is None:
            self.log(f"hello: {why}", "warn")
            return
        for line in self.participants.supersede(m):
            self.log(line)
        if not self.reset_wait.pending:
            want = self.participants.takes_mode(m, self.mode, self.ros.node_names())
            if want:
                self.switch_mode(want, f"launch {m.get('launch')} said hello in {want}")
        line = self.participants.hello(m, self.mode, self.backend.namespaces(), time.monotonic())
        if line:
            self.log(line, "warn" if "refused" in line else "info")
            self.control.broadcast({"event": "participants", **self.participants.snapshot()})

    def on_status(self, text: str) -> None:
        m, why = protocol.parse(text)
        if m is None:
            self.log(f"status: {why}", "warn")
            return
        if self.reset_wait.on_ready(m):
            self.log(f"ready from {m.get('launch')}/{m.get('box')}")

    def on_done(self, text: str) -> None:
        m, why = protocol.parse(text)
        if m is None:
            self.log(f"done: {why}", "warn")
            return
        line = self.gate.on_done(m, self.epoch)
        if line:
            self.log(line, "warn")

    def waiting_for(self) -> list[str]:
        """What lockstep stands still for now, for the extension; empty: it runs, or a person paused it."""
        if self.mode != "lockstep" or self.paused or self.reset_wait.pending:
            return []
        return self.gate.waiting_for(self.participants.launches, self.k, self._received_counts(), time.monotonic())

    def follow_launches(self) -> None:
        """Back to the mode the world was opened in as soon as no launch takes part any more; from step 0 for a lockstep
        launch that took the place of one that was killed."""
        if self.reset_wait.pending:
            return
        mode = self.participants.idle_mode(self.mode, self.opened_mode)
        if mode:
            self.switch_mode(mode, "no fw launch takes part any more")
        elif self.mode == "lockstep" and self.participants.starts_anew():
            self.begin_reset()

    def switch_mode(self, mode: str, why: str) -> None:
        old, self.mode = self.mode, mode
        self.log(f"mode: {old} -> {mode} ({why})")
        if mode == "lockstep":
            self.epoch += 1
            self.finish_reset(announce=False)
        else:
            self.gate.reset()
            self.publish_world()
        self.control.broadcast({"event": "mode", "mode": mode})

    def begin_reset(self) -> None:
        if self.reset_wait.pending:
            return
        self.epoch += 1
        self.reset_wait.begin(self.epoch, time.monotonic())
        sent = {"sent": self._sent_counts()} if self.mode == "lockstep" else {}
        self.ros.publish_control({"proto": protocol.PROTO, "op": "reset", "epoch": self.epoch, **sent})
        self.control.broadcast({"event": "reset", "epoch": self.epoch})

    def finish_reset(self, announce: bool = True) -> None:
        self.participants.anew = None
        self.backend.reset()
        self.views.mark_dirty()
        if self.ros_bridge is not None:
            self.ros_bridge.reset(self.epoch)
        self.sampler.reset(self.epoch)
        self.gate.reset()
        self.k, self.t_ns = 0, 0
        self.rate_window = (time.monotonic(), 0)
        self.publish_world()
        if announce:
            self.ros.publish_control({"proto": protocol.PROTO, "op": "start", "epoch": self.epoch})
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.ros.publish_step(
                {
                    "proto": protocol.PROTO,
                    "op": "step",
                    "epoch": self.epoch,
                    "k": self.k,
                    "t_ns": self.t_ns,
                    "sent": self._sent_counts(),
                }
            )
            self.gate.stepped(time.monotonic())
        self.control.broadcast({"event": "start", "epoch": self.epoch})

    # -- control channel ----------------------------------------------------------------
    def capabilities_reply(self) -> dict[str, Any]:
        return {
            "protocol_version": 2,
            "backend": self.backend.backend_name,
            "physics_backend": self.backend.backend_name,
            "render_backend": self.backend.render_backend_name,
            "capabilities": self.backend.capabilities().to_dict(),
        }

    def status(self) -> dict[str, Any]:
        return {
            **self.capabilities_reply(),
            "mode": self.mode,
            "name": self.name,
            "paused": self.paused,
            "k": self.k,
            "t_ns": self.t_ns,
            "epoch": self.epoch,
            "resetting": self.reset_wait.pending,
            "waiting": self.waiting_for(),
            "physics_dt": self.dt,
            "render_dt": (self.render_every or 0) * self.dt,
            "rtf_target": self.rtf_target,
            "rtf": round(self.rtf, 3),
            "step_ms": round(self.step_ms, 3),
            "render_ms": round(self.render_ms, 2),
            "renders_per_s": round(self.renders_per_s, 1),
            "instances": self.backend.instances_summary(),
            "objects": self.backend.objects_spec(),
            "views": self.views.views_spec,
            "open_views": self.views.status_dict(),
            "view_fps": round(self.views.pacer.fps, 1),
            **self.participants.snapshot(),
        }

    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        reply = self._handle(req)
        if req.get("cmd") not in _VIEW_NEUTRAL:
            self.views.mark_dirty()
        return reply

    @staticmethod
    def _require(req: dict[str, Any], key: str) -> Any:
        if key not in req:
            raise ValueError(f"{req.get('cmd')}: missing required field {key!r}")
        return req[key]

    def _cmd_pause(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.paused = True
        self.log("paused")
        return self.status()

    def _cmd_resume(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.paused = False
        self.log("resumed")
        return self.status()

    def _cmd_reset(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.begin_reset()
        return self.status()

    def _cmd_add_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        summary = self.backend.add_instance(
            self._require(req, "robot_yaml"),
            ns=req.get("ns") or None,
            position=req.get("position"),
            yaw=float(req.get("yaw", 0.0)),
        )
        self.publish_world()
        return {"instance": summary}

    def _cmd_remove_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        self.backend.remove_instance(self._require(req, "ns"))
        self.publish_world()
        return {}

    def _cmd_add_box(self, req: dict[str, Any]) -> dict[str, Any]:
        spec = {"box": req.get("size", [1, 1, 1]), "position": req.get("position", [0, 0, 0.5])}
        res = self.backend.upsert_object(self._require(req, "name"), spec)
        self.publish_world()
        return res

    def _cmd_remove_object(self, req: dict[str, Any]) -> dict[str, Any]:
        self.backend.remove_object(self._require(req, "name"))
        self.publish_world()
        return {}

    def _cmd_upsert_object(self, req: dict[str, Any]) -> dict[str, Any]:
        res = self.backend.upsert_object(self._require(req, "name"), self._require(req, "spec"))
        self.publish_world()
        return res

    def _cmd_update_object_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        res = self.backend.update_object_pose(
            self._require(req, "name"),
            self._require(req, "position"),
            yaw=req.get("yaw"),
            rotation=req.get("rotation"),
        )
        self.publish_world()
        return res

    def _cmd_reload_world(self, req: dict[str, Any]) -> dict[str, Any]:
        new_ir = protocol.world_spec(self._require(req, "world"))
        self.world_ir = new_ir
        self.views.set_specs(new_ir.get("views") or {})
        self.backend.reload_world(new_ir)
        self.publish_world()
        return self.status()

    def _cmd_open_view(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.views.open(self._require(req, "name"), req.get("width"), req.get("height"), self.t_ns)

    def _cmd_close_view(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.close(self._require(req, "name"))
        return {}

    def _cmd_set_views(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.set_specs({n: protocol.view_spec(n, v) for n, v in (req.get("views") or {}).items()})
        return {"views": self.views.views_spec, "cameras": self.views.free_cameras()}

    def _cmd_move_view(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.views.move(self._require(req, "name"), req)

    def _cmd_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        ns = self._require(req, "ns")
        pose = self.backend.link_pose(ns, req.get("link"))
        if pose is None:
            raise ValueError(f"no pose for {ns}/{req.get('link')}")
        p, _ = pose
        return {"position": [round(float(x), 4) for x in p]}

    def _cmd_quit(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.quit = True
        return {}

    _CMD_HANDLERS: dict[str, Callable[[GenericWorldServer, dict[str, Any]], dict[str, Any]]] = {
        "capabilities": lambda self, _r: self.capabilities_reply(),
        "status": lambda self, _r: self.status(),
        "reset": _cmd_reset,
        "pause": _cmd_pause,
        "resume": _cmd_resume,
        "add_instance": _cmd_add_instance,
        "remove_instance": _cmd_remove_instance,
        "add_box": _cmd_add_box,
        "remove_box": _cmd_remove_object,
        "upsert_object": _cmd_upsert_object,
        "update_object_pose": _cmd_update_object_pose,
        "remove_object": _cmd_remove_object,
        "reload_world": _cmd_reload_world,
        "open_view": _cmd_open_view,
        "close_view": _cmd_close_view,
        "set_views": _cmd_set_views,
        "move_view": _cmd_move_view,
        "pose": _cmd_pose,
        "quit": _cmd_quit,
    }

    def _handle(self, req: dict[str, Any]) -> dict[str, Any]:
        cmd = req.get("cmd")
        if cmd in _MUTATING_CMDS and not self.paused:
            raise ValueError("the world changes only while it is paused (or stopped): pause it first")
        handler = self._CMD_HANDLERS.get(cmd) if isinstance(cmd, str) else None
        if handler is None:
            raise ValueError(f"unknown command {cmd!r}")
        return handler(self, req)

    # -- stepping & main loop -----------------------------------------------------------
    def physics_step(self) -> None:
        t0 = time.perf_counter()
        self.backend.step(self.dt)
        t1 = time.perf_counter()
        self.k += 1
        self.t_ns += self.dt_ns
        if self.ros_bridge is not None:
            self.ros_bridge.publish_step(self.backend.export_state(self.t_ns), self.k, self.dt)
        else:
            wanted = self.views.wanted_cameras()  # no ROS 2: sample only the cameras a viewer shows
            if wanted:
                t_ns = self.t_ns
                self.sampler.step(self.k, self.dt, t_ns, lambda: self.backend.export_state(t_ns), wanted=wanted)
        self.ros.publish_clock(self.t_ns)
        self.cost.step += t1 - t0
        self.cost.steps += 1

    def measure(self, now: float) -> None:
        start, k0 = self.rate_window
        if now - start >= 1.0:
            self.rtf = (self.k - k0) * self.dt / (now - start)
            self.rate_window = (now, self.k)
            self.step_ms = self.cost.per_step_ms(self.cost.step)
            self.render_ms = self.cost.render_ms()
            self.renders_per_s = self.cost.renders / (now - start)
            self.cost.reset()
            if not self.paused and self.mode == "realtime":
                self.views.pace(self.rtf, self.rtf_target, self.dt)
            views = self.views.take_stats(now - start)
            self.control.broadcast(
                {
                    "event": "tick",
                    "k": self.k,
                    "t_ns": self.t_ns,
                    "rtf": round(self.rtf, 3),
                    "paused": self.paused,
                    "waiting": self.waiting_for(),
                    "step_ms": round(self.step_ms, 3),
                    "render_ms": round(self.render_ms, 2),
                    "views": views,
                }
            )

    def _prune_participants(self, now: float) -> None:
        if now < self.next_prune:
            return
        self.next_prune = now + 2.0
        lines = self.participants.prune(self.ros.node_names(), now)
        if lines:
            for line in lines:
                self.log(line)
            self.control.broadcast({"event": "participants", **self.participants.snapshot()})

    def run(self) -> None:
        self.publish_world()
        self.ros.publish_clock(self.t_ns)
        self.log(f"world '{self.name}' up ({self.backend.backend_name}): {self.mode}, dt {self.dt * 1e3:g} ms")
        next_wall = time.monotonic()
        while not self.quit:
            self.ros.spin_once()
            self.control.poll(self.handle)
            now = time.monotonic()
            self._prune_participants(now)
            self.follow_launches()
            self.measure(now)
            self._tick_views(now)
            if self.reset_wait.pending:
                finished, lines = self.reset_wait.check(
                    self.participants.keys(), self._received_counts(), now, self.gate.link_offset
                )
                for line in lines:
                    self.log(line, "warn")
                if finished:
                    self.finish_reset()
                else:
                    time.sleep(0.002)
                next_wall = time.monotonic()
                continue
            if self.paused:
                next_wall = now
                time.sleep(0.002)
                continue
            if self.mode == "lockstep":
                ok, line = self.gate.may_step(self.participants.launches, self.k, self._received_counts(), now)
                if line:
                    self.log(line, "warn")
                if not ok:
                    self.ros.spin(0.0005)
                    continue
                self.physics_step()
                self.ros.publish_step(
                    {
                        "proto": protocol.PROTO,
                        "op": "step",
                        "epoch": self.epoch,
                        "k": self.k,
                        "t_ns": self.t_ns,
                        "sent": self._sent_counts(),
                    }
                )
                self.gate.stepped(time.monotonic())
                continue
            if self.rtf_target == 0:
                self.physics_step()
                continue
            if now < next_wall:
                time.sleep(next_wall - now)
            self.physics_step()
            next_wall += self.dt / self.rtf_target
            if time.monotonic() - next_wall > 0.5:
                next_wall = time.monotonic()

    def close(self) -> None:
        self.views.close_all("the world stops")
        if self.ros_bridge is not None:
            self.ros_bridge.close()
        self.backend.shutdown()
        self.control.close()
        self.ros.close()
