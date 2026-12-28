#!/usr/bin/env bash
# The backends' contract (tests/backend_contract.py) on Isaac Sim's physics, in its image: the scene, the robots, their
# commands and lidars. What its world serves is checked by check_world.py and the others, on a world of
# tests/test_world.sh.
#
#   tests/check_isaac.sh [-v] [Class.test ...]     (FW_SIM_PHYSICS_DEVICE=gpu: with PhysX on the GPU)
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
VOLS=(); for x in cache_main:/isaac-sim/.cache cache_compute:/isaac-sim/.nv/ComputeCache cache_kit:/isaac-sim/kit/cache \
  cache_data:/isaac-sim/.local/share/ov/data cache_logs:/isaac-sim/.nvidia-omniverse/logs; do VOLS+=(-v "fw_sim_$x:rw"); done
exec docker run --rm --init --name fw_sim_contract --gpus all --ipc host "${VOLS[@]}" -v "$REPO:$REPO:ro" \
  -e ACCEPT_EULA=Y -e PRIVACY_CONSENT=Y -e PYTHONPATH="$REPO/world" -e PYTHONDONTWRITEBYTECODE=1 \
  -e FW_SIM_PHYSICS_DEVICE="${FW_SIM_PHYSICS_DEVICE:-cpu}" \
  -e OMNICLIENT_HUB_MODE=disabled --entrypoint /isaac-sim/python.sh nvcr.io/nvidia/isaac-sim:6.1.0 \
  "$REPO/tests/backend_contract.py" isaac "$@"
