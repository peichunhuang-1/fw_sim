"""Simulator-agnostic WorldServer speaking Control Protocol v2 and the fw ROS 2 protocol.

Drives any `SimBackend` (Mock, Genesis, MuJoCo, or wrapped Isaac) through `PhysicsEngine` +
`RenderEngine` interfaces, with optional `--no-ros` fallback for headless/non-ROS environments.
"""

from __future__ import annotations

import time
from typing import Any

from .. import protocol
from ..common import StepMetrics
from ..control import ControlServer
from ..coordination import LockstepGate, ResetWait
from ..participants import Participants
from .frame_streamer import FrameStreamServer
from .interfaces import SimBackend
from .ros_bridge import CoreRosBridge

VIEW_PORTS = 8
VIEW_EVERY_S = 1.0 / 15.0  # running: an open view's render period
IDLE_EVERY_S = 0.2  # paused: a view renders only when something changed, at most this often
DRAG_EVERY_S = 1.0 / 30.0  # paused: a free view the mouse moves (move_view) renders this often
DRAG_HOLD_S = 0.25  # a free view moved this recently is still being moved
# commands that change nothing a view shows: the others make every open view render again while paused
_VIEW_NEUTRAL = {"capabilities", "status", "pose", "open_view", "close_view", "move_view", "quit"}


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


class _OpenHttpView:
    def __init__(self, name: str, kind: str, width: int, height: int, server: FrameStreamServer) -> None:
        self.name = name
        self.kind = kind
        self.width = width
        self.height = height
        self.server = server
        self.last_push = 0.0
        self.dirty = True  # paused: something it shows changed since its last frame
        self.moved = 0.0  # when move_view last moved it (monotonic)
        # this measurement window (measure): frames made, the time rendering and encoding them, their bytes
        self.frames = 0
        self.render_s = 0.0
        self.encode_s = 0.0
        self.bytes = 0

    def take_stats(self, window_s: float) -> dict[str, float]:
        """Where a frame's time goes in the world, over the window: the viewer panel sets it beside its own fps."""
        n = self.frames
        out = {
            "fps": round(n / window_s, 1) if window_s > 0 else 0.0,
            "render_ms": round(1e3 * self.render_s / n, 1) if n else 0.0,
            "encode_ms": round(1e3 * self.encode_s / n, 1) if n else 0.0,
            "kib": round(self.bytes / n / 1024) if n else 0,
        }
        self.frames, self.render_s, self.encode_s, self.bytes = 0, 0.0, 0.0, 0
        return out


