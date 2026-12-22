#!/usr/bin/env python3
"""Multi-camera Isaac Sim benchmark (isolated test container `fw_sim_test`, port 47812).

Measures camera rendering, annotator/CPU processing, GPU/VRAM/CPU usage, and optional
CameraView / Spectator RTSP streaming or live ROS 2 subscriber delivery across scenarios:

  - rgb1_640      : 1x 640x480 RGB @ 20 Hz (baseline, --rtf 0)
  - rgbd1_480     : 1x D455 RGB + Depth on same cam_link @ 20 Hz + depth noise (--rtf 0)
  - rgbd1_view    : 1x D455 RGB-D @ 20 Hz + open CameraView RTSP on rgb & depth (--rtf 0)
  - mixed_rate    : 1x 30 Hz + 3x 5 Hz 640x480 RGB on distinct links (--rtf 0)
  - cam_plus_view : 2x 20 Hz 640x480 RGB + open 960x540 Spectator view (--rtf 1)
  - rgb4_640      : 4x 640x480 RGB @ 20 Hz on distinct surround links (--rtf 0)
  - rgb8_640      : 8x 640x480 RGB @ 20 Hz on distinct surround links (--rtf 0)
  - rgb4_720      : 4x 1280x720 RGB @ 20 Hz on distinct surround links (--rtf 0)
  - rgb4_720_sub  : 4x 1280x720 RGB @ 20 Hz WITH live ROS 2 subscriber (--rtf 0)
  - rgb8_720      : 8x 1280x720 RGB @ 20 Hz on distinct surround links (--rtf 0)
  - rgb16_640     : 16x 640x480 RGB @ 20 Hz on distinct surround links (--rtf 0)

Usage:
  tests/bench_cameras.sh [scenario ...]
  python3 tests/bench_cameras.py [--seconds 8] [--warmup 3] [--rtf N] [--json out.json] [scenario ...]
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
TEST_WORLD = HERE / "test_world.sh"
WORLD_CTL = HERE / "world_ctl.py"
RTSP_CLIENT = HERE / "rtsp_client.py"
ROVER_DIR = REPO / "examples" / "rover"
CONTAINER = "fw_sim_test"
PORT = 47812
DOMAIN = int(os.environ.get("FW_SIM_TEST_DOMAIN", "78"))

DEFAULT_SCENARIOS = [
    "rgb1_640",
    "rgbd1_480",
    "rgbd1_view",
    "mixed_rate",
    "cam_plus_view",
    "rgb4_640",
    "rgb8_640",
    "rgb4_720",
    "rgb4_720_sub",
    "rgb8_720",
]

ALL_SCENARIOS = [*DEFAULT_SCENARIOS, "rgb16_640"]


def build_surround_urdf(base_urdf: str, n_cams: int) -> str:
    """Append `cam_0_link .. cam_{n-1}_link` around `base_link` so every camera has its own frame & viewpoint."""
    extra = []
    for i in range(n_cams):
        yaw = 2.0 * math.pi * i / max(1, n_cams)
        x = 0.22 * math.cos(yaw)
        y = 0.22 * math.sin(yaw)
        extra.append(
            f'  <link name="cam_{i}_link"><inertial><mass value="0.01"/>'
            f'<inertia ixx="1e-6" iyy="1e-6" izz="1e-6" ixy="0" ixz="0" iyz="0"/></inertial></link>\n'
            f'  <joint name="cam_{i}_joint" type="fixed"><parent link="base_link"/>'
            f'<child link="cam_{i}_link"/><origin xyz="{x:.4f} {y:.4f} 0.18" rpy="0 0 {yaw:.5f}"/></joint>'
        )
    return base_urdf.replace("</robot>", "\n".join(extra) + "\n</robot>")


def scene_objects() -> dict[str, Any]:
    """Ring of static colored boxes around the origin so every surround camera ray-traces real geometry."""
    objs: dict[str, Any] = {}
    colors = [
        [0.75, 0.25, 0.2],
        [0.2, 0.65, 0.3],
        [0.2, 0.4, 0.8],
        [0.8, 0.7, 0.2],
        [0.65, 0.3, 0.7],
        [0.25, 0.7, 0.7],
    ]
    for i in range(12):
        ang = 2.0 * math.pi * i / 12
        r = 3.2 if i % 2 == 0 else 4.8
        objs[f"pillar_{i}"] = {
            "box": [0.5, 0.8, 1.8],
            "position": [round(r * math.cos(ang), 3), round(r * math.sin(ang), 3), 0.9],
            "yaw": round(math.degrees(ang), 1),
            "color": colors[i % len(colors)],
        }
    return objs


def make_scenario(name: str) -> dict[str, Any]:
    """Return scenario definition: robot sensors, default rtf, open views, and ROS subscriber topics."""
    if name == "rgb1_640":
        return {
            "sensors": {"cam0": {"kind": "camera", "frame": "cam_0_link", "rate": 20, "width": 640, "height": 480}},
            "rtf": 0.0,
            "views": [],
            "sub_topics": [],
            "n_links": 1,
        }
    if name == "rgbd1_480":
        return {
            "sensors": {
                "rgb": {"kind": "camera", "frame": "cam_link", "rate": 20, "preset": "d455"},
                "depth": {
                    "kind": "depth",
                    "frame": "cam_link",
                    "rate": 20,
                    "preset": "d455",
                    "range_max": 8.0,
                    "noise": {"range": 0.005, "range_scale": 0.004, "dropout": 0.02},
                },
            },
            "rtf": 0.0,
            "views": [],
            "sub_topics": [],
            "n_links": 0,
        }
    if name == "rgbd1_view":
        spec = make_scenario("rgbd1_480")
        spec["views"] = [{"name": "r1/rgb"}, {"name": "r1/depth"}]
        return spec
    if name == "mixed_rate":
        return {
            "sensors": {
                "fast": {"kind": "camera", "frame": "cam_0_link", "rate": 30, "width": 640, "height": 480},
                "slow1": {"kind": "camera", "frame": "cam_1_link", "rate": 5, "width": 640, "height": 480},
                "slow2": {"kind": "camera", "frame": "cam_2_link", "rate": 5, "width": 640, "height": 480},
                "slow3": {"kind": "camera", "frame": "cam_3_link", "rate": 5, "width": 640, "height": 480},
            },
            "rtf": 0.0,
            "views": [],
            "sub_topics": [],
            "n_links": 4,
        }
    if name == "cam_plus_view":
        return {
            "sensors": {
                "cam0": {"kind": "camera", "frame": "cam_0_link", "rate": 20, "width": 640, "height": 480},
                "cam1": {"kind": "camera", "frame": "cam_1_link", "rate": 20, "width": 640, "height": 480},
            },
            "rtf": 1.0,
            "views": [{"name": "overview", "width": 960, "height": 540}],
            "sub_topics": [],
            "n_links": 2,
        }
    if name in ("rgb4_640", "rgb8_640", "rgb16_640"):
        n = int(name.split("_")[0].removeprefix("rgb"))
        return {
            "sensors": {
                f"cam{i}": {"kind": "camera", "frame": f"cam_{i}_link", "rate": 20, "width": 640, "height": 480}
                for i in range(n)
            },
            "rtf": 0.0,
            "views": [],
            "sub_topics": [],
            "n_links": n,
        }
    if name in ("rgb4_720", "rgb4_720_sub", "rgb8_720"):
        parts = name.split("_")
        n = int(parts[0].removeprefix("rgb"))
        with_sub = name.endswith("_sub")
        return {
            "sensors": {
                f"cam{i}": {"kind": "camera", "frame": f"cam_{i}_link", "rate": 20, "width": 1280, "height": 720}
                for i in range(n)
            },
            "rtf": 0.0,
            "views": [],
            "sub_topics": [f"/r1/cam{i}" for i in range(n)] if with_sub else [],
            "n_links": n,
        }
    raise ValueError(f"unknown scenario {name!r}; choose from: {', '.join(ALL_SCENARIOS)}")


def write_robot_yaml(path: Path, name: str, sensors: dict[str, Any]) -> None:
    """Serialize minimal robot.yaml (only cameras, no truth/joints/actuators so publish_ms reflects cameras)."""
    lines = [
        "fw_robot: 1",
        f"name: {name}",
        "model: urdf/rover.urdf",
        "sensors:",
    ]
    for sname, entry in sensors.items():
        lines.append(f"  {sname}: {json.dumps(entry)}")
    lines.append("truth: []")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def ctl(*args: str) -> dict[str, Any]:
    out = subprocess.check_output([sys.executable, str(WORLD_CTL), "--port", str(PORT), *args], text=True)
    return json.loads(out)


def container_pids() -> set[int]:
    """Host PIDs belonging to `fw_sim_test`."""
    try:
        out = subprocess.check_output(["docker", "top", CONTAINER, "-eo", "pid"], text=True, stderr=subprocess.DEVNULL)
    except subprocess.CalledProcessError:
        return set()
    pids: set[int] = set()
    for line in out.splitlines()[1:]:
        s = line.strip()
        if s.isdigit():
            pids.add(int(s))
    return pids


def sample_gpu(pids: set[int]) -> tuple[float, int]:
    """Return `(gpu_util_pct, container_vram_mib)`."""
    util = 0.0
    try:
        u = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"], text=True
        ).strip()
        if u:
            util = float(u.splitlines()[0].strip())
    except Exception:
        pass
    vram = 0
    try:
        rows = subprocess.check_output(
            ["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"], text=True
        ).splitlines()
        for row in rows:
            parts = [x.strip() for x in row.split(",")]
            if len(parts) == 2 and parts[0].isdigit() and int(parts[0]) in pids and parts[1].isdigit():
                vram += int(parts[1])
    except Exception:
        pass
    return util, vram


def container_cpu_pct() -> float:
    try:
        out = subprocess.check_output(
            ["docker", "stats", "--no-stream", "--format", "{{.CPUPerc}}", CONTAINER], text=True
        ).strip()
        return float(out.rstrip("%"))
    except Exception:
        return 0.0


def collect_ticks(seconds: float) -> list[dict[str, Any]]:
    """Read `tick` events from the world control channel over `seconds`."""
    sock = socket.create_connection(("127.0.0.1", PORT), timeout=seconds + 5)
    buf = b""
    ticks: list[dict[str, Any]] = []
    end = time.monotonic() + seconds
    try:
        while time.monotonic() < end:
            sock.settimeout(max(0.1, end - time.monotonic()))
            try:
                chunk = sock.recv(65536)
            except TimeoutError:
                break
            if not chunk:
                break
            buf += chunk
            *lines, buf = buf.split(b"\n")
            for raw in lines:
                if not raw:
                    continue
                msg = json.loads(raw)
                if msg.get("event") == "tick":
                    ticks.append(msg)
    finally:
        sock.close()
    return ticks


def percentile(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = (len(s) - 1) * p / 100.0
    lo, hi = int(math.floor(idx)), int(math.ceil(idx))
    if lo == hi:
        return s[lo]
    return s[lo] + (s[hi] - s[lo]) * (idx - lo)


def start_ros_subscriber(topics: list[str], seconds: float, out_file: Path) -> subprocess.Popen[str]:
    """Launch a ROS 2 subscriber inside `ros:humble-ros-base` measuring delivered Hz, MB/s, and interval percentiles."""
    script_path = out_file.parent / "sub.py"
    script_path.write_text(
        f"""import json, math, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
