"""fw_sim world server: Isaac Sim headless, speaking the fw simulator protocol (proto: 1).

Runs inside the Isaac Sim 6.x container:

    /isaac-sim/python.sh -m fw_world.main --port 47811 [--dt 0.002] [--render-dt 0] [--rtf 1]

The VS Code extension drives it over the control channel (control.py). It steps the physics
one physics_dt at a time and publishes /clock at every step (realtime: it does not wait for fw).
"""

import argparse
import faulthandler
import os
import signal
import sys
import time


def parse_args(argv):
    p = argparse.ArgumentParser(description="fw_sim world server")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=47811, help="control channel port (default 47811)")
    p.add_argument("--name", default="fw_sim", help="the world's name in /fw_sim/world")
    p.add_argument("--dt", type=float, default=0.002, help="physics step in seconds (default 0.002)")
    p.add_argument("--render-dt", type=float, default=0.0,
                   help="seconds between rendered frames; 0 (default): render only when a camera or lidar needs a frame")
    p.add_argument("--rtf", type=float, default=1.0, help="speed relative to wall time; 0: as fast as possible")
    p.add_argument("--paused", action="store_true", help="open paused")
    p.add_argument("--cpu-threads", type=int, default=4,
                   help="Kit's worker threads (carb.tasking, TBB). Idle workers spin, so more threads cost CPU "
                        "for nothing; PhysX runs on the stepping thread (fw_sim.kit), so few are needed. With a "
                        "cold shader cache the first start compiles on these threads for minutes (default 4)")
    p.add_argument("--experience", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fw_sim.kit"),
                   help="the Kit app file (default: fw_sim.kit next to this package, only what the world needs); "
                        "'' for Isaac's default, which loads the whole editor")
    p.add_argument("--kit-arg", action="append", default=[], metavar="--/SETTING=VALUE",
                   help="a Kit setting for SimulationApp, e.g. --kit-arg=--/plugins/carb.tasking.plugin/threadCount=4")
    args = p.parse_args(argv)
    if args.dt <= 0 or (args.render_dt and args.render_dt < args.dt) or args.render_dt < 0 or args.rtf < 0:
        p.error("need --dt > 0, --render-dt 0 or >= --dt, and --rtf >= 0")
    return args


