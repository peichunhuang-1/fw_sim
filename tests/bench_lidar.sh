#!/bin/bash
# A lidar scan's cost (status lidar_ms: the rays cast on the GPU and the robots' meshes moved, wall ms) and the
# messages' (publish_ms a step) for lidars of 1 x 360, 16 x 360 and 32 x 1024 rays and for 8 robots with 16 x 360,
# in a test world of its own (tests/test_world.sh) with a robots root of this script's own: the example rover with only
# that lidar, base_twist and truth, and a wall 2.9 m ahead.
#
#   tests/bench_lidar.sh
set -eo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(mktemp -d /tmp/fw-sim-lidarbench-XXXXXX); chmod 755 "$ROOT"
mk() { cp -r "$HERE/../examples/rover" "$ROOT/$1"; cat > "$ROOT/$1/robot.yaml" <<YAML
fw_robot: 1
name: $1
model: urdf/rover.urdf
sensors:
  lidar: { kind: lidar, frame: lidar_link, rate: 10, $2 }
actuators:
  base: { kind: base_twist }
truth: [base_link]
YAML
}
mk l1 "samples: 360"
mk l16 "channels: 16, samples: 360"
mk l32 "channels: 32, samples: 1024"
chmod -R o+rX "$ROOT"
trap '"$HERE/test_world.sh" stop >/dev/null; rm -rf "$ROOT"' EXIT
ctl() { python3 "$HERE/world_ctl.py" --port 47812 "$@"; }
run() {  # robot count
  FW_SIM_TEST_ROBOTS="$ROOT" "$HERE/test_world.sh" start >/dev/null
  for i in $(seq 1 $2); do ctl add_instance robot_yaml=/robots/$1/robot.yaml ns=r$i "position=[0,$((i - 1)),0]" >/dev/null; done
  ctl add_box name=wall 'size=[0.2,20,2]' 'position=[3.0,0,1]' >/dev/null
  sleep 4
  v=$(for _ in 1 2 3 4 5; do ctl status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["lidar_ms"], d["rtf"], d["publish_ms"])'; sleep 1; done)
  echo "$v" | awk -v r=$1 -v n=$2 '{l+=$1; f+=$2; p+=$3; k++} END {printf "%-4s x %d: one scan %.3f ms, publish %.3f ms a step, rtf %.2f\n", r, n, l/k, p/k, f/k}'
}
run l1 1; run l16 1; run l32 1; run l16 8
