#!/usr/bin/env bash
# bench_backends.py with ROS 2: in the image the extension runs MuJoCo in (fw-sim-mujoco:humble-<hash of its Dockerfile
# and requirements>, docker_runtime.ts backendImage), built here when it is missing. The repo and /tmp are at their own
# paths, so --tree and -o take paths below either.
#
#   tests/bench_backends.sh [bench_backends.py's arguments]     (FW_SIM_BENCH_IMAGE=<another image with ROS 2>)
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${FW_SIM_BENCH_IMAGE:-}
if [ -z "$IMAGE" ]; then
  HASH=$(cat "$REPO/docker/Dockerfile.mujoco" "$REPO/world/requirements/base.txt" "$REPO/world/requirements/mujoco.txt" |
    sha256sum | cut -c1-12)
  IMAGE=fw-sim-mujoco:humble-$HASH
  docker image inspect "$IMAGE" > /dev/null 2>&1 ||
    docker build -t "$IMAGE" -f "$REPO/docker/Dockerfile.mujoco" "$REPO/world"
fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PYTHON=$REPO/.venv/bin/python
[ -x "$PYTHON" ] || PYTHON=python3
cp -r "$("$PYTHON" -c 'import pyperf; print(pyperf.__path__[0])')" "$WORK/pyperf" # pure Python: the image has none
GPU=()
command -v nvidia-smi > /dev/null && GPU=(--gpus all -e NVIDIA_DRIVER_CAPABILITIES=all -e MUJOCO_GL=egl) # as the extension
docker run --rm --init "${GPU[@]}" --ipc host -u "$(id -u):$(id -g)" -e HOME=/tmp -e PYTHONPATH="$WORK" \
  -e RMW_IMPLEMENTATION=rmw_cyclonedds_cpp -v "$REPO:$REPO" -v /tmp:/tmp -w "$PWD" --entrypoint bash "$IMAGE" \
  -c 'source /opt/ros/humble/setup.bash && exec python3 "$@"' -- "$REPO/tests/bench_backends.py" "$@"