class WorldServer:
    def __init__(self, args, app):
        import isaacsim.core.experimental.utils.app as app_utils
        import isaacsim.core.experimental.utils.stage as stage_utils
        from isaacsim.core.experimental.objects import GroundPlane
        from isaacsim.core.rendering_manager import RenderingManager
        from isaacsim.core.simulation_manager import SimulationManager

        from . import protocol
        from .control import ControlServer
        from .ros_io import RosIO

        self.args, self.app, self.protocol = args, app, protocol
        self.dt = args.dt
        self.dt_ns = round(args.dt * 1e9)
        # Rendering costs several physics steps (6-11 ms against 0.7 ms on an RTX 5070 Ti, empty stage):
        # headless, nobody looks, so render only on a fixed cadence when asked, else when a sensor needs it (S4)
        self.render_every = max(1, round(args.render_dt / args.dt)) if args.render_dt else None
        self.mode = "realtime"
        self.epoch = 0
        self.k = 0
        self.t_ns = 0
        self.paused = args.paused
        self.quit = False
        self.instances = []  # S1

        # Isaac Sim 6.x experimental API: physics and rendering are stepped separately
        self.sim, self.rendering, self.app_utils = SimulationManager, RenderingManager, app_utils
        stage_utils.create_new_stage()
        GroundPlane("/World/GroundPlane", positions=[0, 0, 0])
        SimulationManager.set_physics_dt(args.dt)
        app_utils.play()  # ROS 2 bridge graphs only run while the timeline plays

        self.ros = RosIO()
        self.ros.on_hello = self.on_hello
        self.control = ControlServer(args.host, args.port)
        self.rate_window = (time.monotonic(), 0)  # wall time, k at the start of the window
        self.rtf = 0.0
        self.cost = {"step": 0.0, "steps": 0, "render": 0.0, "renders": 0}  # wall seconds, this window

    # -- logging -------------------------------------------------------------------------
    def log(self, text, level="info"):
        line = f"[fw_sim t={self.t_ns / 1e9:.3f}s k={self.k} epoch={self.epoch}] {text}"
        print(line, flush=True)
        self.control.broadcast({"event": "log", "level": level, "text": line})

    # -- protocol ------------------------------------------------------------------------
    def publish_world(self):
        msg = self.protocol.world_message(self.args.name, self.mode, self.dt, self.epoch, self.instances)
        self.ros.publish_world(msg)
        self.control.broadcast({"event": "world", "world": msg})

    def on_hello(self, text):
        m, why = self.protocol.parse(text)
        if m is None:
            self.log(f"hello: {why}", "warn")
            return
        self.log(f"{m.get('op')} from {m.get('launch')}/{m.get('box')} ({m.get('node')})")

    # -- control channel -----------------------------------------------------------------
    def status(self):
        return {"mode": self.mode, "name": self.args.name, "paused": self.paused, "k": self.k,
                "t_ns": self.t_ns, "epoch": self.epoch, "physics_dt": self.dt,
                "render_dt": (self.render_every or 0) * self.dt, "rtf_target": self.args.rtf, "rtf": round(self.rtf, 3),
                "step_ms": round(getattr(self, "step_ms", 0.0), 3), "render_ms": round(getattr(self, "render_ms", 0.0), 2),
                "instances": self.instances}

    def handle(self, req):
        cmd = req.get("cmd")
        if cmd == "status":
            return self.status()
        if cmd == "pause":
            self.paused = True
            self.log("paused")
            return self.status()
        if cmd == "resume":
            self.paused = False
            self.log("resumed")
            return self.status()
        if cmd == "quit":
            self.quit = True
            return {}
        raise ValueError(f"unknown command {cmd!r}")

    # -- stepping ------------------------------------------------------------------------
    def physics_step(self):
        t0 = time.perf_counter()
        self.sim.step()  # exactly one physics_dt
        t1 = time.perf_counter()
        self.k += 1
        self.t_ns += self.dt_ns
        self.ros.publish_clock(self.t_ns)
        self.cost["step"] += t1 - t0
        self.cost["steps"] += 1
        if self.render_every and self.k % self.render_every == 0:
            self.rendering.render()
            self.cost["render"] += time.perf_counter() - t1
            self.cost["renders"] += 1

    def measure(self, now):
        start, k0 = self.rate_window
        if now - start >= 1.0:
            self.rtf = (self.k - k0) * self.dt / (now - start)
            self.rate_window = (now, self.k)
            c = self.cost
            self.step_ms = 1e3 * c["step"] / c["steps"] if c["steps"] else 0.0
            self.render_ms = 1e3 * c["render"] / c["renders"] if c["renders"] else 0.0
            self.cost = {"step": 0.0, "steps": 0, "render": 0.0, "renders": 0}
            self.control.broadcast({"event": "tick", "k": self.k, "t_ns": self.t_ns, "rtf": round(self.rtf, 3),
                                    "paused": self.paused, "step_ms": round(self.step_ms, 3),
                                    "render_ms": round(self.render_ms, 2)})

    def run(self):
        self.publish_world()
        self.ros.publish_clock(self.t_ns)
        self.log(f"world '{self.args.name}' up: {self.mode}, dt {self.dt * 1e3:g} ms, "
                 f"render {f'every {self.render_every} steps' if self.render_every else 'on demand'}, rtf {self.args.rtf or 'max'}")
        next_wall = time.monotonic()
        while self.app.is_running() and not self.quit:
            # once per physics step: ROS callbacks (commands apply at the next step) and the
            # extension's requests; between steps the thread sleeps instead of polling
            self.ros.spin_once()
            self.control.poll(self.handle)
            now = time.monotonic()
            self.measure(now)
            if self.paused:
                next_wall = now
                # no app.update(): it is a whole Kit frame (slow), and with the timeline playing Kit
                # would advance the physics by wall-clock time, so the pause would not be one
                time.sleep(0.005)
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
    finally:
        server.close()
        app.close()


if __name__ == "__main__":
    main()
