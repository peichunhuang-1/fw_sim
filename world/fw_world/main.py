"""fw_sim world server: Isaac Sim headless, speaking the fw simulator protocol (proto: 1).

Runs inside the Isaac Sim 6.x container:

    FW_SIM_WORLD='<the world, JSON>' /isaac-sim/python.sh -m fw_world.main --port 47811 [--render-dt 0] [--rtf 1]

The VS Code extension drives it over the control channel (control.py). It steps the physics
one physics_dt at a time and publishes /clock at every step (realtime: it does not wait for fw).
"""

import argparse
import collections
import faulthandler
import json
import os
import signal
import sys
import time

from .backends.isaac.backend import ISAAC_CAPABILITIES
from .common import StepMetrics
from .protocol import world_spec

WORLD_ENV = "FW_SIM_WORLD"  # the world to build, as JSON (parse_args)

def parse_args(argv):
    p = argparse.ArgumentParser(description="fw_sim world server")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=47811, help="control channel port (default 47811)")
    p.add_argument("--render-dt", type=float, default=0.0,
                   help="seconds between rendered frames; 0 (default): render only when a camera or lidar needs a frame")
    p.add_argument("--rtf", type=float, default=1.0, help="speed relative to wall time; 0: as fast as possible")
    p.add_argument("--paused", action="store_true", help="open paused")
    p.add_argument("--mode", choices=["realtime", "lockstep"], default="realtime",
                   help="the mode it opens in (realtime: step on wall time; lockstep: step when every fw box has handled "
                        "the last step); afterwards it runs in the mode of the fw launch that connects")
    p.add_argument("--step-timeout", type=float, default=2.0,
                   help="lockstep: how long a step waits for a short link or command topic before stepping on (s, default 2)")
    p.add_argument("--reset-timeout", type=float, default=10.0,
                   help="how long a reset waits for the fw boxes' ready (seconds, default 10)")
    p.add_argument("--physics-device", choices=["cpu", "gpu"], default="cpu",
                   help="cpu (default): the whole PhysX scene on the CPU (a robot or two step ~6x faster); gpu: Isaac's "
                        "default scene, GPU dynamics and broadphase (for many robots; tests/bench_physics.sh)")
    p.add_argument("--cpu-threads", type=int, default=1,
                   help="Kit's worker threads (carb.tasking, TBB). Idle workers spin between steps (~0.6 of a core "
                        "each) and the world needs none: PhysX runs on the stepping thread (fw_sim.kit), and a step, "
                        "a render and the sensors cost the same with 1 as with 4. With a cold shader cache the first "
                        "start compiles on these threads for minutes: give that start more (default 1)")
    p.add_argument("--experience", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fw_sim.kit"),
                   help="the Kit app file (default: fw_sim.kit next to this package, only what the world needs); "
                        "'' for Isaac's default, which loads the whole editor")
    p.add_argument("--view-port", type=int, default=47820,
                   help="the first of the views' RTSP ports (views.VIEW_PORTS of them, one per open view; default 47820)")
    p.add_argument("--kit-arg", action="append", default=[], metavar="--/SETTING=VALUE",
                   help="a Kit setting for SimulationApp, e.g. --kit-arg=--/plugins/carb.tasking.plugin/threadCount=4")
    args = p.parse_args(argv)
    # The world to build: the extension reads world.yaml and sends it as JSON (name, physics_dt, geo_origin, ground,
    # light, objects, robots; protocol.world_spec) in the environment. Not as an argument: Isaac's python.sh preloads
    # libcarb, which reads the command line itself and crashed (a segfault, before any log) on the JSON there.
    try:
        args.world = world_spec(json.loads(os.environ.get(WORLD_ENV, "")))
    except ValueError as e:  # json's errors are ValueErrors too
        p.error(f"{WORLD_ENV} (the world, as JSON): {e}")
    args.name, args.dt, args.geo_origin = args.world["name"], args.world["physics_dt"], args.world["geo_origin"]
    if (args.render_dt and args.render_dt < args.dt) or args.render_dt < 0 or args.rtf < 0:
        p.error("need --render-dt 0 or >= the world's physics_dt, and --rtf >= 0")
    return args


