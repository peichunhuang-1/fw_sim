#!/usr/bin/env bash
# End to end with fw: a test world of its own (tests/test_world.sh: fw_sim_test, port
# 47812, ROS_DOMAIN_ID 78), the rover at the origin, then fw's own stage check against it
# (fw/docker/isaac_smoke.sh, from fw's checkout), then the world is removed. The robots root is set
# explicitly: the repo's examples/ (rover/), mounted read-only at /robots in the world and in fw.
#
#   tests/check_fw_sim.sh <fw checkout: the folder with docker/isaac_smoke.sh> [s1|s2|s3|s5|s6|s7|quiet] [--keep]
#
# s5 is the closed loop: fw reads the rover's truth, a controller in the graph drives the wheels
# 1 m ahead, and the world's truth must end there and stay. Default stage: s5. --keep leaves the
# world running afterwards. s6 resets the world mid-run (realtime); s7 is s5 in lockstep, two
# epochs with a reset between them, compared step by step. The world always opens in realtime: for s7 it takes
# lockstep from the boxes' hello (it runs in the mode of the launch that connects, sim-protocol.md).
# quiet is this repo's own (tests/check_fw_quiet.py): in lockstep fw is not told of the steps without anything for it,
# and reads and commands the same as when it is. After fw's s1, on a rover whose sensors all have a rate.
# FW_SIM_VIEW=1: a view following r1 is open the whole run (tests/rtsp_client.py watches it), so the world renders it
# too: on wall time in realtime, on the simulated-time grid in lockstep (s7 must still be the same in both epochs).
set -euo pipefail
FW=${1:?usage: $0 <fw checkout> [stage] [--keep]}
STAGE=${2:-s5}
KEEP=${3:-}
HERE=$(cd "$(dirname "$0")" && pwd)
DOMAIN=${FW_SIM_TEST_DOMAIN:-78}
# fw's build cache for isaac_smoke.sh: a volume of this script's own, never fw-sim-cache, which fw's
# own builds use (two builds into one /cache/b at once leave libraries that do not match)
CACHE=${FW_SIM_SMOKE_CACHE:-fw-sim-cache-fwsim}
ROBOTS=$(cd "$HERE/../examples" && pwd)
[ -f "$FW/docker/isaac_smoke.sh" ] || { echo "$FW has no docker/isaac_smoke.sh"; exit 2; }
RUN="bash /src/docker/isaac_smoke.sh $STAGE"
RATED=""
cleanup() {
    [ -n "${VIEWER:-}" ] && kill "$VIEWER" 2>/dev/null
    [ "$KEEP" = --keep ] || "$HERE/test_world.sh" stop
    [ -z "$RATED" ] || rm -rf "$RATED"
}
trap cleanup EXIT
if [ "$STAGE" = quiet ]; then
    RUN="bash /src/docker/isaac_smoke.sh s1 && source /opt/ros/humble/setup.bash && source /cache/ws/install/setup.bash \
        && python3 /tests/check_fw_quiet.py"
    RATED=$(mktemp -d)
    cp -r "$ROBOTS/rover" "$RATED/rover"
    sed -i '/kind: joint_state/s/ }$/, rate: 50 }/' "$RATED/rover/robot.yaml"
    chmod -R a+rX "$RATED"
    ROBOTS=$RATED
fi
export FW_SIM_TEST_ROBOTS=$ROBOTS
"$HERE/test_world.sh" start
"$HERE/test_world.sh" rover r1 > /dev/null
if [ -n "${FW_SIM_VIEW:-}" ]; then
    python3 "$HERE/world_ctl.py" --port 47812 set_views 'views={"chase": {"follow": "r1", "offset": [-2, 0, 1]}}' > /dev/null
    url=$(python3 "$HERE/world_ctl.py" --port 47812 open_view name=chase width=640 height=360 | python3 -c 'import json, sys; print(json.load(sys.stdin)["url"])')
    python3 "$HERE/rtsp_client.py" "$url" --seconds 900 > /dev/null & VIEWER=$!
fi
# The test world's RMW (test_world.sh: fw's default, Cyclone DDS); FW_DEV_IMAGE: an fw-dev built from fw's Dockerfile
docker run --rm --network host -e ROS_DOMAIN_ID="$DOMAIN" -e RMW_IMPLEMENTATION="${FW_SIM_TEST_RMW:-rmw_cyclonedds_cpp}" \
    -v "$CACHE":/cache -v "$(cd "$FW" && pwd)":/src:ro -v "$ROBOTS":/robots:ro -v "$HERE":/tests:ro \
    "${FW_DEV_IMAGE:-fw-dev:humble}" bash -c "$RUN"
