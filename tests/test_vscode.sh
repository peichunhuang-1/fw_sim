#!/bin/bash
# The extension in a real VS Code (extension/test/vscode), headless, inside fw's fw-dev-editor image
# (Xvfb, Electron's libraries, Node 22, ROS Humble: fw/docker/Dockerfile.editor). It drives a world of
# its own (container fw_sim_vscode, port 47814, ROS_DOMAIN_ID 80) through the host's docker, so the repo
# is mounted at its own path (docker resolves -v paths on the host). VS Code is cached in the
# fw-editor-cache volume (shared with fw's editor tests). --init: xvfb-run as PID 1 never gets Xvfb's
# ready signal and hangs.
#
#   tests/test_vscode.sh            (FW_TEST_GREP=<pattern> runs some of the tests)
set -eo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
(cd "$REPO/extension" && npm run --silent build)
docker rm -f fw_sim_vscode >/dev/null 2>&1 || true
docker run --rm --init --shm-size=1g --network host \
    -v fw-editor-cache:/cache -v "$REPO:$REPO:ro" \
    -v /usr/bin/docker:/usr/bin/docker:ro -v /var/run/docker.sock:/var/run/docker.sock \
    -e VSCODE_TEST_CACHE=/cache/vscode-test -e FW_TEST_GREP="${FW_TEST_GREP:-}" -e ROS_DOMAIN_ID=80 \
    fw-dev-editor:humble bash -c "source /opt/ros/humble/setup.bash && xvfb-run -a -e /dev/stderr node '$REPO/extension/dist/test/vscode/run.js'"
status=$?
docker rm -f fw_sim_vscode >/dev/null 2>&1 || true
exit $status
