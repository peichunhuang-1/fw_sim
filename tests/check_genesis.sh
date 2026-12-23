#!/usr/bin/env bash
# The Genesis backend, on this machine: its image is 18 GB and wants a GPU, more than CI's runners have
# (CONTRIBUTING.md). First what every backend does alike (tests/backend_contract.py), then a world end to end
# (extension/test/backend_e2e.test.ts with FW_SIM_E2E_BACKEND=genesis). Both run in the image the extension uses
# (fw-sim-genesis:humble-<hash of its Dockerfile and requirements>, docker_runtime.ts backendImage), built here when it
# is missing; the repo and /tmp at their own paths, the host network.
#
#   tests/check_genesis.sh            (FW_SIM_GPUS=none: no --gpus, Genesis on its CPU backend)
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
HASH=$(cat "$REPO/docker/Dockerfile.genesis" "$REPO/world/requirements/base.txt" "$REPO/world/requirements/genesis.txt" |
  sha256sum | cut -c1-12)
IMAGE=fw-sim-genesis:humble-$HASH
if ! docker image inspect "$IMAGE" > /dev/null 2>&1; then
  echo "== building $IMAGE (once; minutes)"
  docker build -t "$IMAGE" -f "$REPO/docker/Dockerfile.genesis" "$REPO/world"
fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
GPUS=(--gpus all)
[ "${FW_SIM_GPUS:-}" = none ] && GPUS=()
cat > "$WORK/python" <<PY
#!/usr/bin/env bash
exec docker run --rm --init ${GPUS[*]} --network host --ipc host -u "$(id -u):$(id -g)" -e HOME=/tmp \\
  -e PYTHONPATH -e FW_SIM_WORLD -e NO_COLOR -e ROS_DOMAIN_ID -e RMW_IMPLEMENTATION \\
  -v "$REPO:$REPO" -v /tmp:/tmp -w "\$PWD" --entrypoint python3 "$IMAGE" "\$@"
PY
chmod +x "$WORK/python"
cd "$REPO/extension"
echo "== the contract and a world end to end, side by side"
"$WORK/python" "$REPO/tests/backend_contract.py" genesis > "$WORK/contract.log" 2>&1 &
CONTRACT=$!
STATUS=0
FW_SIM_TEST_PYTHON="$WORK/python" npm run test:genesis-e2e || STATUS=1
wait $CONTRACT || STATUS=1
cat "$WORK/contract.log"
exit $STATUS
