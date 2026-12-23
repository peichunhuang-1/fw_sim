"""fw_sim world server: Isaac Sim headless, speaking the fw simulator protocol (proto: 1).

Runs inside the Isaac Sim 6.x container:

    FW_SIM_WORLD='<the world, JSON>' /isaac-sim/python.sh -m fw_world.main --port 47811 [--render-dt 0] [--rtf 1]

The VS Code extension drives it over the control channel (control.py). It steps the physics
one physics_dt at a time and publishes /clock at every step (realtime: it does not wait for fw).
"""

from __future__ import annotations

import argparse
import collections
import faulthandler
import json
import os
import signal
import sys
import time
from collections.abc import Callable
from typing import Any

from . import usd_scene
from .backends.isaac.backend import ISAAC_CAPABILITIES
from .common import StepMetrics
from .protocol import world_spec

WORLD_ENV = "FW_SIM_WORLD"  # the world to build, as JSON (parse_args)

_MUTATING_CMDS = frozenset(
    {
        "add_instance",
        "remove_instance",
        "add_box",
        "remove_box",
        "upsert_object",
        "update_object_pose",
        "remove_object",
    }
)


def add_common_server_args(p: argparse.ArgumentParser) -> None:
    """Common CLI flags shared by `fw_world.__main__` and `fw_world.main`."""
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=47811, help="control channel port (default 47811)")
    p.add_argument(
        "--view-port",
        type=int,
        default=47820,
        help="the first of the views' ports (views.VIEW_PORTS of them, one per open view; default 47820)",
    )
    p.add_argument(
        "--render-dt",
        type=float,
        default=0.0,
        help="seconds between rendered frames; 0 (default): render only when a camera or lidar needs a frame",
    )
    p.add_argument("--rtf", type=float, default=1.0, help="speed relative to wall time; 0: as fast as possible")
    p.add_argument("--paused", action="store_true", help="open paused")
    p.add_argument(
        "--mode",
        choices=["realtime", "lockstep"],
        default="realtime",
        help="the mode it opens in (realtime: step on wall time; lockstep: step when every fw box has handled "
        "the last step); afterwards it runs in the mode of the fw launch that connects",
    )
    p.add_argument(
        "--step-timeout",
        type=float,
        default=2.0,
        help="lockstep: how long a step waits for a short link or command topic before stepping on (s, default 2)",
    )
    p.add_argument(
        "--reset-timeout",
        type=float,
        default=10.0,
        help="how long a reset waits for the fw boxes' ready (seconds, default 10)",
    )


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="fw_sim world server")
    add_common_server_args(p)
    p.add_argument(
        "--physics-device",
        choices=["cpu", "gpu"],
        default="cpu",
        help="cpu (default): the whole PhysX scene on the CPU (a robot or two step ~6x faster); gpu: Isaac's "
        "default scene, GPU dynamics and broadphase (for many robots; tests/bench_physics.sh)",
    )
    p.add_argument(
        "--cpu-threads",
        type=int,
        default=1,
        help="Kit's worker threads (carb.tasking, TBB). Idle workers spin between steps (~0.6 of a core "
        "each) and the world needs none: PhysX runs on the stepping thread (fw_sim.kit), and a step, "
        "a render and the sensors cost the same with 1 as with 4. With a cold shader cache the first "
        "start compiles on these threads for minutes: give that start more (default 1)",
    )
    p.add_argument(
        "--experience",
        default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fw_sim.kit"),
        help="the Kit app file (default: fw_sim.kit next to this package, only what the world needs); "
        "'' for Isaac's default, which loads the whole editor",
    )
    p.add_argument(
        "--kit-arg",
        action="append",
        default=[],
        metavar="--/SETTING=VALUE",
        help="a Kit setting for SimulationApp, e.g. --kit-arg=--/plugins/carb.tasking.plugin/threadCount=4",
    )
    args = p.parse_args(argv)
    # The world to build comes via FW_SIM_WORLD env var (libcarb crashes on JSON CLI arguments).
    try:
        args.world = world_spec(json.loads(os.environ.get(WORLD_ENV, "")))
    except ValueError as e:
        p.error(f"{WORLD_ENV} (the world, as JSON): {e}")
    args.name, args.dt, args.geo_origin = args.world["name"], args.world["physics_dt"], args.world["geo_origin"]
    if (args.render_dt and args.render_dt < args.dt) or args.render_dt < 0 or args.rtf < 0:
        p.error("need --render-dt 0 or >= the world's physics_dt, and --rtf >= 0")
    return args


