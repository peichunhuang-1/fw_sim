#!/bin/bash
# Are a camera's image and a lidar's scan the scene at their stamp? A test world of its own (tests/test_world.sh:
# fw_sim_test, port 47812, ROS_DOMAIN_ID 78) with a robots root of this script's own: rover_depth, the example rover
# with one depth camera on cam_link, a 16-channel lidar on lidar_link, its base_twist and truth (examples/rover is
# not edited). A wall stands 2.9 m ahead; then tests/check_render_latency.py drives at it and compares each image's
# depth and each scan's range ahead with the truth at its stamp.
#
#   tests/check_render_latency.sh [world args, e.g. --render-dt 0.02]   (FW_SIM_KEEP=1 leaves the world running;
#   FW_SIM_LATENCY_ARGS=--show prints every image)
set -eo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(mktemp -d /tmp/fw-sim-latency-XXXXXX)
chmod 755 "$ROOT"
cp -r "$HERE/../examples/rover" "$ROOT/rover_depth"
cat > "$ROOT/rover_depth/robot.yaml" <<'EOF'
fw_robot: 1
name: rover_depth
model: urdf/rover.urdf
sensors:
  depth: { kind: depth, frame: cam_link, rate: 10, width: 64, height: 48 }
  lidar: { kind: lidar, frame: lidar_link, rate: 10, channels: 16, vertical_fov: 30 }
actuators:
  base: { kind: base_twist }
truth: [base_link]
EOF
chmod -R o+rX "$ROOT"
cleanup() { [ -n "$FW_SIM_KEEP" ] || "$HERE/test_world.sh" stop; rm -rf "$ROOT"; }
trap cleanup EXIT
ctl() { python3 "$HERE/world_ctl.py" --port 47812 "$@" > /dev/null; }
FW_SIM_TEST_ROBOTS="$ROOT" "$HERE/test_world.sh" start "$@"
ctl add_instance robot_yaml=/robots/rover_depth/robot.yaml ns=r1 'position=[0,0,0]'
ctl add_box name=wall 'size=[0.2,4,2]' 'position=[3.0,0,1]'
[ -n "$FW_SIM_LATENCY_RESET" ] && ctl reset && sleep 12
docker run --rm --network host -e ROS_DOMAIN_ID="${FW_SIM_TEST_DOMAIN:-78}" -v "$HERE:/t:ro" ros:humble-ros-base \
    bash -c "source /opt/ros/humble/setup.bash; python3 /t/check_render_latency.py ${FW_SIM_LATENCY_ARGS:-}"
