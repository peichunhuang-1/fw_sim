#!/usr/bin/env bash
# A world of its own for tests, never the user's: container fw_sim_test, control port 47812,
# ROS_DOMAIN_ID 78 (override with FW_SIM_TEST_DOMAIN), RMW Cyclone DDS (FW_SIM_TEST_RMW), its views' RTSP ports from 47830 (the user's world: 47820). Same image, caches and arguments as the
# extension's world (extension/src/docker.ts runArgs).
#
#   tests/test_world.sh start [--rtf 1 ...]   start it (extra args go to fw_world.main), wait until it answers
#   tests/test_world.sh rover [ns]            place the rover from /robots/rover (default ns r1): the world changes
#                                             only while paused, so it pauses, places it, and resumes
#
# The world it builds (fw_world.main's FW_SIM_WORLD, the JSON the extension makes of world.yaml): FW_SIM_TEST_WORLD, a
# JSON file, default tests/fixtures/world.json (a ground, a light, no robots).
#   tests/test_world.sh stop                  remove the container
#   tests/test_world.sh logs                  follow its log
#
# The robots root, mounted read-only at /robots as the extension mounts the assets folder's robots/ (plan D10):
# FW_SIM_TEST_ROBOTS, default the repo's examples/ (which holds rover/). Never the user's own.
set -euo pipefail
NAME=fw_sim_test
PORT=47812
DOMAIN=${FW_SIM_TEST_DOMAIN:-78}
# fw's default RMW (Humble's Fast DDS can crash when processes stop at once); FW_SIM_TEST_RMW=rmw_fastrtps_cpp for the other
RMW=${FW_SIM_TEST_RMW:-rmw_cyclonedds_cpp}
FASTDDS=(); [ "$RMW" = rmw_fastrtps_cpp ] && FASTDDS=(-e FASTRTPS_DEFAULT_PROFILES_FILE=/fw_sim/world/fastdds_udp.xml)
IMAGE=nvcr.io/nvidia/isaac-sim:6.1.0
HERE=$(cd "$(dirname "$0")/.." && pwd)
ROBOTS=$(cd "${FW_SIM_TEST_ROBOTS:-$HERE/examples}" && pwd)
WORLD=${FW_SIM_TEST_WORLD:-$HERE/tests/fixtures/world.json}
OMNI_DIR=${FW_SIM_OMNIPERCEPTION_DIR:-$HOME/.local/share/fw_sim/packages/omniperception}
VOLS=(fw_sim_cache_main:/isaac-sim/.cache fw_sim_cache_compute:/isaac-sim/.nv/ComputeCache
      fw_sim_cache_logs:/isaac-sim/.nvidia-omniverse/logs fw_sim_cache_config:/isaac-sim/.nvidia-omniverse/config
      fw_sim_cache_data:/isaac-sim/.local/share/ov/data fw_sim_cache_pkg:/isaac-sim/.local/share/ov/pkg
      fw_sim_cache_kit:/isaac-sim/kit/cache)

ctl() { python3 "$HERE/tests/world_ctl.py" --port $PORT "$@"; }

case "${1:-}" in
start)
    shift
    for attempt in 1 2; do
        docker rm -f $NAME >/dev/null 2>&1 || true
        # a world just removed may still hold its control port for a moment (host network): wait for it
        for _ in $(seq 40); do ss -ltn 2>/dev/null | grep -q ":$PORT " || break; sleep 0.25; done
        v=(); for x in "${VOLS[@]}"; do v+=(-v "$x:rw"); done
        omni=(); [ -d "$OMNI_DIR" ] && omni=(-v "$OMNI_DIR:/opt/omniperception:ro")
        docker run --rm -u 0 --entrypoint chown "${v[@]}" $IMAGE -R 1234:1234 $(for x in "${VOLS[@]}"; do echo "${x#*:}"; done) >/dev/null
        docker run -d --name $NAME --gpus all --network host --ipc host --label fw_sim=test \
            -v "$HERE/world:/fw_sim/world:ro" -v "$ROBOTS:/robots:ro" "${v[@]}" "${omni[@]}" \
            -e ACCEPT_EULA=Y -e PRIVACY_CONSENT=Y -e PYTHONPATH=/fw_sim/world -e ROS_DISTRO=humble \
            -e RMW_IMPLEMENTATION=$RMW -e ROS_DOMAIN_ID=$DOMAIN \
            -e LD_LIBRARY_PATH=/isaac-sim/exts/isaacsim.ros2.core/humble/lib \
            "${FASTDDS[@]}" -e OMNICLIENT_HUB_MODE=disabled \
            -e FW_SIM_WORLD="$(cat "$WORLD")" \
            --entrypoint /isaac-sim/python.sh $IMAGE -m fw_world.main --port $PORT --view-port 47830 "$@" >/dev/null
        for _ in $(seq 300); do
            ctl status >/dev/null 2>&1 && { echo "$NAME up (port $PORT, ROS_DOMAIN_ID $DOMAIN)"; exit 0; }
            [ "$(docker inspect -f '{{.State.Running}}' $NAME 2>/dev/null)" = true ] || break
            sleep 1
        done
        [ "$(docker inspect -f '{{.State.Running}}' $NAME 2>/dev/null)" = true ] && { echo "$NAME did not answer in 300 s"; exit 1; }
        # Isaac crashing on the GPU while it starts (the driver out of host memory when that is fragmented; the plan,
        # "GPU crash at start") is started once more, as the extension does (world_controller.ts start)
        if [ $attempt = 1 ] && docker logs --tail 400 $NAME 2>&1 | grep -qE "GPU crash is detected|crashreporter.*\[crash\]"; then
            echo "$NAME: Isaac crashed on the GPU while starting; starting it once more"; continue
        fi
        docker logs --tail 50 $NAME; exit 1
    done ;;
rover)
    paused=$(ctl status | python3 -c 'import json, sys; print(json.load(sys.stdin)["paused"])')
    ctl pause >/dev/null
    ctl add_instance robot_yaml=/robots/rover/robot.yaml ns="${2:-r1}"
    [ "$paused" = True ] || ctl resume >/dev/null ;;
stop) docker rm -f $NAME >/dev/null 2>&1 || true; echo "$NAME removed" ;;
logs) docker logs -f $NAME ;;
*) echo "usage: $0 start|rover [ns]|stop|logs"; exit 2 ;;
esac