class WorldServer:
    def __init__(self, args, app):
        import isaacsim.core.experimental.utils.app as app_utils
        import isaacsim.core.experimental.utils.stage as stage_utils
        from isaacsim.core.experimental.objects import GroundPlane
        from isaacsim.core.rendering_manager import RenderingManager
        from isaacsim.core.simulation_manager import SimulationManager

        from . import protocol
        from .actuators import InstanceActuators
        from .control import ControlServer
        from .coordination import LockstepGate, ResetWait
        from .instances import USD_OUT, Instances
        from .participants import Participants
        from .ros_io import RosIO, data_qos
        from .sensors import InstanceSensors

        self.args, self.app, self.protocol = args, app, protocol
        self.geo_origin = args.geo_origin  # (lat, lon, alt) of the world's (0, 0, 0): gps, and geo_origin in /fw_sim/world
        self.dt = args.dt
        self.dt_ns = round(args.dt * 1e9)
        # Rendering costs several physics steps (6-11 ms against 0.7 ms on an RTX 5070 Ti, empty stage):
        # headless, nobody looks, so render only on a fixed cadence when asked, else when a sensor needs it (S4)
        self.render_every = max(1, round(args.render_dt / args.dt)) if args.render_dt else None
        self.mode = args.mode
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.paused = args.paused
        self.quit = False
        os.makedirs(USD_OUT, exist_ok=True)  # the world's own (uid 1234), before the first URDF import
        self.instances = Instances(self.log)
        self.participants = Participants()
        self.held, self.next_held = [], 0.0  # hellos in the other mode waiting for their node (retry_held)
        self.reset_wait = ResetWait(args.reset_timeout)
        self.gate = LockstepGate(args.step_timeout)
        self.next_prune = 0.0
        self.sensors = {}  # ns -> sensors.InstanceSensors
        self.make_sensors = lambda inst: self.new_sensors(inst, InstanceSensors(
            inst, self.ros.node, data_qos(), self.log, lambda name: self.instances.link_path(inst.ns, name),
            lambda: self.rayscene))
        self.rayscene = None  # rayscene.RayScene: the collision shapes on the GPU, made when a lidar is first built
        self.make_actuators = lambda inst: InstanceActuators(inst, self.ros.node, data_qos(), self.log)
        self.actuators = {}  # ns -> actuators.InstanceActuators
        self.render_grid = None  # Hz: every camera renders on this shared grid (the fastest camera's rate)
        # A camera's annotator holds the latest frame the renderer has finished: usually the render before the last,
        # but two back when renders are a step apart, and which one depends only on the renders' order in simulated
        # time (plan 2026-11-28-plan-viewer-and-world-folder.md, V2). So each image is stamped with its own frame's
        # time (its ReferenceTime annotator, perception.Camera.frame_time), mapped back to the step that render was
        # at (stamp_of). renders: (simulated time of a render, its t_ns), this epoch's only.
        self.renders = collections.deque(maxlen=64)
        self.sim_view = None  # our own tensor-API view of the physics (numpy), rebuilt when instances change
        self.rebind_tries = None  # a robot placed while the world steps: binding is tried again after each step
        self.gravity = (0.0, 0.0, -9.81)
        from .views import Views

        self.views = Views(self, args.view_port, args.world["views"])  # what the extension's viewer panels show

        # Isaac Sim 6.x experimental API: physics and rendering are stepped separately
        self.sim, self.rendering, self.app_utils = SimulationManager, RenderingManager, app_utils
        # The world (world.yaml, sent as --world): its ground, light, objects and robots are all in USD before the
        # timeline plays, so PhysX takes them in at once (no reload: plan 2026-11-28-plan-viewer-and-world-folder.md)
        world = args.world
        self.objects = {}  # name -> {box, position}: the world's static boxes
        stage_utils.create_new_stage()
        if world["ground"]:
            GroundPlane("/World/GroundPlane", positions=[0, 0, 0])
        from pxr import UsdLux

        UsdLux.DomeLight.Define(stage_utils.get_current_stage(), "/World/fw_sim_light").CreateIntensityAttr(world["light"])
        for name, o in world["objects"].items():
            self.make_object(name, o)
        for ns, r in world["robots"].items():
            try:
                self.instances.add(r["robot_yaml"], ns=ns, position=r["position"], yaw=r["yaw"])
            except Exception as e:  # the rest of the world still opens; the extension shows what is missing
                self.log(f"world: robot {ns} ({r['robot_yaml']}) not placed: {type(e).__name__}: {e}", "error")
        SimulationManager.set_physics_dt(args.dt)
        # The whole PhysX scene on the CPU: Isaac's default scene has GPU dynamics and a GPU broadphase even with the
        # CPU device (which the numpy tensor views need). A robot added to the running GPU pipeline raised CUDA
        # error 700 ("Simulation cannot continue"); on the CPU a robot or two costs no more, and it is the
        # deterministic path lockstep relies on.
        if args.physics_device == "cpu":
            SimulationManager.enable_gpu_dynamics(False)
            SimulationManager.set_broadphase_type("MBP")
        self.physics_config = (f"physics on {SimulationManager.get_device()}, broadphase {SimulationManager.get_broadphase_type()}, "
                               f"gpu dynamics {SimulationManager.is_gpu_dynamics_enabled()}")
        # replicator's annotators (cameras, S4) stay empty unless it captures while the timeline plays
        import carb

        carb.settings.get_settings().set_bool("/omni/replicator/captureOnPlay", True)
        app_utils.play()  # ROS 2 bridge graphs only run while the timeline plays

        self.ros = RosIO()
        self.ros.on_hello = self.on_hello
        self.ros.on_status = self.on_status
        self.ros.on_done = self.on_done
        self.control = None  # log() needs it; set below
        self.control = ControlServer(args.host, args.port)
        self.rate_window = (time.monotonic(), 0)  # wall time, k at the start of the window
        self.rtf = 0.0
        self.cost = StepMetrics()  # wall seconds, this window
        if self.instances.by_ns:  # the world's robots: their sensors and actuators, bound once PhysX holds them
            for ns, inst in self.instances.by_ns.items():
                self.sensors[ns] = self.make_sensors(inst)
                self.actuators[ns] = self.make_actuators(inst)
            self.bind_sensors()

    # -- logging -------------------------------------------------------------------------
    def log(self, text, level="info"):
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        if getattr(self, "control", None):
            self.control.broadcast({"event": "log", "level": level, "text": line})

    def new_sensors(self, inst, s):
        s.geo_origin, s.epoch = self.geo_origin, self.epoch
        return s

    # -- protocol ------------------------------------------------------------------------
    def publish_world(self):
        """Published when the world opens and whenever it changes (an instance placed or removed)."""
        msg = self.protocol.world_message(self.args.name, self.mode, self.dt, self.epoch, self.instances.describe(), self.geo_origin)
        self.ros.publish_world(msg)
        self.control.broadcast({"event": "world", "world": msg, "instances": self.instance_summaries()})

    def instance_summaries(self):
        return [self.instances.by_ns[ns].summary() for ns in sorted(self.instances.by_ns)]

    def on_hello(self, text):
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"hello: {why}", "warn")
            return
        if not self.reset_wait.pending:
            want = self.participants.takes_mode(m, self.mode, self.ros.node_names())
            if want:
                self.switch_mode(want, m.get("launch"))
            elif self.participants.takes_mode(m, self.mode, {m.get("node")}) and text not in (h[1] for h in self.held):
                self.held.append((time.monotonic(), text))  # its node may not be discovered yet: retry_held
        line = self.participants.hello(m, self.mode, self.instances.namespaces(), time.monotonic())
        if line:
            self.log(line, "warn" if "refused" in line else "info")
            self.broadcast_participants()

    def retry_held(self, now):
        """A hello in the other mode whose node was not in the ROS graph yet (DDS may tell of the node after its
        message): handled again once it is, for up to GONE_AFTER_S (an old hello of a node that is gone never is)."""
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

    def on_status(self, text):
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"status: {why}", "warn")
            return
        if self.reset_wait.on_ready(m):
            self.log(f"ready from {m.get('launch')}/{m.get('box')}")

    def on_done(self, text):
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"done: {why}", "warn")
            return
        line = self.gate.on_done(m, self.epoch)
        if line:
            self.log(line, "warn")

    # -- lockstep ------------------------------------------------------------------------
    def cmd_received(self):
        out = {}
        for a in self.actuators.values():
            out.update(a.received)
        return out

    def publish_step_msg(self):
        """lockstep: after this step's data and /clock, the step itself with what was sent this epoch."""
        sent = {}
        for s in self.sensors.values():
            sent.update(s.sent)
        self.ros.publish_step({"proto": self.protocol.PROTO, "op": "step", "epoch": self.epoch, "k": self.k,
                               "t_ns": self.t_ns, "sent": sent})
        self.gate.stepped(time.monotonic())

    def lockstep_tick(self):
        """One pass of the lockstep loop: step when every box is done with this step (and links and
        commands have arrived), else wait a little for their messages."""
        ok, line = self.gate.may_step(self.participants.launches, self.k, self.cmd_received(), time.monotonic())
        if line:
            self.log(line, "warn")
        if not ok:
            now = time.monotonic()
            if now - self.gate.waited_since > 5 and now - getattr(self, "_waiting_logged", 0) > 5:
                self._waiting_logged = now
                b = self.gate.blockers(self.participants.launches, self.k, self.cmd_received())
                self.log("lockstep waiting: " + "; ".join(b[:5]) + (" ..." if len(b) > 5 else ""))
            self.ros.spin(0.0005)
            return
        self.physics_step()
        self.publish_step_msg()

    # -- reset ---------------------------------------------------------------------------
    def begin_reset(self):
        """Stop stepping, tell fw (op reset, the new epoch); finish_reset starts when every box is ready."""
        if self.reset_wait.pending:
            return
        self.epoch += 1
        self.reset_wait.begin(self.epoch, time.monotonic())
        n = len(self.participants.keys())
        self.log(f"reset: epoch {self.epoch}, waiting for {n} box(es) to be ready")
        self.ros.publish_control({"proto": self.protocol.PROTO, "op": "reset", "epoch": self.epoch})
        self.control.broadcast({"event": "reset", "epoch": self.epoch})

    def poll_reset(self):
        received = {t: n + self.gate.cmd_offset.get(t, 0) for t, n in self.cmd_received().items()}
        for t, n in self.gate.cmd_offset.items():
            received.setdefault(t, n)
        finished, lines = self.reset_wait.check(self.participants.keys(), received, time.monotonic())
        for line in lines:
            self.log(line, "warn")
        if finished:
            self.finish_reset()

    def switch_mode(self, mode, launch):
        """The world runs in the mode of the fw launch that connects (sim-protocol.md, hello); no other launch takes
        part (Participants.takes_mode). Into lockstep: a new epoch from step 0 (its counts start with an epoch), the
        scene back where it was placed as at a reset; no box is active yet, so none is waited for or told to stop, and
        the boxes take the epoch from /fw_sim/world. Into realtime: on from where it is."""
        old, self.mode = self.mode, mode
        self.log(f"mode: {old} -> {mode} (launch {launch} said hello in {mode})")
        if mode == "lockstep":
            self.epoch += 1
            self.finish_reset(announce=False)
        else:
            self.gate.reset()
            self.publish_world()  # the mode is in it
        self.control.broadcast({"event": "mode", "mode": mode})

    def finish_reset(self, announce=True):
        """The scene back to USD (every body where it was placed, at rest), the clock to 0, then start. announce: the
        boxes were told of the reset (op reset), so they are told of its start (switch_mode tells nobody)."""
        self.reload_physics()
        for s in self.sensors.values():
            s.reset(self.epoch)
        for a in self.actuators.values():
            a.reset()
        self.gate.reset()
        self.bind_sensors()
        self.k, self.t_ns = 0, 0
        self.renders.clear()  # an image is of a render in the new epoch
        self.views.reset()
        self.rate_window = (time.monotonic(), 0)
        self.publish_world()
        if announce:
            self.ros.publish_control({"proto": self.protocol.PROTO, "op": "start", "epoch": self.epoch})
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.publish_step_msg()  # step 0: the start time, no data (rule 1)
        self.log("start")
        self.control.broadcast({"event": "start", "epoch": self.epoch})

    def render(self):
        """One rendered frame (an app.update that does not step the physics), remembered by its simulated time so a
        camera's frame of it is stamped with this step (stamp_of). The open views ride along (views.py): the following
        ones are placed before it, and every one has a new frame after it."""
        if self.views.open:
            self.views.before_render()
        self.rendering.render()
        self.renders.append((self.sim.get_simulation_time(), self.t_ns))
        if self.views.open:
            self.views.on_render(time.monotonic())

    def stamp_of(self, frame_s):
        """The t_ns of the render a camera's frame (its simulated time, s) is of; None when it is no render of this
        epoch (a frame from before a reset, or none yet)."""
        if frame_s is None:
            return None
        for s, t_ns in reversed(self.renders):
            if abs(s - frame_s) < self.dt / 4:
                return t_ns
        return None

    def resync_fabric(self):
        """omni.physx.fabric writes the physics' poses into Fabric, which the cameras render from, but only for the
        bodies it found when the simulation started: a robot PhysX took in since would render where it was placed
        (tests/check_render_latency.sh). Attaching the stage again makes it find them."""
        import isaacsim.core.experimental.utils.stage as stage_utils
        from omni.physxfabric import get_physx_fabric_interface

        fabric = get_physx_fabric_interface()
        fabric.detach_stage()
        fabric.attach_stage(stage_utils.get_stage_id(stage_utils.get_current_stage(backend="usd")))

    def reload_physics(self):
        """Load the physics again from USD (timeline stop and play): every body back to its USD pose."""
        self.app_utils.stop()
        self.render()
        self.app_utils.play()
        self.render()
        self.sim.step()  # the first step after play creates the PhysX scene

    def broadcast_participants(self):
        self.control.broadcast({"event": "participants", **self.participants.snapshot()})

    def prune(self, now):
        if now < self.next_prune:
            return
        self.next_prune = now + 1.0
        lines = self.participants.prune(self.ros.node_names(), now)
        for line in lines:
            self.log(line)
        if lines:
            self.broadcast_participants()

    def instances_changed(self):
        # PhysX picks up USD changes (a robot added or removed) in Kit's stage update, which runs in
        # app.update(); the loop never calls it, so do one frame now. RenderingManager.render() is an
        # app.update() that does not advance the physics.
        self.render()
        self.bind_sensors()
        for line in self.participants.recheck(self.mode, self.instances.namespaces()):
            self.log(line, "warn")
        self.publish_world()
        self.broadcast_participants()

    def make_sim_view(self):
        import isaacsim.core.experimental.utils.stage as stage_utils
        import omni.physics.tensors as tensors

        if self.sim_view is not None:
            self.sim_view.invalidate()
        stage = stage_utils.get_current_stage(backend="usd")
        self.sim_view = tensors.create_simulation_view("numpy", stage_id=stage_utils.get_stage_id(stage))
        self.sim_view.set_subspace_roots("/")
        g = self.sim_view.get_gravity()
        self.gravity = tuple(float(x) for x in (g if not hasattr(g, "x") else (g.x, g.y, g.z)))
        return stage

    REBIND_STEPS = 10  # physics steps a robot added while the physics runs may take to reach PhysX in full

    def will_step(self):
        """Whether the world steps on its own once it runs: realtime, not resetting (paused or not: a robot placed
        while paused is bound at the first step after the resume). In lockstep a step waits for fw, which waits for
        the robot's sensors, so the physics is loaded again instead."""
        return self.mode == "realtime" and not self.reset_wait.pending

    def bind_sensors(self, tries=0):
        """Bind every instance's sensors to a new physics view. PhysX takes in a robot added while the physics runs
        only when it next simulates, so until then the robot's view holds nothing: while the world steps on its own,
        binding is tried again after each physics step (physics_step), for up to REBIND_STEPS steps. Otherwise (or
        after that) the physics is loaded again from USD (timeline stop and play, which steps PhysX once).
        Either way PhysX taking in a new articulation puts the other robots back where they were placed (USD has
        those poses: physics.updateToUsd is off); see the plan, tests/check_add_robot.py."""
        self.rebind_tries = None
        if not self.sensors:
            self.render_grid = None
            return
        stage = self.make_sim_view()
        problems = [why for why in (s.bind(self.sim_view, stage) for s in self.sensors.values()) if why]
        if problems and tries < self.REBIND_STEPS and self.will_step():
            self.rebind_tries = tries + 1  # the complete ones are bound below now, the rest after the next step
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
            self.log(f"cameras at {sorted(set(rates), key=lambda r: r or 0)} Hz share one render grid of {self.render_grid:g} Hz")
        for ns in sorted(self.sensors):
            s = self.sensors[ns]
            self.actuators[ns].bind(s.view, s.dof_names if s.view is not None else [])
            inst = self.instances.by_ns[ns]
            self.log(f"{ns}: built sensors {inst.sensors or 'none'}, actuators {inst.actuators or 'none'}, "
                     f"truth {inst.truth or 'none'}")

    def build_rayscene(self, stage):
        """The lidars' world (rayscene.py), made again from the stage's colliders at every bind: robots and boxes
        added or removed, a reset."""
        if not any(s.lidars for s in self.sensors.values()):
            return
        if self.rayscene is None:
            from .rayscene import RayScene

            self.rayscene = RayScene(self.log)
        self.rayscene.build(stage, self.sensors)

    # -- control channel -----------------------------------------------------------------
    def capabilities_reply(self):
        return {
            "protocol_version": 2,
            "backend": "isaac",
            "physics_backend": "isaac",
            "render_backend": "isaac",
            "capabilities": ISAAC_CAPABILITIES.to_dict(),
        }

    def status(self):
        return {**self.capabilities_reply(),
                "mode": self.mode, "name": self.args.name, "paused": self.paused, "k": self.k,
                "t_ns": self.t_ns, "epoch": self.epoch, "resetting": self.reset_wait.pending, "physics_dt": self.dt,
                "render_dt": (self.render_every or 0) * self.dt, "rtf_target": self.args.rtf, "rtf": round(self.rtf, 3),
                "step_ms": round(getattr(self, "step_ms", 0.0), 3), "render_ms": round(getattr(self, "render_ms", 0.0), 2),
                "renders_per_s": round(getattr(self, "renders_per_s", 0.0), 1),
                "apply_ms": round(getattr(self, "apply_ms", 0.0), 3), "publish_ms": round(getattr(self, "publish_ms", 0.0), 3),
                "lidar_ms": round(getattr(self, "lidar_ms", 0.0), 3),
                "instances": self.instance_summaries(), "objects": self.objects, **self.views.describe(),
                **self.participants.snapshot()}

    def handle(self, req):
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
        if (
            cmd
            in (
                "add_instance",
                "remove_instance",
                "add_box",
                "remove_box",
                "upsert_object",
                "update_object_pose",
                "remove_object",
            )
            and not self.paused
        ):
            raise ValueError("the world changes only while it is paused (or stopped): pause it first")
        if cmd == "add_instance":
            inst = self.instances.add(req["robot_yaml"], ns=req.get("ns") or None, position=req.get("position"),
                                      yaw=float(req.get("yaw", 0.0)))
            self.sensors[inst.ns] = self.make_sensors(inst)
            self.actuators[inst.ns] = self.make_actuators(inst)
            self.instances_changed()
            return {"instance": inst.summary()}
        if cmd == "remove_instance":
            self.instances.remove(req["ns"])
            for table in (self.sensors, self.actuators):
                gone = table.pop(req["ns"], None)
                if gone:
                    gone.close()
            self.instances_changed()
            return {}
        if cmd == "add_box":  # a static box that collides (world.yaml's objects)
            path = self.make_box(req["name"], req.get("size", [1, 1, 1]), req.get("position", [0, 0, 0.5]))
            self.instances_changed()
            return {"path": path}
        if cmd == "remove_box" or cmd == "remove_object":
            self.remove_box(req["name"])
            self.instances_changed()
            return {}
        if cmd == "upsert_object":
            name = req["name"]
            spec = req["spec"]
            if name in self.objects:
                self.remove_box(name)
            path = self.make_object(name, self.protocol.object_spec(name, spec))
            self.instances_changed()
            return {"path": path}
        if cmd == "update_object_pose":
            return self.update_box_pose(
                req["name"],
                req["position"],
                yaw=req.get("yaw"),
                rotation=req.get("rotation"),
            )
        if cmd == "open_view":  # a viewer panel opened: world.yaml's view, or "<ns>/<camera>" (views.py)
            return self.views.open_view(req["name"], req.get("width"), req.get("height"))
        if cmd == "close_view":
            self.views.close_view(req["name"])
            return {}
        if cmd == "move_view":  # a free view moved by the viewer panel's mouse: running or not
            return self.views.move_view(req["name"], req)
        if cmd == "set_views":  # world.yaml's views changed: they are no simulation, so running or not
            self.views.set_specs({n: self.protocol.view_spec(n, v) for n, v in (req.get("views") or {}).items()})
            return self.views.describe()
        if cmd == "pose":  # debugging: a link's world position, {ns, link} or {path}
            path = req.get("path") or self.instances.link_path(req["ns"], req["link"])
            return self.pose(path)
        if cmd == "inspect":  # debugging: is the instance in the physics?
            return self.inspect(req["ns"])
        if cmd == "quit":
            self.quit = True
            return {}
        raise ValueError(f"unknown command {cmd!r}")

    BOXES = "/World/fw_sim_boxes"

    def make_box(self, name, size, position):
        """A static box that collides, `size` its edges (m), centred at `position`: in USD only (the caller tells the
        physics: instances_changed, or the timeline's play at boot)."""
        return self.make_object(name, {"box": [float(x) for x in size], "position": [float(x) for x in position]})

    def _build_usd_object(self, stage, prim_path, spec):
        """Recursively populate a USD prim for a v1/v2 object spec (box, cylinder, sphere, plane, file, group)."""
        import asyncio
        from pathlib import Path

        from pxr import Gf, Usd, UsdGeom, UsdPhysics

        pos = [float(x) for x in spec["position"]]
        rot = spec.get("rotation")
        euler = [float(x) for x in rot] if rot is not None else [0.0, 0.0, float(spec.get("yaw", 0.0))]
        scale = [float(x) for x in spec.get("scale", [1.0, 1.0, 1.0])]
        collision = spec.get("collision", "coacd")
        has_collision = collision not in (False, "none")
        is_static = bool(spec.get("static", True))

        if "group" in spec:
            xform = UsdGeom.Xform.Define(stage, prim_path)
            xf = UsdGeom.XformCommonAPI(xform.GetPrim())
            xf.SetTranslate(Gf.Vec3d(*pos))
            if any(euler):
                xf.SetRotate(Gf.Vec3f(*euler))
            if scale != [1.0, 1.0, 1.0]:
                xf.SetScale(Gf.Vec3f(*scale))
            for child_name, child_spec in spec["group"].items():
                self._build_usd_object(stage, f"{prim_path}/{child_name}", child_spec)
            return xform.GetPrim()

        prim = None
        if "box" in spec:
            bx, by, bz = [float(x) for x in spec["box"]]
            cube = UsdGeom.Cube.Define(stage, prim_path)
            cube.CreateSizeAttr(1.0)
            prim = cube.GetPrim()
            xf = UsdGeom.XformCommonAPI(prim)
            xf.SetTranslate(Gf.Vec3d(*pos))
            if any(euler):
                xf.SetRotate(Gf.Vec3f(*euler))
            xf.SetScale(Gf.Vec3f(bx * scale[0], by * scale[1], bz * scale[2]))
        elif "cylinder" in spec:
            cyl = UsdGeom.Cylinder.Define(stage, prim_path)
            cyl.CreateRadiusAttr(float(spec["cylinder"]["radius"]))
            cyl.CreateHeightAttr(float(spec["cylinder"]["height"]))
            cyl.CreateAxisAttr("Z")
            prim = cyl.GetPrim()
            xf = UsdGeom.XformCommonAPI(prim)
            xf.SetTranslate(Gf.Vec3d(*pos))
            if any(euler):
                xf.SetRotate(Gf.Vec3f(*euler))
            if scale != [1.0, 1.0, 1.0]:
                xf.SetScale(Gf.Vec3f(*scale))
        elif "sphere" in spec:
            sph = UsdGeom.Sphere.Define(stage, prim_path)
            sph.CreateRadiusAttr(float(spec["sphere"]["radius"]))
            prim = sph.GetPrim()
            xf = UsdGeom.XformCommonAPI(prim)
            xf.SetTranslate(Gf.Vec3d(*pos))
            if scale != [1.0, 1.0, 1.0]:
                xf.SetScale(Gf.Vec3f(*scale))
        elif "plane" in spec:
            px, py = [float(x) for x in spec["plane"]]
            cube = UsdGeom.Cube.Define(stage, prim_path)
            cube.CreateSizeAttr(1.0)
            prim = cube.GetPrim()
            xf = UsdGeom.XformCommonAPI(prim)
            xf.SetTranslate(Gf.Vec3d(*pos))
            if any(euler):
                xf.SetRotate(Gf.Vec3f(*euler))
            xf.SetScale(Gf.Vec3f(px * scale[0], py * scale[1], 0.01))
        elif "file" in spec:
            src = Path(spec["file"])
            usd_path = str(src)
            if src.suffix.lower() not in (".usd", ".usda", ".usdc"):
                from .core.asset_cache import content_hash, default_cache_root

                key = content_hash(src, "isaac_usd")
                out_usd = default_cache_root() / "isaac" / key / f"{src.stem}.usd"
                if not out_usd.exists():
                    out_usd.parent.mkdir(parents=True, exist_ok=True)
                    import omni.kit.asset_converter as asset_converter

                    ctx = asset_converter.AssetConverterContext()
                    ctx.ignore_animations = True
                    task = asset_converter.get_instance().create_converter_task(str(src), str(out_usd), None, ctx)
                    asyncio.get_event_loop().run_until_complete(task.wait_until_finished())
                usd_path = str(out_usd)
            xform = UsdGeom.Xform.Define(stage, prim_path)
            prim = xform.GetPrim()
            prim.GetReferences().AddReference(usd_path)
            xf = UsdGeom.XformCommonAPI(prim)
            xf.SetTranslate(Gf.Vec3d(*pos))
            if any(euler):
                xf.SetRotate(Gf.Vec3f(*euler))
            if scale != [1.0, 1.0, 1.0]:
                xf.SetScale(Gf.Vec3f(*scale))

        if prim is None:
            raise ValueError(f"unsupported object spec at {prim_path}")

        if spec.get("color"):
            c = spec["color"]
            UsdGeom.Gprim(prim).CreateDisplayColorAttr([Gf.Vec3f(float(c[0]), float(c[1]), float(c[2]))])

        if has_collision:
            if "file" in spec:
                approx_map = {
                    True: "convexDecomposition",
                    "coacd": "convexDecomposition",
                    "convex_decomposition": "convexDecomposition",
                    "convex_hull": "convexHull",
                    "trimesh": "none",
                    "box": "boundingCube",
                }
                approx = approx_map.get(collision, "convexDecomposition")
                for sub in Usd.PrimRange(prim):
                    if sub.IsA(UsdGeom.Mesh):
                        UsdPhysics.CollisionAPI.Apply(sub)
                        mc = UsdPhysics.MeshCollisionAPI.Apply(sub)
                        mc.CreateApproximationAttr(approx)
            else:
                UsdPhysics.CollisionAPI.Apply(prim)

        if not is_static:
            UsdPhysics.RigidBodyAPI.Apply(prim)
            if spec.get("mass") is not None:
                UsdPhysics.MassAPI.Apply(prim).CreateMassAttr(float(spec["mass"]))

        return prim

    def make_object(self, name, spec):
        """Create a v1/v2 object (box, cylinder, sphere, plane, file, or group) in the Isaac Sim USD stage."""
        import isaacsim.core.experimental.utils.stage as stage_utils

        if not self.protocol.NAME.match(name):
            raise ValueError(f"box name '{name}': {self.protocol.NAME_RULE}")
        if name in self.objects:
            raise ValueError(f"box {name!r} is already in the world")
        path = f"{self.BOXES}/{name}"
        stage = stage_utils.get_current_stage()
        self._build_usd_object(stage, path, spec)
        self.objects[name] = dict(spec)
        self.log(f"object {name} at {spec['position']}")
        return path

    def update_box_pose(self, name, position, yaw=None, rotation=None):
        import isaacsim.core.experimental.utils.stage as stage_utils
        from pxr import Gf, UsdGeom

        if name not in self.objects:
            raise ValueError(f"no box {name!r} (there are: {', '.join(sorted(self.objects)) or 'none'})")
        prim = stage_utils.get_current_stage().GetPrimAtPath(f"{self.BOXES}/{name}")
        pos = [float(x) for x in position]
        xf = UsdGeom.XformCommonAPI(prim)
        xf.SetTranslate(Gf.Vec3d(*pos))
        self.objects[name]["position"] = pos
        if rotation is not None:
            rot = [float(x) for x in rotation]
            xf.SetRotate(Gf.Vec3f(*rot))
            self.objects[name]["rotation"] = rot
        elif yaw is not None:
            xf.SetRotate(Gf.Vec3f(0.0, 0.0, float(yaw)))
            self.objects[name]["yaw"] = float(yaw)
        self.instances_changed()
        return {"object": dict(self.objects[name])}

    def remove_box(self, name):
        import isaacsim.core.experimental.utils.stage as stage_utils

        if name not in self.objects:
            raise ValueError(f"no box {name!r} (there are: {', '.join(sorted(self.objects)) or 'none'})")
        stage_utils.get_current_stage().RemovePrim(f"{self.BOXES}/{name}")
        del self.objects[name]
        self.log(f"box {name} removed")

    def pose(self, path):
        import isaacsim.core.experimental.utils.stage as stage_utils
        from pxr import Usd, UsdGeom

        prim = stage_utils.get_current_stage().GetPrimAtPath(path)
        if not prim or not prim.IsValid():
            raise ValueError(f"no prim at {path}")
        m = UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(Usd.TimeCode.Default())
        t = m.ExtractTranslation()
        return {"path": path, "position": [round(t[0], 4), round(t[1], 4), round(t[2], 4)]}

    def inspect(self, ns):
        import isaacsim.core.experimental.utils.stage as stage_utils
        from pxr import Usd, UsdPhysics

        stage = stage_utils.get_current_stage()
        scenes = [str(p.GetPath()) for p in stage.Traverse() if p.IsA(UsdPhysics.Scene)]
        inst = self.instances.get(ns)
        root = stage.GetPrimAtPath(inst.prim)
        art = [str(p.GetPath()) for p in Usd.PrimRange(root) if p.HasAPI(UsdPhysics.ArticulationRootAPI)]
        bodies = [str(p.GetPath()) for p in Usd.PrimRange(root) if p.HasAPI(UsdPhysics.RigidBodyAPI)]
        out = {"scenes": scenes, "articulation_roots": art, "rigid_bodies": len(bodies), "first_bodies": bodies[:3],
               "physics_sim_view": str(type(self.sim.get_physics_sim_view())) if hasattr(self.sim, "get_physics_sim_view") else None}
        from isaacsim.core.experimental.prims import RigidPrim

        out["physics"] = {}
        for path in bodies:  # where PhysX has each body (USD is not written back)
            try:
                pos, _ = RigidPrim(path).get_world_poses()
                out["physics"][path.rsplit("/", 1)[-1]] = [round(float(x), 4) for x in (pos.numpy() if hasattr(pos, "numpy") else pos)[0]]
            except Exception as e:
                out["physics"][path.rsplit("/", 1)[-1]] = f"{type(e).__name__}: {e}"
        return out

    # -- stepping ------------------------------------------------------------------------
    def physics_step(self):
        ta = time.perf_counter()
        for a in self.actuators.values():  # commands that arrived since the last step apply now
            a.apply(self.dt)
        t0 = time.perf_counter()
        self.sim.step()  # exactly one physics_dt
        t1 = time.perf_counter()
        self.k += 1
        self.t_ns += self.dt_ns
        if self.rebind_tries is not None:  # a robot placed since the last step: PhysX has it now
            self.bind_sensors(self.rebind_tries)
            if self.rebind_tries is None:
                self.publish_world()  # what was built is what fw may bind
        grid = self.render_grid
        rendered = any(s.needs_render(self.k, self.dt, grid) for s in self.sensors.values())
        if rendered or self.views.due(self.k, time.monotonic()):
            tr = time.perf_counter()
            self.render()  # cameras or views due: one frame for all of them
            self.cost.render += time.perf_counter() - tr
            self.cost.renders += 1
            rendered = True
        tp = time.perf_counter()
        for s in self.sensors.values():  # this step's data, then its /clock
            s.publish(self.k, self.dt, self.t_ns, self.gravity, grid, self.stamp_of)
        self.ros.publish_clock(self.t_ns)
        if self.views.open:
            self.views.after_publish()  # a robot camera's new frame to its open view
        self.cost.apply += t0 - ta
        self.cost.step += t1 - t0
        self.cost.publish += time.perf_counter() - tp
        self.cost.steps += 1
        if self.render_every and self.k % self.render_every == 0 and not rendered:
            self.render()
            self.cost.render += time.perf_counter() - t1
            self.cost.renders += 1

    def measure(self, now):
        start, k0 = self.rate_window
        if now - start >= 1.0:
            self.rtf = (self.k - k0) * self.dt / (now - start)
            self.rate_window = (now, self.k)
            c = self.cost
            self.step_ms = c.per_step_ms(c.step)
            self.apply_ms = c.per_step_ms(c.apply)
            self.publish_ms = c.per_step_ms(c.publish)
            self.render_ms = c.render_ms()
            self.renders_per_s = c.renders / (now - start)  # wall
            scans = [s.lidar_cost for s in self.sensors.values()]
            n = sum(x[1] for x in scans)
            self.lidar_ms = 1e3 * sum(x[0] for x in scans) / n if n else 0.0  # one scan, wall (its rays and the move)
            for x in scans:
                x[:] = [0.0, 0]
            self.cost.reset()
            self.views.pace(self.rtf, self.args.rtf)
            self.control.broadcast({"event": "tick", "k": self.k, "t_ns": self.t_ns, "rtf": round(self.rtf, 3),
                                    "paused": self.paused, "step_ms": round(self.step_ms, 3),
                                    "render_ms": round(self.render_ms, 2), "views": self.views.take_stats(now - start)})

    def run(self):
        self.publish_world()
        self.ros.publish_clock(self.t_ns)
        if self.mode == "lockstep":
            self.publish_step_msg()  # step 0: the start time, no data (rule 1)
        self.log(f"world '{self.args.name}' up: {self.mode}, dt {self.dt * 1e3:g} ms, {self.physics_config}, "
                 f"render {f'every {self.render_every} steps' if self.render_every else 'on demand'}, rtf {self.args.rtf or 'max'}")
        next_wall = time.monotonic()
        while self.app.is_running() and not self.quit:
            # once per physics step: ROS callbacks (commands apply at the next step) and the
            # extension's requests; between steps the thread sleeps instead of polling
            self.ros.spin_once()
            self.control.poll(self.handle)
            now = time.monotonic()
            self.measure(now)
            self.prune(now)
            if self.held:
                self.retry_held(now)
            self.views.tick(now)  # keep-alive frames, views nobody watches, renders while paused
            if self.reset_wait.pending:  # no steps (no sensors, no /clock) until every box is ready
                self.poll_reset()
                next_wall = time.monotonic()
                if self.reset_wait.pending:
                    time.sleep(0.002)
                continue
            if self.paused:
                next_wall = now
                # no app.update(): it is a whole Kit frame (slow), and with the timeline playing Kit
                # would advance the physics by wall-clock time, so the pause would not be one
                time.sleep(0.005)
                continue
            if self.mode == "lockstep":
                self.lockstep_tick()
                continue
            if self.args.rtf == 0:
                self.physics_step()
                continue
            if now < next_wall:
                time.sleep(next_wall - now)  # sleeps through to the step (sub-ms waits included)
            self.physics_step()
            next_wall += self.dt / self.args.rtf
            if time.monotonic() - next_wall > 0.5:  # far behind: do not try to catch up
                next_wall = time.monotonic()

    def close(self):
        self.views.close_all()
        self.app_utils.stop()
        self.control.close()
        self.ros.close()


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    # `docker kill -s USR1 <container>` prints every Python thread's stack to the log (no ptrace needed)
    faulthandler.register(signal.SIGUSR1, all_threads=True)

    from isaacsim import SimulationApp

    config = {"headless": True, "limit_cpu_threads": args.cpu_threads, "extra_args": args.kit_arg}
    app = SimulationApp(config, experience=args.experience) if args.experience else SimulationApp(config)
    from isaacsim.core.utils.extensions import enable_extension

    enable_extension("isaacsim.ros2.bridge")
    app.update()

    server = WorldServer(args, app)
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    except BaseException:
        # app.close() below ends the process (exit 0) before Python would print this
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
