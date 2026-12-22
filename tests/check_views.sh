#!/usr/bin/env bash
# Do the views stream? (tests/check_views.py) A test world of its own (tests/test_world.sh: fw_sim_test, port 47812,
# ROS_DOMAIN_ID 78), its views on ports 47830 and up (never the user's world's 47820): the example rover as r1 and
# two views, a fixed one and one following r1 (what the extension sends of a world.yaml).
#
#   tests/check_views.sh [world args]    (FW_SIM_KEEP=1 leaves the world running)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORLD=$(mktemp /tmp/fw-sim-views-XXXXXX.json)
cat > "$WORLD" <<'EOF'
{"fw_world": 1, "name": "fw_sim_test", "objects": {"wall": {"box": [0.2, 4, 2], "position": [3.0, 0, 1]}},
 "robots": {"r1": {"robot_yaml": "/robots/rover/robot.yaml", "position": [0, 0, 0]}},
 "views": {"overview": {"position": [-4, -4, 3], "look_at": [0, 0, 0]},
           "chase": {"follow": "r1", "mode": "yaw", "offset": [-2, 0, 1], "smooth": 0.3}}}
EOF
cleanup() { [ -n "${FW_SIM_KEEP:-}" ] || "$HERE/test_world.sh" stop; rm -f "$WORLD"; }
trap cleanup EXIT
FW_SIM_TEST_WORLD="$WORLD" "$HERE/test_world.sh" start "$@"
python3 "$HERE/check_views.py" --port 47812
