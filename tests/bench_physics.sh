#!/usr/bin/env bash
# The physics' step cost against the number of robots, on the CPU and on the GPU pipeline (the world's
# --physics-device): where one becomes cheaper than the other. A test world of its own (tests/test_world.sh) with a
# robots root of this script's own: rover_plain, the example rover with only its joints, base_twist and truth (no
# camera or lidar, so the step is the physics and the robot's messages). For each device and count N: N rovers 1 m
# apart, a reset (the physics loaded once with all of them), every base driven at 0.3 m/s, then the world's
# status averaged over 5 s: wall_ms (a whole step, from rtf), step_ms (the physics), apply_ms (the commands),
# pub_ms (the messages), rtf.
#
#   tests/bench_physics.sh [counts, default "1 4 16 32"] [devices, default "cpu gpu"]
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
COUNTS=${1:-1 4 16 32}
DEVICES=${2:-cpu gpu}
ROOT=$(mktemp -d /tmp/fw-sim-bench-XXXXXX)
chmod 755 "$ROOT"
cp -r "$HERE/../examples/rover" "$ROOT/rover_plain"
cat > "$ROOT/rover_plain/robot.yaml" <<'YAML'
fw_robot: 1
name: rover_plain
model: urdf/rover.urdf
sensors:
  joints: { kind: joint_state, joints: [fl, fr, rl, rr] }
actuators:
  base: { kind: base_twist }
truth: [base_link]
YAML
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
printf "%-6s %6s %8s %8s %8s %8s %6s %8s\n" device robots wall_ms step_ms apply_ms pub_ms rtf cpu
for dev in $DEVICES; do
  for n in $COUNTS; do
    world_json rover_plain "$n" > "$ROOT/world.json"
    FW_SIM_TEST_ROBOTS="$ROOT" FW_SIM_TEST_WORLD="$ROOT/world.json" "$HERE/test_world.sh" start --physics-device "$dev" --rtf 0 >/dev/null
    docker run --rm --network host -e ROS_DOMAIN_ID="${FW_SIM_TEST_DOMAIN:-78}" -e RMW_IMPLEMENTATION="${FW_SIM_TEST_RMW:-rmw_cyclonedds_cpp}" \
      "$("$HERE/ros_client_image.sh")" bash -c "
      source /opt/ros/humble/setup.bash
      python3 -c '
import rclpy, time
from geometry_msgs.msg import Twist
from rclpy.qos import QoSProfile, ReliabilityPolicy
rclpy.init(); node = rclpy.create_node(\"bench\")
q = QoSProfile(depth=10, reliability=ReliabilityPolicy.RELIABLE)
pubs = [node.create_publisher(Twist, f\"/r{i}/base/cmd\", q) for i in range(1, $n + 1)]
time.sleep(2.0); m = Twist(); m.linear.x = 0.3
for p in pubs: p.publish(m)
time.sleep(1.0)'" >/dev/null 2>&1
    sleep 2
    stats=$(for _ in 1 2 3 4 5; do ctl status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["step_ms"], d["apply_ms"], d["publish_ms"], d["rtf"], d["physics_dt"])'; sleep 1; done)
    cpu=$(docker stats --no-stream --format '{{.CPUPerc}}' fw_sim_test)
    echo "$stats" | awk -v dev="$dev" -v n="$n" -v cpu="$cpu" '{s+=$1; a+=$2; p+=$3; r+=$4; dt=$5; k++}
      END {printf "%-6s %6d %8.3f %8.3f %8.3f %8.3f %6.2f %8s\n", dev, n, 1e3*dt/(r/k), s/k, a/k, p/k, r/k, cpu}'
  done
done
