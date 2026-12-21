#!/usr/bin/env bash
# Are a camera's image and a lidar's scan the scene at their stamp? A test world of its own (tests/test_world.sh:
# fw_sim_test, port 47812, ROS_DOMAIN_ID 78) with a robots root of this script's own: rover_depth, the example rover
# with one depth camera on cam_link, a 16-channel lidar on lidar_link, its base_twist and truth (examples/rover is
# not edited). A wall stands 2.9 m ahead (both in the world the test world opens with); then tests/check_render_latency.py drives at it and compares each image's
# depth and each scan's range ahead with the truth at its stamp.
#
#   tests/check_render_latency.sh [world args, e.g. --render-dt 0.02]   (FW_SIM_KEEP=1 leaves the world running;
#   FW_SIM_LATENCY_ARGS=--show prints every image)
#
# Without world args it runs three times: renders on demand (the cameras' own); a render every physics step
# (--render-dt 0.002); and with a view open (FW_SIM_LATENCY_VIEW=1: a view following r1, received by
# tests/rtsp_client.py, renders between the camera's renders on wall time). A camera's annotator holds the latest frame
# the renderer finished, which with renders close together is not the last render's: an image must still be stamped
# with its own frame's step (perception.Camera's ReferenceTime; plan 2026-11-28-plan-viewer-and-world-folder.md, V2).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
if [ $# -eq 0 ] && [ -z "${FW_SIM_LATENCY_ONE:-}" ]; then
    FW_SIM_LATENCY_ONE=1 "$0" && echo "== a render every physics step" && FW_SIM_LATENCY_ONE=1 "$0" --render-dt 0.002 &&
        echo "== a view open (renders between the camera's)" && FW_SIM_LATENCY_ONE=1 FW_SIM_LATENCY_VIEW=1 "$0"
    exit $?
fi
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
# the world: rover_depth as r1 at the origin, the wall 2.9 m ahead (what the extension sends of a world.yaml)
cat > "$ROOT/world.json" <<'EOF2'
{"fw_world": 1, "name": "fw_sim_test", "objects": {"wall": {"box": [0.2, 4, 2], "position": [3.0, 0, 1]}},
 "robots": {"r1": {"robot_yaml": "/robots/rover_depth/robot.yaml", "position": [0, 0, 0]}},
 "views": {"chase": {"follow": "r1", "offset": [-2, 0, 1]}}}
EOF2
cleanup() { [ -n "${VIEWER:-}" ] && kill "$VIEWER" 2>/dev/null; [ -n "${FW_SIM_KEEP:-}" ] || "$HERE/test_world.sh" stop; rm -rf "$ROOT"; }
trap cleanup EXIT
ctl() { python3 "$HERE/world_ctl.py" --port 47812 "$@" > /dev/null; }
FW_SIM_TEST_ROBOTS="$ROOT" FW_SIM_TEST_WORLD="$ROOT/world.json" "$HERE/test_world.sh" start "$@"
if [ -n "${FW_SIM_LATENCY_VIEW:-}" ]; then  # a viewer panel open on the view: it renders on wall time, between the camera's
    url=$(python3 "$HERE/world_ctl.py" --port 47812 open_view name=chase width=640 height=360 | python3 -c 'import json, sys; print(json.load(sys.stdin)["url"])')
    python3 "$HERE/rtsp_client.py" "$url" --seconds 120 > /dev/null & VIEWER=$!
    sleep 2
fi
[ -n "${FW_SIM_LATENCY_RESET:-}" ] && ctl reset && sleep 12
docker run --rm --network host -e ROS_DOMAIN_ID="${FW_SIM_TEST_DOMAIN:-78}" -e RMW_IMPLEMENTATION="${FW_SIM_TEST_RMW:-rmw_cyclonedds_cpp}" \
    -v "$HERE:/t:ro" "$("$HERE/ros_client_image.sh")" \
    bash -c "source /opt/ros/humble/setup.bash; python3 /t/check_render_latency.py ${FW_SIM_LATENCY_ARGS:-}"
