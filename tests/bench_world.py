#!/usr/bin/env python3
"""Measures a running world server: RAM, CPU, speed. Runs on the host, next to the container.

    python3 tests/bench_world.py [--seconds 20] [--port 47811]

RAM is resident plus swapped out (under memory pressure part of Isaac goes to swap, so the
resident size alone undercounts). CPU is the world process's average over the window, in % of
one core. Speed is the world's own report over the same window: RTF, mean physics step and mean
render (only when the world renders: start it with --render-dt).
"""

import argparse
import json
import os
import socket
import subprocess
import sys
import time


def world_pid():
    out = subprocess.run(
        ["pgrep", "-f", "python3 -m fw_world --backend"], capture_output=True, text=True, check=False
    ).stdout.split()
    pids = [int(p) for p in out if os.path.exists(f"/proc/{p}/status")]
    if not pids:
        sys.exit("no world server process on this machine")
    return max(pids, key=lambda p: mem(p)[0])  # the python, not python.sh


def mem(pid):
    rss = swap = 0
    with open(f"/proc/{pid}/status") as f:
        for line in f:
            if line.startswith("VmRSS:"):
                rss = int(line.split()[1]) * 1024
            elif line.startswith("VmSwap:"):
                swap = int(line.split()[1]) * 1024
    return rss, swap


def cpu_seconds(pid):
    with open(f"/proc/{pid}/stat") as f:
        fields = f.read().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")  # utime + stime


def gpu_mem(pid):
    out = subprocess.run(
        ["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout
    total = 0
    for line in out.splitlines():
        p, m = [x.strip() for x in line.split(",")]
        total += int(m) if int(p) == pid else 0
    return total


def ticks(port, seconds):
    s = socket.create_connection(("127.0.0.1", port), timeout=seconds + 5)
    buf, out, end = b"", [], time.monotonic() + seconds
    while time.monotonic() < end:
        s.settimeout(max(0.1, end - time.monotonic()))
        try:
            data = s.recv(65536)
        except socket.timeout:
            break
        buf += data
        *lines, buf = buf.split(b"\n")
        out += [m for m in map(json.loads, filter(None, lines)) if m.get("event") == "tick"]
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--seconds", type=float, default=20)
    p.add_argument("--port", type=int, default=47811)
    args = p.parse_args()
    pid = world_pid()
    c0, t0 = cpu_seconds(pid), time.monotonic()
    ts = ticks(args.port, args.seconds)
    cpu = 100 * (cpu_seconds(pid) - c0) / (time.monotonic() - t0)
    rss, swap = mem(pid)
    if not ts:
        sys.exit("no ticks from the world (is it stepping?)")

    def mean(k):
        return sum(t[k] for t in ts) / len(ts)

    renders = [t["render_ms"] for t in ts if t["render_ms"]]
    slow = min(ts, key=lambda t: t["rtf"])  # which second: a dip is told apart from a slow world by when it was
    print(
        f"RAM {(rss + swap) / 2**30:.2f} GiB (resident {rss / 2**30:.2f}, swap {swap / 2**30:.2f})  "
        f"GPU {gpu_mem(pid)} MiB  CPU {cpu:.0f}%"
    )
    print(
        f"RTF {mean('rtf'):.3f} (min {slow['rtf']:.3f}, at sim {slow.get('t_ns', 0) / 1e9:.1f} s, tick "
        f"{ts.index(slow) + 1} of {len(ts)})  step {mean('step_ms'):.3f} ms  "
        f"render {sum(renders) / len(renders) if renders else 0:.2f} ms  "
        f"latest step of a second {mean('late_ms'):.2f} ms late (most {max(t['late_ms'] for t in ts):.2f})  "
        f"({len(ts)} s sampled)"
    )


if __name__ == "__main__":
    main()
