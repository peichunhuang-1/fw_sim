#!/usr/bin/env bash
# The extension in a real VS Code (extension/test/vscode), headless, inside fw's fw-dev-editor image
# (Xvfb, Electron's libraries, Node 22, ROS Humble: fw/docker/Dockerfile.editor). It drives a world of
# its own (container fw_sim_vscode, port 47814, ROS_DOMAIN_ID 80) through the host's docker, so the repo
# is mounted at its own path (docker resolves -v paths on the host). VS Code is cached in the
# fw-editor-cache volume (shared with fw's editor tests). --init: xvfb-run as PID 1 never gets Xvfb's
# ready signal and hangs.
# FW_DEV_EDITOR_IMAGE: another fw-dev-editor (fw's Dockerfile.editor of another checkout).
#
#   tests/test_vscode.sh            (FW_TEST_GREP=<pattern> runs some of the tests)
#                                   (FW_TEST_GREP=windows: only what becomes of the world once its window closes)
#   tests/test_vscode.sh --vsix     the same tests against the packaged extension (npm run package),
#                                   installed into a throwaway extensions dir, not the dev build
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
(cd "$REPO/extension" && npm run --silent build)
# a host folder, mounted at the same path (the world's docker run mounts from it, docker resolves -v
# on the host): the tests' robots root with a copy of examples/rover they edit, and with --vsix the extensions dir
WORK=$(mktemp -d /tmp/fw-sim-vscode-XXXXXX)
chmod 755 "$WORK"
mkdir -m 755 "$WORK/robots" && cp -r "$REPO/examples/rover" "$WORK/robots/rover"  # the tests' robots root
VSIX_ENV=()
if [ "${1:-}" = --vsix ]; then
    (cd "$REPO/extension" && npm run --silent package >/dev/null)
    VSIX=$(ls -t "$REPO"/extension/fw-sim-*.vsix | head -1)
    mkdir "$WORK/ext"
    VSIX_ENV=(-e FW_SIM_VSIX="$VSIX" -e FW_SIM_EXT_DIR="$WORK/ext")
    echo "testing $VSIX, installed into $WORK/ext"
fi
docker rm -f fw_sim_vscode >/dev/null 2>&1 || true
set +e
docker run --rm --init --shm-size=1g --network host "${VSIX_ENV[@]}" -e FW_SIM_WORK="$WORK" -v "$WORK:$WORK" \
    -v fw-editor-cache:/cache -v "$REPO:$REPO:ro" \
    -v /usr/bin/docker:/usr/bin/docker:ro -v /var/run/docker.sock:/var/run/docker.sock \
    -e VSCODE_TEST_CACHE=/cache/vscode-test -e FW_TEST_GREP="${FW_TEST_GREP:-}" -e ROS_DOMAIN_ID=80 \
    "${FW_DEV_EDITOR_IMAGE:-fw-dev-editor:humble}" bash -c "source /opt/ros/humble/setup.bash && xvfb-run -a -e /dev/stderr node '$REPO/extension/dist/test/vscode/run.js'; s=\$?; rm -rf '$WORK'/* '$WORK'/.[!.]*; exit \$s"
status=$?
rm -rf "$WORK"
docker rm -f fw_sim_vscode >/dev/null 2>&1 || true
exit $status
