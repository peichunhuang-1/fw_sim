#!/usr/bin/env python3
"""What a whole world costs and how evenly it steps, on MuJoCo, Genesis or the mock: each is started in this Python as
the extension starts one, run for a few seconds and ended. (A world on Isaac: bench_world.py, next to a running one.)

    python tests/bench_backends.py [scenario ...]                     a table
    python tests/bench_backends.py -o new.json                        kept, to be compared:
    python tests/bench_backends.py -o old.json --tree <another checkout>
    python -m pyperf compare_to old.json new.json --table

What is measured, over --seconds of each run (lower is better throughout):

    start      from the process's start to its first step
    ram        resident and swapped out, at the end
    cpu        processor time in a second
    step       wall time of a step: as fast as it can (rtf 0), or in lockstep with a box that answers at once
    late       realtime: how far behind its due time a step starts: the median, 99 of 100, the latest
    heard      the same of /clock as a subscriber in another process gets it (ROS 2 only)
    frame      between two frames of a view that somebody watches

Without ROS 2 the messages are made (tests/ros_stubs.py) and go nowhere; lockstep and what is heard need it:
tests/bench_backends.sh runs this in the image that has it.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib
import importlib.util
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
ROVER = REPO / "examples" / "rover"
WARM_UP_S = 1.0
HAS_ROS = importlib.util.find_spec("rclpy") is not None
UNITS = {"ram": "byte"}  # the others are seconds
CYCLE_HZ = 50  # of the box in lockstep, which has nothing to do in between

CAMERAS = {
    "rgb": {"kind": "camera", "frame": "cam_link", "rate": 30, "width": 640, "height": 480},
    "depth": {"kind": "depth", "frame": "cam_link", "rate": 30, "width": 640, "height": 480},
}


@dataclass(frozen=True)
class Scenario:
    what: str
    robots: int = 1
    cameras: bool = False  # each robot's: 640x480 colour and depth, 30 a second
    view: bool = False  # somebody watches one that follows the first robot, 960x540
    rtf: float = 1.0
    lockstep: bool = False
    policy: bool = False  # the robots feel at the rate of the box's cycle, and nothing in between
    crowded: bool = False
    doors: int = 0


SCENARIOS = {
    "empty": Scenario("nothing in it, realtime", robots=0),
    "rover": Scenario("the example rover, realtime"),
    "cameras": Scenario("the rover with 640x480 colour and depth at 30 Hz, realtime", cameras=True),
    "view": Scenario("the rover and a view that somebody watches, realtime", view=True),
    "crowded": Scenario("the rover on 4 processors that 8 busy processes keep full, realtime", crowded=True),
    "fast": Scenario("the rover, as fast as it goes", rtf=0),
    "fleet": Scenario("8 rovers, as fast as they go", robots=8, rtf=0),
    "doors": Scenario("the rover among 20 doors that turn on hinges, as fast as it goes", rtf=0, doors=20),
    "lockstep": Scenario("the rover in lockstep with a box that answers each step at once", lockstep=True),
    "policy": Scenario("the same with sensors at 50 Hz, as a learned policy is run", lockstep=True, policy=True),
}


def world_of(s: Scenario, folder: Path) -> dict[str, Any]:
    robot = ROVER / "robot.yaml"
    if s.cameras or s.policy:
        import yaml

        entry = yaml.safe_load(robot.read_text())
        if s.cameras:
            entry["sensors"] = {**{k: v for k, v in entry["sensors"].items() if v["kind"] != "camera"}, **CAMERAS}
        else:
            felt = {k: v for k, v in entry["sensors"].items() if v["kind"] not in ("camera", "lidar")}
            entry["sensors"] = {k: {**v, "rate": CYCLE_HZ} for k, v in felt.items()}
        with contextlib.suppress(FileExistsError):
            (folder / "urdf").symlink_to(ROVER / "urdf")
        robot = folder / "robot.yaml"
        robot.write_text(yaml.safe_dump(entry))
    boxes = {f"box{i}": {"box": [0.4, 0.4, 1], "position": [3, i - 4, 0.5]} for i in range(8 * bool(s.robots))}
    leaf = {"box": [1, 0.04, 2], "position": [0.5, 0, 1], "mass": 10, "joint": {"type": "hinge", "at": [-0.5, 0, 0]}}
    door = {"frame": {"box": [0.1, 0.1, 2], "position": [-0.05, 0, 1]}, "leaf": leaf}
    doors = {f"door{i}": {"position": [2 * i - s.doors, 6, 0], "group": door} for i in range(s.doors)}
    return {
        "fw_world": 1,
        "name": "bench",
        "objects": {**boxes, **doors},
        "robots": {
            f"r{i + 1}": {"robot_yaml": str(robot), "position": [0, i - s.robots // 2, 0.1]} for i in range(s.robots)
        },
        "views": {"chase": {"follow": "r1", "offset": [-3, 0, 1.5]}} if s.view else {},
    }


# -- the world's process ---------------------------------------------------------------------------
def stand_in_for_rclpy() -> None:
    """An rclpy that nobody else is connected to, where there is none: what the world publishes is made and dropped."""
    sys.path.append(str(HERE))
    import ros_stubs

    ros_stubs.install()

    class Node:
        def create_publisher(self, *_: Any) -> Any:
            return SimpleNamespace(publish=lambda _m: None, get_subscription_count=lambda: 0)

        def create_subscription(self, msg_type: Any, *_: Any) -> Any:
            handle: Any = contextlib.nullcontext()
            handle.take_message = lambda *_: None
            return SimpleNamespace(handle=handle, msg_type=msg_type, raw=False, callback=None)

        def count_subscribers(self, _topic: str) -> int:
            return 0

        def get_node_names_and_namespaces(self) -> list[tuple[str, str]]:
            return []

        def __getattr__(self, name: str) -> Any:
            return lambda *_args: None  # destroy_...

    rclpy, qos, serialization = (ModuleType(name) for name in ("rclpy", "rclpy.qos", "rclpy.serialization"))
    rclpy.ok = lambda: True
    rclpy.create_node = lambda _name: Node()
    rclpy.spin_once = lambda _node, timeout_sec=None: time.sleep(timeout_sec) if timeout_sec else None
    rclpy.try_shutdown = lambda: None
    rclpy.qos = qos
    policy = SimpleNamespace(RELIABLE=1, VOLATILE=1, TRANSIENT_LOCAL=2, KEEP_LAST=1)
    qos.QoSProfile = SimpleNamespace
    qos.ReliabilityPolicy = qos.DurabilityPolicy = qos.HistoryPolicy = policy
    serialization.serialize_message = ros_stubs.serialize
    sys.modules.update({m.__name__: m for m in (rclpy, qos, serialization)})


def run_world(steps_file: str, argv: list[str]) -> None:
    """fw_world's own main, which notes when each step of the physics starts."""
    if not HAS_ROS:
        stand_in_for_rclpy()
    module = importlib.import_module(f"fw_world.backends.{argv[argv.index('--backend') + 1]}.backend")
    backend: Any = next(c for c in vars(module).values() if isinstance(c, type) and c.__module__ == module.__name__
                        and callable(getattr(c, "step", None)))  # fmt: skip
    step, starts = backend.step, []

    def noted(self: Any, dt: float) -> None:
        starts.append(time.monotonic_ns())
        step(self, dt)

    backend.step = noted
    main = importlib.import_module("fw_world.__main__").main
    try:
        main(argv)
    finally:
        np.save(steps_file, np.array(starts, dtype=np.int64))