from sensor_msgs.msg import Image

topics = {json.dumps(topics)}
rclpy.init()
node = rclpy.create_node("bench_cam_sub")
qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.VOLATILE)
times = {{t: [] for t in topics}}
total_bytes = [0]

def make_cb(topic):
    def cb(msg):
        times[topic].append(time.monotonic())
        total_bytes[0] += len(msg.data)
    return cb

for t in topics:
    node.create_subscription(Image, t, make_cb(t), qos)

t0 = time.monotonic()
end = t0 + {seconds:.3f}
while time.monotonic() < end:
    rclpy.spin_once(node, timeout_sec=0.005)
elapsed = max(1e-6, time.monotonic() - t0)

intervals_ms = []
counts = []
for t in topics:
    ts = times[t]
    counts.append(len(ts))
    for a, b in zip(ts, ts[1:]):
        intervals_ms.append((b - a) * 1e3)

def pct(v, p):
    if not v:
        return 0.0
    s = sorted(v)
    i = (len(s) - 1) * p / 100.0
    lo, hi = int(math.floor(i)), int(math.ceil(i))
    return s[lo] if lo == hi else s[lo] + (s[hi] - s[lo]) * (i - lo)

res = {{
    "frames": sum(counts),
    "per_cam_hz": round((sum(counts) / max(1, len(topics))) / elapsed, 2),
    "mb_s": round(total_bytes[0] / 1e6 / elapsed, 1),
    "p50_ms": round(pct(intervals_ms, 50), 2),
    "p95_ms": round(pct(intervals_ms, 95), 2),
    "p99_ms": round(pct(intervals_ms, 99), 2),
}}
with open("/out/sub.json", "w") as f:
    json.dump(res, f)