class WorldServer:
    BOXES = usd_scene.BOXES_ROOT
    REBIND_STEPS = 10  # physics steps a robot added while the physics runs may take to reach PhysX in full

    def __init__(self, args: argparse.Namespace, app: Any) -> None:
        import isaacsim.core.experimental.utils.app as app_utils  # pyright: ignore[reportMissingImports]
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
        from isaacsim.core.experimental.objects import GroundPlane  # pyright: ignore[reportMissingImports]
        from isaacsim.core.rendering_manager import RenderingManager  # pyright: ignore[reportMissingImports]
        from isaacsim.core.simulation_manager import SimulationManager  # pyright: ignore[reportMissingImports]

        from . import protocol
        from .actuators import InstanceActuators
        from .control import ControlServer
        from .coordination import LockstepGate, ResetWait
        from .instances import USD_OUT, Instances
        from .participants import Participants
        from .ros_io import RosIO, data_qos
        from .sensors import InstanceSensors
        from .views import Views

        self.args, self.app, self.protocol = args, app, protocol
        self.geo_origin: tuple[float, float, float] = args.geo_origin
        self.dt = float(args.dt)
        self.dt_ns = round(self.dt * 1e9)
        self.render_every = max(1, round(args.render_dt / self.dt)) if args.render_dt else None
        self.mode: str = args.mode
        self.opened_mode: str = args.mode
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.paused = bool(args.paused)
        self.quit = False
        self.control: ControlServer | None = None

        # Pre-initialize all step/render telemetry fields
        self.rate_window = (time.monotonic(), 0)
        self.rtf = 0.0
        self.step_ms = 0.0
        self.render_ms = 0.0
        self.renders_per_s = 0.0
        self.apply_ms = 0.0
        self.publish_ms = 0.0
        self.lidar_ms = 0.0
        self._waiting_logged = 0.0
        self.cost = StepMetrics()

        os.makedirs(USD_OUT, exist_ok=True)
        self.instances = Instances(self.log)
        self.participants = Participants()
        self.held: list[tuple[float, str]] = []
        self.next_held = 0.0
        self.reset_wait = ResetWait(args.reset_timeout)
        self.gate = LockstepGate(args.step_timeout)
        self.next_prune = 0.0
        self.sensors: dict[str, InstanceSensors] = {}
        self.make_sensors = lambda inst: self.new_sensors(
            inst,
            InstanceSensors(
                inst,
                self.ros.node,
                data_qos(),
                self.log,
                lambda name: self.instances.link_path(inst.ns, name),
                lambda: self.rayscene,
            ),
        )
        self.rayscene: Any = None
        self.make_actuators = lambda inst: InstanceActuators(inst, self.ros.node, data_qos(), self.log)
        self.actuators: dict[str, InstanceActuators] = {}
        self.render_grid: float | None = None
        self.renders: collections.deque[tuple[float, int]] = collections.deque(maxlen=64)
        self.sim_view: Any = None
        self.rebind_tries: int | None = None
        self.gravity: tuple[float, float, float] = (0.0, 0.0, -9.81)
        self.views = Views(self, args.view_port, args.world["views"])

        self.sim, self.rendering, self.app_utils = SimulationManager, RenderingManager, app_utils
        world = args.world
        self.objects: dict[str, dict[str, Any]] = {}
        stage_utils.create_new_stage()
        if world["ground"]:
            GroundPlane("/World/GroundPlane", positions=[0, 0, 0])
        from pxr import UsdLux  # pyright: ignore[reportMissingImports]

        UsdLux.DomeLight.Define(stage_utils.get_current_stage(), "/World/fw_sim_light").CreateIntensityAttr(
            world["light"]
        )
        for name, o in world["objects"].items():
            self.make_object(name, o)
        for ns, r in world["robots"].items():
            try:
                self.instances.add(r["robot_yaml"], ns=ns, position=r["position"], yaw=r["yaw"])
            except Exception as e:
                self.log(f"world: robot {ns} ({r['robot_yaml']}) not placed: {type(e).__name__}: {e}", "error")
        SimulationManager.set_physics_dt(args.dt)
        if args.physics_device == "cpu":
            SimulationManager.enable_gpu_dynamics(False)
            SimulationManager.set_broadphase_type("MBP")
        self.physics_config = (
            f"physics on {SimulationManager.get_device()}, broadphase {SimulationManager.get_broadphase_type()}, "
            f"gpu dynamics {SimulationManager.is_gpu_dynamics_enabled()}"
        )
        import carb  # pyright: ignore[reportMissingImports]

        carb.settings.get_settings().set_bool("/omni/replicator/captureOnPlay", True)
        app_utils.play()

        self.ros = RosIO()
        self.ros.on_hello = self.on_hello
        self.ros.on_status = self.on_status
        self.ros.on_done = self.on_done
        self.control = ControlServer(args.host, args.port)
        self.rate_window = (time.monotonic(), 0)
        if self.instances.by_ns:
            for ns, inst in self.instances.by_ns.items():
                self.sensors[ns] = self.make_sensors(inst)
                self.actuators[ns] = self.make_actuators(inst)
            self.bind_sensors()

    # -- logging -------------------------------------------------------------------------
    def log(self, text: str, level: str = "info") -> None:
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        if self.control is not None:
            self.control.broadcast({"event": "log", "level": level, "text": line})

    def new_sensors(self, _inst: Any, s: Any) -> Any:
        s.geo_origin, s.epoch = self.geo_origin, self.epoch
        return s

    # -- protocol ------------------------------------------------------------------------
    def publish_world(self) -> None:
        """Published when the world opens and whenever it changes (an instance placed or removed)."""
        msg = self.protocol.world_message(
            self.args.name, self.mode, self.dt, self.epoch, self.instances.describe(), self.geo_origin
        )
        self.ros.publish_world(msg)
        if self.control is not None:
            self.control.broadcast({"event": "world", "world": msg, "instances": self.instance_summaries()})

    def instance_summaries(self) -> list[dict[str, Any]]:
        return [self.instances.by_ns[ns].summary() for ns in sorted(self.instances.by_ns)]

    def on_hello(self, text: str) -> None:
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"hello: {why}", "warn")
            return
        for line in self.participants.supersede(m):
            self.log(line)
        if not self.reset_wait.pending:
            want = self.participants.takes_mode(m, self.mode, self.ros.node_names())
            if want:
                self.switch_mode(want, f"launch {m.get('launch')} said hello in {want}")
            elif self.participants.takes_mode(m, self.mode, {m.get("node")}) and text not in (h[1] for h in self.held):
                self.held.append((time.monotonic(), text))
        line = self.participants.hello(m, self.mode, self.instances.namespaces(), time.monotonic())
        if line:
            self.log(line, "warn" if "refused" in line else "info")
            self.broadcast_participants()

    def retry_held(self, now: float) -> None:
        """Retry hellos whose node had not yet appeared in the ROS graph when the hello arrived."""
        from .participants import GONE_AFTER_S

        if now < self.next_held:
            return
        self.next_held = now + 0.1
        held, self.held, present = self.held, [], self.ros.node_names()
        for t, text in held:
            m, _ = self.protocol.parse(text)
            if m and m.get("node") in present:
                self.on_hello(text)
            elif now - t < GONE_AFTER_S:
                self.held.append((t, text))

    def on_status(self, text: str) -> None:
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"status: {why}", "warn")
            return
        if self.reset_wait.on_ready(m):
            self.log(f"ready from {m.get('launch')}/{m.get('box')}")

    def on_done(self, text: str) -> None:
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"done: {why}", "warn")
            return
        line = self.gate.on_done(m, self.epoch)
        if line:
            self.log(line, "warn")

    # -- lockstep ------------------------------------------------------------------------
    def cmd_received(self) -> dict[str, int]:
        out: dict[str, int] = {}
        for a in self.actuators.values():
            out.update(a.received)
        return out

    def sent_counts(self) -> dict[str, int]:
        """{topic: messages published this epoch}"""
        sent: dict[str, int] = {}
        for s in self.sensors.values():
            sent.update(s.sent)
        return sent

    def publish_step_msg(self) -> None:
        """lockstep: after this step's data and /clock, the step itself with what was sent this epoch."""
        self.ros.publish_step(
            {
                "proto": self.protocol.PROTO,
                "op": "step",
                "epoch": self.epoch,
                "k": self.k,
                "t_ns": self.t_ns,
                "sent": self.sent_counts(),
            }
        )
        self.gate.stepped(time.monotonic())

    def lockstep_tick(self) -> None:
        ok, line = self.gate.may_step(self.participants.launches, self.k, self.cmd_received(), time.monotonic())
        if line:
            self.log(line, "warn")
        if not ok:
            now = time.monotonic()
            if now - self.gate.waited_since > 5 and now - self._waiting_logged > 5:
                self._waiting_logged = now
                b = self.gate.blockers(self.participants.launches, self.k, self.cmd_received())
                self.log("lockstep waiting: " + "; ".join(b[:5]) + (" ..." if len(b) > 5 else ""))
            self.ros.spin(0.0005)
            return
        self.physics_step()
        self.publish_step_msg()

    # -- reset ---------------------------------------------------------------------------
    def begin_reset(self) -> None:
        if self.reset_wait.pending:
            return
        self.epoch += 1
        self.reset_wait.begin(self.epoch, time.monotonic())
        n = len(self.participants.keys())
        self.log(f"reset: epoch {self.epoch}, waiting for {n} box(es) to be ready")
        sent = {"sent": self.sent_counts()} if self.mode == "lockstep" else {}
        self.ros.publish_control({"proto": self.protocol.PROTO, "op": "reset", "epoch": self.epoch, **sent})
        if self.control is not None:
            self.control.broadcast({"event": "reset", "epoch": self.epoch})

    def poll_reset(self) -> None:
        received = {t: n + self.gate.cmd_offset.get(t, 0) for t, n in self.cmd_received().items()}
        for t, n in self.gate.cmd_offset.items():
            received.setdefault(t, n)
        finished, lines = self.reset_wait.check(
            self.participants.keys(), received, time.monotonic(), self.gate.link_offset
        )
        for line in lines:
            self.log(line, "warn")
        if finished:
            self.finish_reset()

    def waiting_for(self) -> list[str]:
        """What lockstep stands still for now, for the extension; empty: it runs, or a person paused it."""
        if self.mode != "lockstep" or self.paused or self.reset_wait.pending:
            return []
        return self.gate.waiting_for(self.participants.launches, self.k, self.cmd_received(), time.monotonic())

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
        if self.control is not None:
            self.control.broadcast({"event": "mode", "mode": mode})

    def finish_reset(self, announce: bool = True) -> None:
        self.participants.anew = None
        self.reload_physics()
        for s in self.sensors.values():
            s.reset(self.epoch)
        for a in self.actuators.values():
            a.reset()
        self.gate.reset()
        self.bind_sensors()
        self.k, self.t_ns = 0, 0
        self.renders.clear()
        self.views.reset()
        self.rate_window = (time.monotonic(), 0)
        self.publish_world()
        # Said before it is announced: boxes act on op start at once, so a log read after a box started again has it
        # (as fw's tools/fw_sim_mock.py, fw docs/plans/issues/2026-12-21-sim-mock-start-logged-late.md)
        self.log("start")
        if announce:
            self.ros.publish_control({"proto": self.protocol.PROTO, "op": "start", "epoch": self.epoch})
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.publish_step_msg()
        if self.control is not None:
            self.control.broadcast({"event": "start", "epoch": self.epoch})

    def render(self) -> None:
        if self.views.open:
            self.views.before_render()
        self.rendering.render()
        self.renders.append((self.sim.get_simulation_time(), self.t_ns))
        if self.views.open:
            self.views.on_render(time.monotonic())

    def stamp_of(self, frame_s: float | None) -> int | None:
        if frame_s is None:
            return None
        for s, t_ns in reversed(self.renders):
            if abs(s - frame_s) < self.dt / 4:
                return t_ns
        return None

    def resync_fabric(self) -> None:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
        from omni.physxfabric import get_physx_fabric_interface  # pyright: ignore[reportMissingImports]

        fabric = get_physx_fabric_interface()
        fabric.detach_stage()
        fabric.attach_stage(stage_utils.get_stage_id(stage_utils.get_current_stage(backend="usd")))

    def reload_physics(self) -> None:
        self.app_utils.stop()
        self.render()
        self.app_utils.play()
        self.render()
        self.sim.step()

    def broadcast_participants(self) -> None:
        if self.control is not None:
            self.control.broadcast({"event": "participants", **self.participants.snapshot()})

    def prune(self, now: float) -> None:
        if now < self.next_prune:
            return
        self.next_prune = now + 1.0
        lines = self.participants.prune(self.ros.node_names(), now)
        for line in lines:
            self.log(line)
        if lines:
            self.broadcast_participants()

    def instances_changed(self) -> None:
        self.render()
        self.bind_sensors()
        for line in self.participants.recheck(self.mode, self.instances.namespaces()):
            self.log(line, "warn")
        self.publish_world()
        self.broadcast_participants()

    def make_sim_view(self) -> Any:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
        import omni.physics.tensors as tensors  # pyright: ignore[reportMissingImports]

        if self.sim_view is not None:
            self.sim_view.invalidate()
        stage = stage_utils.get_current_stage(backend="usd")
        self.sim_view = tensors.create_simulation_view("numpy", stage_id=stage_utils.get_stage_id(stage))
        self.sim_view.set_subspace_roots("/")
        g = self.sim_view.get_gravity()
        vals = g if not hasattr(g, "x") else (g.x, g.y, g.z)
        self.gravity = (float(vals[0]), float(vals[1]), float(vals[2]))
        return stage

    def will_step(self) -> bool:
        return self.mode == "realtime" and not self.reset_wait.pending

    def bind_sensors(self, tries: int = 0) -> None:
        self.rebind_tries = None
        if not self.sensors:
            self.render_grid = None
            return
        stage = self.make_sim_view()
        problems = [why for why in (s.bind(self.sim_view, stage) for s in self.sensors.values()) if why]
        if problems and tries < self.REBIND_STEPS and self.will_step():
            self.rebind_tries = tries + 1
            if tries == 0:
                self.log(f"{'; '.join(problems)}: binding again after the next physics step")
        elif problems:
            self.log(f"{'; '.join(problems)}: loading the physics again", "warn")
            self.reload_physics()
            stage = self.make_sim_view()
            problems = [why for why in (s.bind(self.sim_view, stage) for s in self.sensors.values()) if why]
            if problems:
                self.log(f"{'; '.join(problems)}: still incomplete; its sensors are not built", "error")
        if self.rebind_tries is None:
            self.resync_fabric()
        self.build_rayscene(stage)
        rates = [r for s in self.sensors.values() for r in s.camera_rates()]
        self.render_grid = self.protocol.render_grid(rates, self.dt)
        if len(set(rates)) > 1:
            self.log(
                f"cameras at {sorted(set(rates), key=lambda r: r or 0)} Hz share one render grid of {self.render_grid:g} Hz"
            )
        for ns in sorted(self.sensors):
            s = self.sensors[ns]
            self.actuators[ns].bind(s.view, s.dof_names if s.view is not None else [])
            inst = self.instances.by_ns[ns]
            self.log(
                f"{ns}: built sensors {inst.sensors or 'none'}, actuators {inst.actuators or 'none'}, "
                f"truth {inst.truth or 'none'}"
            )

    def build_rayscene(self, stage: Any) -> None:
        if not any(s.lidars for s in self.sensors.values()):
            return
        if self.rayscene is None:
            from .rayscene import RayScene

            self.rayscene = RayScene(self.log)
        self.rayscene.build(stage, self.sensors)

    # -- control channel -----------------------------------------------------------------
    def capabilities_reply(self) -> dict[str, Any]:
        return {
            "protocol_version": 2,
            "backend": "isaac",
            "physics_backend": "isaac",
            "render_backend": "isaac",
            "capabilities": ISAAC_CAPABILITIES.to_dict(),
        }

    def status(self) -> dict[str, Any]:
        return {
            **self.capabilities_reply(),
            "mode": self.mode,
            "name": self.args.name,
            "paused": self.paused,
            "k": self.k,
            "t_ns": self.t_ns,
            "epoch": self.epoch,
            "resetting": self.reset_wait.pending,
            "waiting": self.waiting_for(),
            "physics_dt": self.dt,
            "render_dt": (self.render_every or 0) * self.dt,
            "rtf_target": self.args.rtf,
            "rtf": round(self.rtf, 3),
            "step_ms": round(self.step_ms, 3),
            "render_ms": round(self.render_ms, 2),
            "renders_per_s": round(self.renders_per_s, 1),
            "apply_ms": round(self.apply_ms, 3),
            "publish_ms": round(self.publish_ms, 3),
            "lidar_ms": round(self.lidar_ms, 3),
            "instances": self.instance_summaries(),
            "objects": self.objects,
            **self.views.describe(),
            **self.participants.snapshot(),
        }

    @staticmethod
    def _require(req: dict[str, Any], key: str) -> Any:
        if key not in req:
            raise ValueError(f"{req.get('cmd')}: missing required field {key!r}")
        return req[key]

    def _cmd_reset(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.begin_reset()
        return self.status()

    def _cmd_pause(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.paused = True
        self.log("paused")
        return self.status()

    def _cmd_resume(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.paused = False
        self.log("resumed")
        return self.status()

    def _cmd_add_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        inst = self.instances.add(
            self._require(req, "robot_yaml"),
            ns=req.get("ns") or None,
            position=req.get("position"),
            yaw=float(req.get("yaw", 0.0)),
        )
        self.sensors[inst.ns] = self.make_sensors(inst)
        self.actuators[inst.ns] = self.make_actuators(inst)
        self.instances_changed()
        return {"instance": inst.summary()}

    def _cmd_remove_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        ns = self._require(req, "ns")
        self.instances.remove(ns)
        for table in (self.sensors, self.actuators):
            gone = table.pop(ns, None)
            if gone is not None:
                gone.close()
        self.instances_changed()
        return {}

    def _cmd_add_box(self, req: dict[str, Any]) -> dict[str, Any]:
        path = self.make_box(self._require(req, "name"), req.get("size", [1, 1, 1]), req.get("position", [0, 0, 0.5]))
        self.instances_changed()
        return {"path": path}

    def _cmd_remove_object(self, req: dict[str, Any]) -> dict[str, Any]:
        self.remove_box(self._require(req, "name"))
        self.instances_changed()
        return {}

    def _cmd_upsert_object(self, req: dict[str, Any]) -> dict[str, Any]:
        name = self._require(req, "name")
        spec = self._require(req, "spec")
        if name in self.objects:
            self.remove_box(name)
        path = self.make_object(name, self.protocol.object_spec(name, spec))
        self.instances_changed()
        return {"path": path}

    def _cmd_update_object_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.update_box_pose(
            self._require(req, "name"),
            self._require(req, "position"),
            yaw=req.get("yaw"),
            rotation=req.get("rotation"),
        )

    def _cmd_open_view(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.views.open_view(self._require(req, "name"), req.get("width"), req.get("height"))

    def _cmd_close_view(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.close_view(self._require(req, "name"))
        return {}

    def _cmd_move_view(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.views.move_view(self._require(req, "name"), req)

    def _cmd_set_views(self, req: dict[str, Any]) -> dict[str, Any]:
        self.views.set_specs({n: self.protocol.view_spec(n, v) for n, v in (req.get("views") or {}).items()})
        return self.views.describe()

    def _cmd_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        path = req.get("path") or self.instances.link_path(self._require(req, "ns"), self._require(req, "link"))
        return self.pose(path)

    def _cmd_inspect(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.inspect(self._require(req, "ns"))

    def _cmd_quit(self, _req: dict[str, Any]) -> dict[str, Any]:
        self.quit = True
        return {}

    _CMD_HANDLERS: dict[str, Callable[[WorldServer, dict[str, Any]], dict[str, Any]]] = {
        "capabilities": lambda self, _r: self.capabilities_reply(),
        "status": lambda self, _r: self.status(),
        "reset": _cmd_reset,
        "pause": _cmd_pause,
        "resume": _cmd_resume,
        "add_instance": _cmd_add_instance,
        "remove_instance": _cmd_remove_instance,
        "add_box": _cmd_add_box,
        "remove_box": _cmd_remove_object,
        "remove_object": _cmd_remove_object,
        "upsert_object": _cmd_upsert_object,
        "update_object_pose": _cmd_update_object_pose,
        "open_view": _cmd_open_view,
        "close_view": _cmd_close_view,
        "move_view": _cmd_move_view,
        "set_views": _cmd_set_views,
        "pose": _cmd_pose,
        "inspect": _cmd_inspect,
        "quit": _cmd_quit,
    }

    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        cmd = req.get("cmd")
        if cmd in _MUTATING_CMDS and not self.paused:
            raise ValueError("the world changes only while it is paused (or stopped): pause it first")
        handler = self._CMD_HANDLERS.get(cmd) if isinstance(cmd, str) else None
        if handler is None:
            raise ValueError(f"unknown command {cmd!r}")
        return handler(self, req)

    # -- USD scene object delegations ----------------------------------------------------
    def make_box(self, name: str, size: list[float], position: list[float]) -> str:
        return self.make_object(name, {"box": [float(x) for x in size], "position": [float(x) for x in position]})

    def make_object(self, name: str, spec: dict[str, Any]) -> str:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        if not self.protocol.NAME.match(name):
            raise ValueError(f"object name '{name}': {self.protocol.NAME_RULE}")
        if name in self.objects:
            raise ValueError(f"object {name!r} is already in the world")
        path = f"{self.BOXES}/{name}"
        usd_scene.build_usd_object(stage_utils.get_current_stage(), path, spec)
        self.objects[name] = dict(spec)
        self.log(f"object {name} at {spec['position']}")
        return path

    def update_box_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        if name not in self.objects:
            raise ValueError(f"no object {name!r} (there are: {', '.join(sorted(self.objects)) or 'none'})")
        pos, rot_out, yaw_out = usd_scene.set_prim_pose(
            stage_utils.get_current_stage(), f"{self.BOXES}/{name}", position, yaw=yaw, rotation=rotation
        )
        self.objects[name]["position"] = pos
        if rot_out is not None:
            self.objects[name]["rotation"] = rot_out
        elif yaw_out is not None:
            self.objects[name]["yaw"] = yaw_out
        self.instances_changed()
        return {"object": dict(self.objects[name])}

    def remove_box(self, name: str) -> None:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        if name not in self.objects:
            raise ValueError(f"no object {name!r} (there are: {', '.join(sorted(self.objects)) or 'none'})")
        stage_utils.get_current_stage().RemovePrim(f"{self.BOXES}/{name}")
        del self.objects[name]
        self.log(f"object {name} removed")

    def pose(self, path: str) -> dict[str, Any]:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        return usd_scene.prim_world_pose(stage_utils.get_current_stage(), path)

    def inspect(self, ns: str) -> dict[str, Any]:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        return usd_scene.inspect_instance_physics(stage_utils.get_current_stage(), self.instances.get(ns), self.sim)

    # -- stepping ------------------------------------------------------------------------
    def physics_step(self) -> None:
        ta = time.perf_counter()
        for a in self.actuators.values():
            a.apply(self.dt)
        t0 = time.perf_counter()
        self.sim.step()
        t1 = time.perf_counter()
        self.k += 1
        self.t_ns += self.dt_ns
        if self.rebind_tries is not None:
            self.bind_sensors(self.rebind_tries)
            if self.rebind_tries is None:
                self.publish_world()
        grid = self.render_grid
        rendered = any(s.needs_render(self.k, self.dt, grid) for s in self.sensors.values())
        want_render = (
            rendered
            or self.views.due(self.k, time.monotonic())
            or bool(self.render_every and self.k % self.render_every == 0)
        )
        if want_render:
            tr = time.perf_counter()
            self.render()
            self.cost.render += time.perf_counter() - tr
            self.cost.renders += 1
            rendered = True
        tp = time.perf_counter()
        staged: dict[str, list[Any]] = {}
        if rendered:
            any_staged = False
            for ns, s in self.sensors.items():
                batch = s.stage_cameras(self.dt, grid, self.stamp_of, rendered)
                staged[ns] = batch
                any_staged = any_staged or bool(batch)
            if any_staged:
                from .perception import sync_cameras

                for ns, batch in staged.items():
                    if batch:
                        self.sensors[ns].enqueue_camera_dmas(batch)
                sync_cameras()
        for ns, s in self.sensors.items():
            s.publish(
                self.k,
                self.dt,
                self.t_ns,
                self.gravity,
                grid,
                self.stamp_of,
                rendered,
                staged_cameras=staged.get(ns) if rendered else None,
            )
        self.ros.publish_clock(self.t_ns)
        if self.views.open:
            self.views.after_publish()
        self.cost.apply += t0 - ta
        self.cost.step += t1 - t0
        self.cost.publish += time.perf_counter() - tp
        self.cost.steps += 1

    def measure(self, now: float) -> None:
        start, k0 = self.rate_window
        if now - start >= 1.0:
            self.rtf = (self.k - k0) * self.dt / (now - start)
            self.rate_window = (now, self.k)
            c = self.cost
            self.step_ms = c.per_step_ms(c.step)
            self.apply_ms = c.per_step_ms(c.apply)
            self.publish_ms = c.per_step_ms(c.publish)
            self.render_ms = c.render_ms()
            self.renders_per_s = c.renders / (now - start)
            lidar_costs = [s.take_lidar_cost() for s in self.sensors.values()]
            n = sum(cnt for _, cnt in lidar_costs)
            self.lidar_ms = 1e3 * sum(sec for sec, _ in lidar_costs) / n if n else 0.0
            self.cost.reset()
            self.views.pace(self.rtf, self.args.rtf)
            if self.control is not None:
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
                        "views": self.views.take_stats(now - start),
                    }
                )

    def run(self) -> None:
        self.publish_world()
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.publish_step_msg()
        self.log(
            f"world '{self.args.name}' up: {self.mode}, dt {self.dt * 1e3:g} ms, {self.physics_config}, "
            f"render {f'every {self.render_every} steps' if self.render_every else 'on demand'}, rtf {self.args.rtf or 'max'}"
        )
        next_wall = time.monotonic()
        while self.app.is_running() and not self.quit:
            self.ros.spin_once()
            if self.control is not None:
                self.control.poll(self.handle)
            now = time.monotonic()
            self.measure(now)
            self.prune(now)
            self.follow_launches()
            if self.held:
                self.retry_held(now)
            self.views.tick(now)
            if self.reset_wait.pending:
                self.poll_reset()
                next_wall = time.monotonic()
                if self.reset_wait.pending:
                    time.sleep(0.002)
                continue
            if self.paused:
                next_wall = now
                time.sleep(0.002)
                continue
            if self.mode == "lockstep":
                self.lockstep_tick()
                continue
            if self.args.rtf == 0:
                self.physics_step()
                continue
            if now < next_wall:
                time.sleep(next_wall - now)
            self.physics_step()
            next_wall += self.dt / self.args.rtf
            if time.monotonic() - next_wall > 0.5:
                next_wall = time.monotonic()

    def close(self) -> None:
        self.views.close_all()
        self.app_utils.stop()
        if self.control is not None:
            self.control.close()
        self.ros.close()


def main(argv: list[str] | None = None) -> None:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    faulthandler.register(signal.SIGUSR1, all_threads=True)

    from isaacsim import SimulationApp  # pyright: ignore[reportMissingImports]

    config = {"headless": True, "limit_cpu_threads": args.cpu_threads, "extra_args": args.kit_arg}
    app = SimulationApp(config, experience=args.experience) if args.experience else SimulationApp(config)
    from isaacsim.core.utils.extensions import enable_extension  # pyright: ignore[reportMissingImports]

    enable_extension("isaacsim.ros2.bridge")
    app.update()

    server = WorldServer(args, app)
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    except BaseException:
        import traceback

        traceback.print_exc()
        sys.stdout.flush()
        sys.stderr.flush()
        raise
    finally:
        server.close()
        app.close()


if __name__ == "__main__":
    main()
