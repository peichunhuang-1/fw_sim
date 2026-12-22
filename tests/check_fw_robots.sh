#!/bin/bash
# fw sim and fw together, on the shared robots folder: a robot imported here is what fw's dev container has at /robots.
#   tests/check_fw_robots.sh [fw image]     default: FW_IMAGE, else fw's 0.3.0-rc.1 release
# The import is the extension's own (asset_repos.ts importAsset); the container is started with the mounts and the
# initializeCommand of the devcontainer.json that `fw new` of that image writes. A home of this run's own: yours is
# not touched. Needs Docker, Node, git with LFS, and extension/node_modules (npm ci).
set -eo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${1:-${FW_IMAGE:-ghcr.io/peichunhuang-1/fw-humble:0.3.0-rc.1}}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
step() { echo "== $*"; }
export HOME=$WORK/home
unset FW_ASSETS_DIR XDG_CONFIG_HOME
mkdir -p "$HOME"
git config --global user.name fw-sim-test
git config --global user.email test@example.invalid
in_fw() { docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp "$@"; }

step "fw new, from $IMAGE, and its initializeCommand"
in_fw -v "$WORK:/w" -w /w "$IMAGE" fw new demo > /dev/null
key() { python3 -c 'import json,re,sys; v=json.loads(re.sub(r"^\s*//.*$", "", open(sys.argv[1]).read(), flags=re.M)).get(sys.argv[2]); print(v if isinstance(v, str) else "\n".join(v or []))' "$WORK/demo/.devcontainer/devcontainer.json" "$1"; }
INIT=$(key initializeCommand)
bash -c "${INIT//\$\{localEnv:HOME\}/$HOME}"
MOUNTS=()
while IFS= read -r m; do [ -z "$m" ] || MOUNTS+=(--mount "${m//\$\{localEnv:HOME\}/$HOME}"); done <<< "$(key mounts)"
[ ${#MOUNTS[@]} -gt 0 ] || { echo "the project mounts nothing"; exit 1; }
dev() { in_fw "${MOUNTS[@]}" -v "$WORK/demo:/workspaces/demo" -w /workspaces/demo "$IMAGE" "$@"; }

step "before: no robots"
dev fw robots list --json | tee "$WORK/before.json"
python3 -c 'import json,sys; assert json.load(open(sys.argv[1]))["robots"] == []' "$WORK/before.json"

step "import examples/rover, as the extension does"
cat > "$WORK/import.ts" <<TS
import { importAsset } from "$HERE/extension/src/asset_repos";
importAsset("robot", process.argv[2]).then((r) => console.log("imported " + r.name), (e) => { console.error(e); process.exit(1); });
TS
"$HERE/extension/node_modules/.bin/esbuild" "$WORK/import.ts" --bundle --platform=node --external:vscode --log-level=warning --outfile="$WORK/import.js"
node "$WORK/import.js" "$HERE/examples/rover"
NAME=$(sed -n 's/^name: *\([a-z0-9_]*\).*/\1/p' "$HERE/examples/rover/robot.yaml" | head -1)

step "after: fw lists it, valid and with its commit; /robots is read-only"
dev fw robots list
dev fw robots list --json > "$WORK/after.json"
SHA=$(git -C "$HOME/.local/share/fw/assets/robots/$NAME" rev-parse HEAD)
python3 - "$WORK/after.json" "$NAME" "$SHA" <<'PY'
import json, sys
robots = json.load(open(sys.argv[1]))["robots"]
assert [r["name"] for r in robots] == [sys.argv[2]], robots
r = robots[0]
assert r["valid"], r
assert r["git_commit"] == sys.argv[3] and not r["git_dirty"], (r, sys.argv[3])
PY
dev sh -c 'touch /robots/.w 2>/dev/null' && { echo "/robots is writable in fw's container"; exit 1; }

step "a graph of the project that names it: fw check reads it from /robots"
sed "s|^boxes:|robots:\n  $NAME: { kind: $NAME, path: /robots/$NAME }\nboxes:|" "$WORK/demo/graphs/example.graph.yaml" > "$WORK/demo/graphs/with_robot.graph.yaml"
grep -q "path: /robots/$NAME" "$WORK/demo/graphs/with_robot.graph.yaml" || { cat "$WORK/demo/graphs/with_robot.graph.yaml"; exit 1; }
dev bash -ec 'colcon build > /tmp/b.log 2>&1 || { cat /tmp/b.log; exit 1; }; source install/setup.bash; fw check graphs/with_robot.graph.yaml'
# and it is that folder it reads: a robot that is not there is an error
sed -i "s|/robots/$NAME|/robots/not_there|" "$WORK/demo/graphs/with_robot.graph.yaml"
dev bash -c 'source install/setup.bash; fw check graphs/with_robot.graph.yaml' && { echo "fw check passed a robot that is not there"; exit 1; }
echo OK