# -- those around it -------------------------------------------------------------------------------
def run_client(kind: str, out: str) -> None:
    """A process beside the world, until it is told to stop: `heard` notes when each /clock comes, `lockstep` is a box
    that has nothing to compute."""
    import rclpy
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
    from rosgraph_msgs.msg import Clock
    from std_msgs.msg import String

    rclpy.init()
    node = rclpy.create_node("bench")
    heard: list[tuple[int, int]] = []
    if kind == "heard":
        node.create_subscription(
            Clock, "/clock", lambda m: heard.append((time.monotonic_ns(), m.clock.sec * 10**9 + m.clock.nanosec)), 10
        )
    else:
        volatile = QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE)
        latched = QoSProfile(
            depth=100, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL
        )
        me = {"proto": 1, "launch": "bench", "box": "ctl"}
        hello, done = (
            node.create_publisher(String, f"/fw_sim/{t}", q) for t, q in (("hello", latched), ("done", volatile))
        )
        status = node.create_publisher(String, "/fw_sim/status", volatile)

        def say(pub: Any, **fields: Any) -> None:
            pub.publish(String(data=json.dumps({**me, **fields})))

        began: dict[int, int] = {}  # by epoch: when its first step after 0 was, from which a box's cycles count

        def on_step(m: Any) -> None:
            at, cycle, after = json.loads(m.data), 10**9 // CYCLE_HZ, None
            if at["t_ns"]:
                start = began.setdefault(at["epoch"], at["t_ns"])
                after = start + ((at["t_ns"] - start) // cycle + 1) * cycle
            say(done, op="done", k=at["k"], epoch=at["epoch"], links={}, cmds={}, next_ns=after)

        def on_control(m: Any) -> None:
            told = json.loads(m.data)
            if told["op"] == "reset":
                say(status, op="ready", epoch=told["epoch"], cmds={})

        node.create_subscription(String, "/fw_sim/step", on_step, latched)
        node.create_subscription(String, "/fw_sim/control", on_control, volatile)
        say(hello, op="hello", boxes=["ctl"], ns="r1", mode="lockstep", ros_distro="humble", node="/bench")
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    while not stop.is_set():
        rclpy.spin_once(node, timeout_sec=0.1)
    np.save(out, np.array(heard, dtype=np.int64).reshape(-1, 2))


class Control:
    """The world's control channel (spec/control-protocol-v2.md)."""

    def __init__(self, port: int) -> None:
        self.file = socket.create_connection(("127.0.0.1", port), timeout=10).makefile("rw")

    def ask(self, cmd: str, **fields: Any) -> dict[str, Any]:
        self.file.write(json.dumps({"id": 1, "cmd": cmd, **fields}) + "\n")
        self.file.flush()
        while True:
            m = json.loads(self.file.readline())
            if m.get("id") == 1:
                if not m.get("ok", True):
                    raise RuntimeError(f"{cmd}: {m}")
                return m


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def ram(pid: int) -> int:
    lines = Path(f"/proc/{pid}/status").read_text().splitlines()
    return sum(int(x.split()[1]) * 1024 for x in lines if x.startswith(("VmRSS:", "VmSwap:")))


def cpu_s(pid: int) -> float:
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def watch(url: str) -> None:
    """Somebody who watches a view: reads what comes, as fast as it comes."""
    with contextlib.suppress(OSError), urllib.request.urlopen(url) as r:
        while r.read1(1 << 16):
            pass


@contextlib.contextmanager
def crowd(folder: Path, env: dict[str, str]) -> Iterator[dict[str, str]]:
    """Busy processes, two to a processor, and the environment of a process that is to share those processors."""
    cpus = sorted(os.sched_getaffinity(0))[-4:]
    there = {**env, "BENCH_CPUS": json.dumps(cpus)}
    with contextlib.ExitStack() as busy:
        for _ in range(2 * len(cpus)):
            busy.enter_context(process(["--busy"], there, folder / "busy.log"))
        yield there


def lateness(name: str, at: np.ndarray, due: np.ndarray) -> Iterator[tuple[str, float]]:
    """How late things due at `due` came `at` (ns), beside the most punctual of them."""
    late = (at - due) - (at - due).min()
    for q, of in ((50, "median"), (99, "99%"), (100, "latest")):
        yield f"{name} {of}", float(np.percentile(late, q)) / 1e9


@contextlib.contextmanager
def process(argv: list[str], env: dict[str, str], log: Path) -> Iterator[subprocess.Popen[bytes]]:
    with log.open("wb") as f:
        p = subprocess.Popen([sys.executable, __file__, *argv], env=env, stdout=f, stderr=subprocess.STDOUT)
    try:
        yield p
    finally:
        p.terminate()
        try:
            p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()


def measure(s: Scenario, backend: str, tree: Path, seconds: float) -> dict[str, float]:
    with tempfile.TemporaryDirectory(prefix="fw-sim-bench-") as tmp:
        folder = Path(tmp)
        port, steps_file, log = free_port(), folder / "steps.npy", folder / "world.log"
        env = {
            **os.environ,
            "PYTHONPATH": os.pathsep.join([str(tree / "world"), *filter(None, [os.environ.get("PYTHONPATH")])]),
            "FW_SIM_WORLD": json.dumps(world_of(s, folder)),
        }
        argv = ["--backend", backend, "--port", str(port), "--view-port", str(free_port()), "--rtf", f"{s.rtf:g}"]
        began = time.monotonic_ns()
        try:
            with (
                crowd(folder, env) if s.crowded else contextlib.nullcontext(env) as there,
                process(["--world", str(steps_file), *argv], there, log) as world,
                contextlib.ExitStack() as beside,
            ):
                world_control = None
                while world_control is None:
                    if world.poll() is not None:
                        raise RuntimeError("the world ended")
                    with contextlib.suppress(OSError):
                        world_control = Control(port)
                    time.sleep(0.02)
                if s.view:
                    url = world_control.ask("open_view", name="chase", width=960, height=540)["url"]
                    threading.Thread(target=watch, args=(url,), daemon=True).start()
                client = "lockstep" if s.lockstep else "heard" if s.rtf and HAS_ROS else None
                if client:
                    args = ["--client", client, str(folder / "heard.npy")]
                    beside.enter_context(process(args, env, folder / "client.log"))
                time.sleep(WARM_UP_S)

                def frames() -> int:
                    return world_control.ask("status")["open_views"]["chase"]["sent"] if s.view else 0

                sent, cpu, t0 = frames(), cpu_s(world.pid), time.monotonic_ns()
                time.sleep(seconds)
                sent, cpu, t1 = frames() - sent, cpu_s(world.pid) - cpu, time.monotonic_ns()
                used = ram(world.pid)
                world_control.ask("quit")
                world.wait(timeout=20)
            steps = np.load(steps_file)
            window = steps[(steps >= t0) & (steps < t1)]
            if len(window) < 2:
                raise RuntimeError("it did not step")
            out = {"start": (steps[0] - began) / 1e9, "ram": used, "cpu": cpu / ((t1 - t0) / 1e9)}
            if s.rtf == 0 or s.lockstep:
                out["step"] = (window[-1] - window[0]) / 1e9 / (len(window) - 1)
            else:
                dt = world_dt(tree)
                out.update(lateness("late", window, np.arange(len(window)) * dt))
                if client:
                    heard = np.load(folder / "heard.npy")
                    heard = heard[(heard[:, 0] >= t0) & (heard[:, 0] < t1)]
                    out.update(lateness("heard", heard[:, 0], heard[:, 1]))
            if s.view:
                out["frame"] = (t1 - t0) / 1e9 / max(sent, 1)
            return out
        except Exception:
            print(log.read_text(errors="replace")[-3000:], file=sys.stderr)
            raise


def world_dt(tree: Path) -> int:
    """A step's length (ns) in a world that does not say."""
    sys.path.insert(0, str(tree / "world"))
    from fw_world import protocol

    spec = {"fw_world": 1, "name": "bench"}
    try:
        from fw_world.world_schema import world_spec
    except ImportError:  # before it was a module of its own
        world_spec = protocol.world_spec
    return round(world_spec(spec)["physics_dt"] * 1e9)


def main() -> None:
    import pyperf

    listed = "\n".join(f"  {name:10}{s.what}" for name, s in SCENARIOS.items())
    p = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0], epilog=f"scenarios:\n{listed}",
                                formatter_class=argparse.RawDescriptionHelpFormatter)  # fmt: skip
    p.add_argument("scenarios", nargs="*", metavar="scenario", help="default: all that this Python can run")
    p.add_argument("--backend", default="mujoco", choices=["mujoco", "genesis", "mock"])
    p.add_argument("--seconds", type=float, default=3, help="how long each run is looked at (default %(default)s)")
    p.add_argument("--runs", type=int, default=3, help="of each scenario (default %(default)s)")
    p.add_argument("--tree", type=Path, default=REPO, help="the checkout whose world/ is measured (default: this one)")
    p.add_argument("-o", "--output", help="a file for pyperf")
    args = p.parse_args()
    names = args.scenarios or [n for n, s in SCENARIOS.items() if HAS_ROS or not s.lockstep]
    if unknown := set(names) - set(SCENARIOS):
        p.error(f"no scenario {', '.join(sorted(unknown))}")

    runs: dict[str, list[pyperf.Run]] = {}
    for n in range(args.runs):  # one after the other, not each three times: what else runs here hits them alike
        for name in names:
            for what, value in measure(SCENARIOS[name], args.backend, args.tree.resolve(), args.seconds).items():
                full = f"{args.backend} {name}: {what}"
                meta = {"name": full, "unit": UNITS.get(what, "second")}
                runs.setdefault(full, []).append(pyperf.Run([value], metadata=meta, collect_metadata=False))
        print(f"run {n + 1} of {args.runs} done", file=sys.stderr)
    suite = pyperf.BenchmarkSuite([pyperf.Benchmark(r) for r in runs.values()])
    for bench in suite:
        values = [bench.format_value(v) for v in sorted(bench.get_values())]
        print(f"{bench.get_name():38}{bench.format_value(bench.median()):>10}   ({values[0]} to {values[-1]})")
    if args.output:
        suite.dump(args.output, replace=True)


if __name__ == "__main__":
    if "BENCH_CPUS" in os.environ:
        os.sched_setaffinity(0, json.loads(os.environ["BENCH_CPUS"]))
    if sys.argv[1:2] == ["--busy"]:
        while True:
            pass
    elif sys.argv[1:2] == ["--world"]:
        run_world(sys.argv[2], sys.argv[3:])
    elif sys.argv[1:2] == ["--client"]:
        run_client(sys.argv[2], sys.argv[3])
    else:
        main()