class GenericWorldServer:
    """Simulator-agnostic server driving any `SimBackend` over Control Protocol v2."""

    def __init__(
        self,
        backend: SimBackend,
        world_ir: dict[str, Any],
        *,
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
        self.backend = backend
        self.world_ir = world_ir
        self.name = str(world_ir["name"])
        self.dt = float(world_ir["physics_dt"])
        self.dt_ns = round(self.dt * 1e9)
        self.geo_origin = world_ir["geo_origin"]
        self.render_every = max(1, round(render_dt / self.dt)) if render_dt else None
        self.rtf_target = float(rtf)
        self.mode = mode
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.paused = paused
        self.quit = False
        self.view_port = view_port

        self.participants = Participants()
        self.reset_wait = ResetWait(reset_timeout)
        self.gate = LockstepGate(step_timeout)
        self.next_prune = 0.0
        self.cost = StepMetrics()
        self.rate_window = (time.monotonic(), 0)
        self.rtf = 0.0
        self.step_ms = 0.0
        self.render_ms = 0.0
        self.renders_per_s = 0.0

        self.views_spec: dict[str, Any] = dict(world_ir.get("views") or {})
        # free views where the mouse put them (move_view): kept until the world stops or world.yaml changes the view
        self.view_moves: dict[str, dict[str, Any]] = {}
        self.open_views: dict[str, _OpenHttpView] = {}

        self.backend.startup(world_ir)

        if use_ros:
            from ..ros_io import RosIO, data_qos

            self.ros: Any = RosIO()
            self.ros_bridge: CoreRosBridge | None = CoreRosBridge(
                self.backend, self.ros.node, data_qos(), self.geo_origin
            )
            self.ros_bridge.rebuild()
        else:
            self.ros = NullRosIO()
            self.ros_bridge = None
        self.ros.on_hello = self.on_hello
        self.ros.on_status = self.on_status
        self.ros.on_done = self.on_done

        self.control = ControlServer(host, port)

    def log(self, text: str, level: str = "info") -> None:
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        self.control.broadcast({"event": "log", "level": level, "text": line})

    def publish_world(self) -> None:
        if self.ros_bridge is not None:
            self.ros_bridge.rebuild()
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

    def on_hello(self, text: str) -> None:
        m, why = protocol.parse(text)
        if m is None:
            self.log(f"hello: {why}", "warn")
            return
        if not self.reset_wait.pending:
            want = self.participants.takes_mode(m, self.mode, self.ros.node_names())
            if want:
                self.switch_mode(want, m.get("launch"))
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

    def switch_mode(self, mode: str, launch: Any) -> None:
        old, self.mode = self.mode, mode
        self.log(f"mode: {old} -> {mode} (launch {launch} said hello in {mode})")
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
        self.ros.publish_control({"proto": protocol.PROTO, "op": "reset", "epoch": self.epoch})
        self.control.broadcast({"event": "reset", "epoch": self.epoch})

    def finish_reset(self, announce: bool = True) -> None:
        self.backend.reset()
        for ov in self.open_views.values():
            ov.dirty = True
        if self.ros_bridge is not None:
            self.ros_bridge.reset(self.epoch)
        self.gate.reset()
        self.k, self.t_ns = 0, 0
        self.rate_window = (time.monotonic(), 0)
        self.publish_world()
        if announce:
            self.ros.publish_control({"proto": protocol.PROTO, "op": "start", "epoch": self.epoch})
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.ros.publish_step(
                {"proto": protocol.PROTO, "op": "step", "epoch": self.epoch, "k": self.k, "t_ns": self.t_ns, "sent": {}}
            )
            self.gate.stepped(time.monotonic())
        self.control.broadcast({"event": "start", "epoch": self.epoch})

    # -- views --------------------------------------------------------------------------
    def _allocate_view_port(self) -> int:
        used = {v.server.port for v in self.open_views.values()}
        for p in range(self.view_port, self.view_port + VIEW_PORTS):
            if p not in used:
                return p
        return 0  # fallback to OS ephemeral port if configured block is full

    def _camera_info(self, name: str) -> tuple[str, dict[str, Any]] | None:
        if "/" not in name:
            return None
        ns, cam = name.split("/", 1)
        for inst in self.backend.instances_summary():
            if inst.get("ns") == ns:
                info = (inst.get("cameras") or {}).get(cam)
                if info is not None:
                    return ns, info
        return None

    def _view_spec(self, name: str) -> dict[str, Any]:
        return {**self.views_spec[name], **self.view_moves.get(name, {})}

    def _set_view_specs(self, specs: dict[str, Any]) -> None:
        """world.yaml's views changed: a free view whose spec changed goes back to world.yaml's pose."""
        old, self.views_spec = self.views_spec, dict(specs)
        for name in list(self.view_moves):
            if old.get(name) != self.views_spec.get(name):
                del self.view_moves[name]
        for ov in self.open_views.values():
            ov.dirty = True

    def _view_camera(self, name: str) -> dict[str, Any]:
        s = self._view_spec(name)
        return {"free": bool(s.get("free")), "position": s.get("position"), "look_at": s["look_at"], "fov": s["fov"]}

    def _move_view(self, name: str, req: dict[str, Any]) -> dict[str, Any]:
        """A free view moved by the viewer panel's mouse ({position, look_at}, or {reset: true}); never written back."""
        move = protocol.view_move(self.views_spec.get(name), name, req)
        if move is None:
            self.view_moves.pop(name, None)
        else:
            self.view_moves[name] = move
        ov = self.open_views.get(name)
        if ov is not None:
            ov.dirty = True
            ov.moved = time.monotonic()
        return {"name": name, **self._view_camera(name)}

    def _open_view(self, name: str, width: int | None, height: int | None) -> dict[str, Any]:
        if name in self.open_views:
            self._close_view(name, "opened again")
        kind = "camera" if "/" in name else "view"
        cam_info: dict[str, Any] | None = None
        if kind == "view":
            if name not in self.views_spec:
                raise ValueError(f"unknown view {name!r}")
        else:
            found = self._camera_info(name)
            if found is None:
                raise ValueError(f"unknown camera {name!r}")
            cam_info = found[1]
        w = int(width or (cam_info.get("width") if cam_info else None) or 640)
        h = int(height or (cam_info.get("height") if cam_info else None) or 360)
        srv = FrameStreamServer("127.0.0.1", self._allocate_view_port())
        ov = _OpenHttpView(name, kind, w, h, srv)
        self.open_views[name] = ov
        try:
            self._push_view_frame(ov, time.monotonic())
        except Exception:
            self.open_views.pop(name, None)
            srv.close()
            raise
        reply = {"url": srv.url, "transport": "mjpeg_http", "width": w, "height": h, "kind": kind}
        return {**reply, "camera": self._view_camera(name)} if kind == "view" else reply

    def _close_view(self, name: str, why: str = "closed") -> None:
        ov = self.open_views.pop(name, None)
        if ov is None:
            return
        ov.server.close()
        self.control.broadcast({"event": "view", "name": name, "open": False, "why": why})

    def _push_view_frame(self, ov: _OpenHttpView, now: float) -> None:
        if ov.kind == "camera":
            found = self._camera_info(ov.name)
            if found is None:
                return
            ns, cam_info = found
            spec: dict[str, Any] = {
                "follow": ns,
                "link": cam_info.get("frame"),
                "mode": "full",
                "offset": [0.0, 0.0, 0.0],
                "look_at": [1.0, 0.0, 0.0],
                "fov": float(cam_info.get("fov") or 70.0),
            }
        else:
            spec = (
                self._view_spec(ov.name)
                if ov.name in self.views_spec
                else {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5], "fov": 70.0}
            )
        t0 = time.perf_counter()
        state = self.backend.export_state(self.t_ns)
        self.backend.apply_state(state)
        frame = self.backend.render_view(spec, ov.width, ov.height, self.t_ns)
        t1 = time.perf_counter()
        ov.dirty = False
        if frame is not None:
            ov.bytes += ov.server.push_rgb(frame.rgb)
            ov.frames += 1
            ov.render_s += t1 - t0
            ov.encode_s += time.perf_counter() - t1
            ov.last_push = now

    def _tick_views(self, now: float) -> None:
        """Running: every view at VIEW_EVERY_S. Paused: a view renders only when something it shows changed (nothing
        at all while nothing does), at IDLE_EVERY_S, or DRAG_EVERY_S while the mouse moves it."""
        if not self.open_views:
            return
        for ov in list(self.open_views.values()):
            if not self.paused:
                period = VIEW_EVERY_S
            elif not ov.dirty:
                continue
            else:
                period = DRAG_EVERY_S if now - ov.moved < DRAG_HOLD_S else IDLE_EVERY_S
            if now - ov.last_push >= period:
                t0 = time.perf_counter()
                self._push_view_frame(ov, now)
                self.cost.render += time.perf_counter() - t0
                self.cost.renders += 1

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
            "physics_dt": self.dt,
            "render_dt": (self.render_every or 0) * self.dt,
            "rtf_target": self.rtf_target,
            "rtf": round(self.rtf, 3),
            "step_ms": round(self.step_ms, 3),
            "render_ms": round(self.render_ms, 2),
            "renders_per_s": round(self.renders_per_s, 1),
            "instances": self.backend.instances_summary(),
            "objects": self.backend.objects_spec(),
            "views": self.views_spec,
            "open_views": {
                n: {
                    "url": v.server.url,
                    "transport": "mjpeg_http",
                    "kind": v.kind,
                    "width": v.width,
                    "height": v.height,
                    "sent": v.server.sent,
                    "dropped": v.server.dropped,
                }
                for n, v in self.open_views.items()
            },
            **self.participants.snapshot(),
        }

    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        reply = self._handle(req)
        if req.get("cmd") not in _VIEW_NEUTRAL:
            for ov in self.open_views.values():
                ov.dirty = True
        return reply

    def _handle(self, req: dict[str, Any]) -> dict[str, Any]:
        cmd = req.get("cmd")
        if cmd == "capabilities":
            return self.capabilities_reply()
        if cmd == "status":
            return self.status()
        if cmd == "reset":
            self.begin_reset()
            return self.status()
        if cmd == "pause":
            self.paused = True
            self.log("paused")
            return self.status()
        if cmd == "resume":
            self.paused = False
            self.log("resumed")
            return self.status()
        mutating = (
            "add_instance",
            "remove_instance",
            "add_box",
            "remove_box",
            "upsert_object",
            "update_object_pose",
            "remove_object",
            "reload_world",
        )
        if cmd in mutating and not self.paused:
            raise ValueError("the world changes only while it is paused (or stopped): pause it first")
        if cmd == "add_instance":
            summary = self.backend.add_instance(
                req["robot_yaml"],
                ns=req.get("ns") or None,
                position=req.get("position"),
                yaw=float(req.get("yaw", 0.0)),
            )
            self.publish_world()
            return {"instance": summary}
        if cmd == "remove_instance":
            self.backend.remove_instance(req["ns"])
            self.publish_world()
            return {}
        if cmd == "add_box":
            spec = {"box": req.get("size", [1, 1, 1]), "position": req.get("position", [0, 0, 0.5])}
            res = self.backend.upsert_object(req["name"], spec)
            self.publish_world()
            return res
        if cmd == "remove_box":
            self.backend.remove_object(req["name"])
            self.publish_world()
            return {}
        if cmd == "upsert_object":
            res = self.backend.upsert_object(req["name"], req["spec"])
            self.publish_world()
            return res
        if cmd == "update_object_pose":
            res = self.backend.update_object_pose(
                req["name"],
                req["position"],
                yaw=req.get("yaw"),
                rotation=req.get("rotation"),
            )
            self.publish_world()
            return res
        if cmd == "remove_object":
            self.backend.remove_object(req["name"])
            self.publish_world()
            return {}
        if cmd == "reload_world":
            new_ir = protocol.world_spec(req["world"])
            self.world_ir = new_ir
            self._set_view_specs(new_ir.get("views") or {})
            self.backend.reload_world(new_ir)
            self.publish_world()
            return self.status()
        if cmd == "open_view":
            return self._open_view(req["name"], req.get("width"), req.get("height"))
        if cmd == "close_view":
            self._close_view(req["name"])
            return {}
        if cmd == "set_views":
            self._set_view_specs({n: protocol.view_spec(n, v) for n, v in (req.get("views") or {}).items()})
            # where the free views are now: world.yaml's pose again for one whose spec changed
            cameras = {n: self._view_camera(n) for n, s in self.views_spec.items() if s.get("free")}
            return {"views": self.views_spec, "cameras": cameras}
        if cmd == "move_view":
            return self._move_view(req["name"], req)
        if cmd == "pose":
            pose = self.backend.link_pose(req["ns"], req.get("link"))
            if pose is None:
                raise ValueError(f"no pose for {req['ns']}/{req.get('link')}")
            p, _ = pose
            return {"position": [round(float(x), 4) for x in p]}
        if cmd == "quit":
            self.quit = True
            return {}
        raise ValueError(f"unknown command {cmd!r}")

    # -- stepping & main loop -----------------------------------------------------------
    def physics_step(self) -> None:
        t0 = time.perf_counter()
        self.backend.step(self.dt)
        t1 = time.perf_counter()
        self.k += 1
        self.t_ns += self.dt_ns
        if self.ros_bridge is not None:
            self.ros_bridge.publish_step(self.backend.export_state(self.t_ns), self.k, self.dt)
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
            views = {n: ov.take_stats(now - start) for n, ov in self.open_views.items()}
            self.control.broadcast(
                {
                    "event": "tick",
                    "k": self.k,
                    "t_ns": self.t_ns,
                    "rtf": round(self.rtf, 3),
                    "paused": self.paused,
                    "step_ms": round(self.step_ms, 3),
                    "render_ms": round(self.render_ms, 2),
                    "views": views,
                }
            )

    def run(self) -> None:
        self.publish_world()
        self.ros.publish_clock(self.t_ns)
        self.log(f"world '{self.name}' up ({self.backend.backend_name}): {self.mode}, dt {self.dt * 1e3:g} ms")
        next_wall = time.monotonic()
        while not self.quit:
            self.ros.spin_once()
            self.control.poll(self.handle)
            now = time.monotonic()
            self.measure(now)
            self._tick_views(now)
            if self.reset_wait.pending:
                finished, lines = self.reset_wait.check(self.participants.keys(), {}, now)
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
                time.sleep(0.005)
                continue
            if self.mode == "lockstep":
                ok, line = self.gate.may_step(self.participants.launches, self.k, {}, now)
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
                        "sent": {},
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
        for name in list(self.open_views):
            self._close_view(name, "the world stops")
        if self.ros_bridge is not None:
            self.ros_bridge.close()
        self.backend.shutdown()
        self.control.close()
        self.ros.close()
