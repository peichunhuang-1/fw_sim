#!/usr/bin/env bash
# fw's sim-protocol.md, "Connection": across subnets, where multicast does not pass, each side names the other as a
# unicast peer of Cyclone DDS (CYCLONEDDS_URI, Discovery/Peers). This checks that instruction: the mock world and
# tests/check_world.py in two containers on a Docker network of their own, Cyclone told not to use multicast (as
# where it does not pass). With multicast the checker finds the world; without it and without peers it must not;
# with each side's peer, it must.
# No GPU, no Isaac: the image is tests/ros_client_image.sh's.
#
#   tests/check_peers.sh
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=$("$REPO/tests/ros_client_image.sh")
NET=fw_sim_peers
WORLD=fw_sim_peers_world
SUBNET=172.31.250.0/24 WORLD_IP=172.31.250.10 CLIENT_IP=172.31.250.11
DOMAIN=${FW_SIM_TEST_DOMAIN:-77}
cleanup() {
  docker rm -f "$WORLD" > /dev/null 2>&1 || true
  docker network rm "$NET" > /dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup
docker network create --subnet "$SUBNET" "$NET" > /dev/null

uri() { # Cyclone's configuration: no multicast (MULTICAST=true: the default), and the peer when one is given
  local peers="" mc=${MULTICAST:-false}
  [ -n "${1:-}" ] && peers="<Discovery><Peers><Peer address=\"$1\"/></Peers><ParticipantIndex>auto</ParticipantIndex></Discovery>"
  echo "<CycloneDDS><Domain><General><AllowMulticast>$mc</AllowMulticast></General>$peers</Domain></CycloneDDS>"
}
common=(--network "$NET" -e ROS_DOMAIN_ID="$DOMAIN" -e RMW_IMPLEMENTATION=rmw_cyclonedds_cpp -v "$REPO:/s:ro")

world() { # $1: its peer, or empty
  docker rm -f "$WORLD" > /dev/null 2>&1 || true
  docker run -d --name "$WORLD" --ip "$WORLD_IP" "${common[@]}" -e CYCLONEDDS_URI="$(uri "${1:-}")" \
    -e PYTHONPATH=/s/world -e FW_SIM_WORLD="$(cat "$REPO/tests/fixtures/world.json")" "$IMAGE" \
    bash -c 'source /opt/ros/humble/setup.bash && exec python3 -m fw_world --backend mock --host 0.0.0.0' > /dev/null
}
check() { # $1: the checker's peer, or empty; $2: its timeout
  docker run --rm --ip "$CLIENT_IP" "${common[@]}" -e CYCLONEDDS_URI="$(uri "${1:-}")" "$IMAGE" \
    bash -c "source /opt/ros/humble/setup.bash && python3 /s/tests/check_world.py --timeout $2 --seconds 2"
}

fail=0
echo "== multicast as by default: the checker finds the world (the network and the world work)"
MULTICAST=true world ""
if MULTICAST=true check "" 20 > /dev/null 2>&1; then
  echo "ok: found"
else
  echo "FAIL: not found even with multicast"
  docker logs "$WORLD" 2>&1 | tail -20
  exit 1
fi
echo "== no peers, no multicast: the checker must not find the world"
world ""
if check "" 8 > /dev/null 2>&1; then
  echo "FAIL: found the world without multicast or peers: the test does not stop discovery"
  fail=1
else
  echo "ok: not found"
fi
echo "== each side names the other as its peer (sim-protocol.md): the checker must find the world"
world "$CLIENT_IP"
if check "$WORLD_IP" 20; then
  echo "ok: found through the peers"
else
  echo "FAIL: not found with the peers"
  docker logs "$WORLD" 2>&1 | tail -20
  fail=1
fi
echo "== docker stop ends the world well, though rclpy would take ROS 2 away under it"
docker stop -t 10 "$WORLD" > /dev/null
code=$(docker inspect -f '{{.State.ExitCode}}' "$WORLD")
if [ "$code" = 0 ] && ! docker logs "$WORLD" 2>&1 | grep -q Traceback; then
  echo "ok: it ended by itself"
else
  echo "FAIL: exit code $code"
  docker logs "$WORLD" 2>&1 | tail -20
  fail=1
fi
exit $fail
