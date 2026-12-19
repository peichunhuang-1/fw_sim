#!/usr/bin/env bash
# Benchmark Isaac Sim camera rendering, annotator/CPU copy + depth noise, CameraView/Spectator RTSP,
# and ROS 2 image publishing across single/RGB-D/mixed-rate/multi-camera/HD scenarios.
#
#   tests/bench_cameras.sh [scenario ...]
#   tests/bench_cameras.sh --seconds 10 all
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
exec python3 "$HERE/bench_cameras.py" "$@"
