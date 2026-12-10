#!/usr/bin/env bash
# A lidar scan's cost (status lidar_ms: the rays cast on the GPU and the robots' meshes moved, wall ms) and the
# messages' (publish_ms a step) for lidars of 1 x 360, 16 x 360 and 32 x 1024 rays and for 8 robots with 16 x 360,
# in a test world of its own (tests/test_world.sh) with a robots root of this script's own: the example rover with only
# that lidar, base_twist and truth, and a wall 2.9 m ahead.
#
#   tests/bench_lidar.sh
set -euo pipefail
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
# the world it opens with: N of robot $1 side by side, 1 m apart, and the objects $3 (JSON), as the extension sends a
# world.yaml (fw_world.main's FW_SIM_WORLD)
world_json() {
  python3 -c 'import json, sys
robot, n, objects = sys.argv[1], int(sys.argv[2]), json.loads(sys.argv[3])
print(json.dumps({"fw_world": 1, "name": "fw_sim_test", "objects": objects,
                  "robots": {f"r{i}": {"robot_yaml": f"/robots/{robot}/robot.yaml", "position": [0, i - 1, 0]} for i in range(1, n + 1)}}))' "$1" "$2" "${3:-{\}}"
}
run() {  # robot count
  world_json "$1" "$2" '{"wall": {"box": [0.2, 20, 2], "position": [3.0, 0, 1]}}' > "$ROOT/world.json"
  FW_SIM_TEST_ROBOTS="$ROOT" FW_SIM_TEST_WORLD="$ROOT/world.json" "$HERE/test_world.sh" start >/dev/null
  sleep 4
  v=$(for _ in 1 2 3 4 5; do ctl status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["lidar_ms"], d["rtf"], d["publish_ms"])'; sleep 1; done)
  echo "$v" | awk -v r=$1 -v n=$2 '{l+=$1; f+=$2; p+=$3; k++} END {printf "%-4s x %d: one scan %.3f ms, publish %.3f ms a step, rtf %.2f\n", r, n, l/k, p/k, f/k}'
}
run l1 1; run l16 1; run l32 1; run l16 8