node.destroy_node()
rclpy.try_shutdown()
""",
        encoding="utf-8",
    )
    return subprocess.Popen(
        [
            "docker",
            "run",
            "--rm",
            "--network",
            "host",
            "-e",
            f"ROS_DOMAIN_ID={DOMAIN}",
            "-v",
            f"{out_file.parent}:/out:rw",
            "ros:humble-ros-base",
            "bash",
            "-c",
            "source /opt/ros/humble/setup.bash && python3 /out/sub.py",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def run_scenario(
    name: str,
    *,
    seconds: float,
    warmup: float,
    rtf_override: float | None,
) -> dict[str, Any]:
    spec = make_scenario(name)
    rtf_target = spec["rtf"] if rtf_override is None else rtf_override
    tmp = Path(tempfile.mkdtemp(prefix=f"fw-sim-cambench-{name}-"))
    os.chmod(tmp, 0o755)
    view_procs: list[subprocess.Popen[Any]] = []
    sub_proc: subprocess.Popen[str] | None = None
    try:
        robot_dir = tmp / "cam_bot"
        shutil.copytree(ROVER_DIR, robot_dir)
        if spec["n_links"] > 0:
            urdf_path = robot_dir / "urdf" / "rover.urdf"
            urdf_path.write_text(
                build_surround_urdf(urdf_path.read_text(encoding="utf-8"), spec["n_links"]), encoding="utf-8"
            )
        write_robot_yaml(robot_dir / "robot.yaml", "cam_bot", spec["sensors"])

        world_doc = {
            "fw_world": 1,
            "name": "fw_sim_test",
            "objects": scene_objects(),
            "robots": {"r1": {"robot_yaml": "/robots/cam_bot/robot.yaml", "position": [0.0, 0.0, 0.0], "yaw": 0.0}},
            "views": {"overview": {"position": [-4.0, -3.5, 2.8], "look_at": [0.0, 0.0, 0.5], "fov": 70.0}},
        }
        world_json = tmp / "world.json"
        world_json.write_text(json.dumps(world_doc), encoding="utf-8")
        subprocess.check_call(["chmod", "-R", "o+rX", str(tmp)])

        env = os.environ.copy()
        env["FW_SIM_TEST_ROBOTS"] = str(tmp)
        env["FW_SIM_TEST_WORLD"] = str(world_json)
        env["FW_SIM_TEST_DOMAIN"] = str(DOMAIN)
        subprocess.check_call([str(TEST_WORLD), "start", "--rtf", str(rtf_target)], env=env, stdout=subprocess.DEVNULL)

        for v in spec["views"]:
            args = ["open_view", f"name={v['name']}"]
            if "width" in v:
                args += [f"width={v['width']}", f"height={v['height']}"]
            reply = ctl(*args)
            url = reply["url"]
            view_procs.append(
                subprocess.Popen(
                    [sys.executable, str(RTSP_CLIENT), url, "--seconds", str(int(warmup + seconds + 15))],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            )

        time.sleep(warmup)

        sub_out = tmp / "sub_out"
        sub_out.mkdir(mode=0o777)
        if spec["sub_topics"]:
            sub_proc = start_ros_subscriber(spec["sub_topics"], seconds + 1.5, sub_out / "sub.json")
            time.sleep(1.5)  # allow DDS discovery before sampling window

        pids = container_pids()
        gpu_utils: list[float] = []
        vrams: list[int] = []
        statuses: list[dict[str, Any]] = []
        stop_ev = threading.Event()

        def sampler() -> None:
            while not stop_ev.is_set():
                u, m = sample_gpu(pids)
                gpu_utils.append(u)
                vrams.append(m)
                with contextlib.suppress(Exception):
                    statuses.append(ctl("status"))
                stop_ev.wait(0.5)

        t_sampler = threading.Thread(target=sampler, daemon=True)
        t_sampler.start()
        ticks = collect_ticks(seconds)
        stop_ev.set()
        t_sampler.join(timeout=2.0)
        cpu = container_cpu_pct()

        sub_res: dict[str, Any] | None = None
        if sub_proc is not None:
            sub_proc.wait(timeout=15)
            p = sub_out / "sub.json"
            if p.exists():
                sub_res = json.loads(p.read_text(encoding="utf-8"))

        if not statuses:
            statuses = [ctl("status")]

        mean = lambda key: sum(float(s[key]) for s in statuses) / len(statuses)  # noqa: E731
        rtf = mean("rtf")
        dt = float(statuses[-1]["physics_dt"])
        step_ms = mean("step_ms")
        render_ms = mean("render_ms")
        renders_s = mean("renders_per_s")
        pub_ms_step = mean("publish_ms")
        # Convert per-step metrics to per-render-cycle ms (steps/s = rtf / dt).
        steps_s = rtf / dt if dt > 0 else 0.0
        pub_ms_render = (pub_ms_step * steps_s / renders_s) if renders_s > 0 else 0.0
        phys_ms_render = (step_ms * steps_s / renders_s) if renders_s > 0 else 0.0
        eff_ms_render = (1000.0 / renders_s) if renders_s > 0 else 0.0

        tick_render_ms = [float(t["render_ms"]) for t in ticks if t.get("render_ms")]
        view_fps_list = [float(s.get("view_fps", 0.0)) for s in statuses]
        open_views_summary: dict[str, dict[str, Any]] = {}
        if ticks and ticks[-1].get("views"):
            for vn in ticks[-1]["views"]:
                fps_vals = [float(t["views"][vn]["fps"]) for t in ticks if vn in (t.get("views") or {})]
                drop_sum = sum(int(t["views"][vn]["dropped"]) for t in ticks if vn in (t.get("views") or {}))
                open_views_summary[vn] = {
                    "fps": round(sum(fps_vals) / max(1, len(fps_vals)), 1),
                    "dropped": drop_sum,
                }

        return {
            "scenario": name,
            "rtf_target": rtf_target,
            "n_sensors": len(spec["sensors"]),
            "rtf": round(rtf, 3),
            "renders_s": round(renders_s, 1),
            "eff_ms_render": round(eff_ms_render, 2),
            "phys_ms_render": round(phys_ms_render, 2),
            "render_ms": round(render_ms, 2),
            "render_p95_ms": round(percentile(tick_render_ms, 95), 2),
            "pub_ms_render": round(pub_ms_render, 2),
            "pub_ms_step": round(pub_ms_step, 3),
            "step_ms": round(step_ms, 3),
            "gpu_pct": round(sum(gpu_utils) / max(1, len(gpu_utils)), 1),
            "vram_mib": max(vrams) if vrams else 0,
            "cpu_pct": round(cpu, 0),
            "view_fps": round(sum(view_fps_list) / max(1, len(view_fps_list)), 1) if spec["views"] else None,
            "views": open_views_summary,
            "sub": sub_res,
        }
    finally:
        for vp in view_procs:
            vp.terminate()
        for vp in view_procs:
            try:
                vp.wait(timeout=3)
            except Exception:
                vp.kill()
        if sub_proc is not None and sub_proc.poll() is None:
            sub_proc.terminate()
        subprocess.run([str(TEST_WORLD), "stop"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        shutil.rmtree(tmp, ignore_errors=True)


def print_header() -> None:
    print(
        f"{'scenario':<15} {'rtf':>6} {'rnd/s':>6} {'eff_ms':>7} {'phys':>6} {'rnd_ms':>7} "
        f"{'pub/rnd':>8} {'gpu%':>5} {'vram':>6} {'cpu%':>5}  extra"
    )
    print("-" * 105)


def print_row(r: dict[str, Any]) -> None:
    extra_parts: list[str] = []
    if r["views"]:
        vs = ", ".join(f"{k}={v['fps']}fps(drop={v['dropped']})" for k, v in sorted(r["views"].items()))
        extra_parts.append(f"views[{vs}]")
    if r["sub"]:
        s = r["sub"]
        extra_parts.append(
            f"ros[{s['per_cam_hz']}Hz/cam, {s['mb_s']}MB/s, p50/p95/p99={s['p50_ms']}/{s['p95_ms']}/{s['p99_ms']}ms]"
        )
    print(
        f"{r['scenario']:<15} {r['rtf']:6.3f} {r['renders_s']:6.1f} {r['eff_ms_render']:7.2f} "
        f"{r['phys_ms_render']:6.2f} {r['render_ms']:7.2f} {r['pub_ms_render']:8.2f} {r['gpu_pct']:5.1f} "
        f"{r['vram_mib']:6d} {r['cpu_pct']:5.0f}  {' '.join(extra_parts)}"
    )


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Benchmark Isaac Sim multi-camera rendering & publishing pipeline.")
    p.add_argument(
        "scenarios", nargs="*", help=f"Scenarios to run (default: {' '.join(DEFAULT_SCENARIOS)}; 'all' for all)"
    )
    p.add_argument("--seconds", type=float, default=8.0, help="Sampling duration per scenario in seconds (default 8)")
    p.add_argument("--warmup", type=float, default=3.0, help="Warmup seconds before sampling (default 3)")
    p.add_argument("--rtf", type=float, default=None, help="Override --rtf for all scenarios (default: per-scenario)")
    p.add_argument("--json", dest="json_out", default=None, help="Write raw JSON results to this file")
    args = p.parse_args(argv)

    if not args.scenarios:
        scenarios = DEFAULT_SCENARIOS
    elif args.scenarios == ["all"]:
        scenarios = ALL_SCENARIOS
    else:
        scenarios = args.scenarios

    results: list[dict[str, Any]] = []
    print_header()
    for name in scenarios:
        res = run_scenario(name, seconds=args.seconds, warmup=args.warmup, rtf_override=args.rtf)
        results.append(res)
        print_row(res)
        sys.stdout.flush()

    if args.json_out:
        Path(args.json_out).write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
