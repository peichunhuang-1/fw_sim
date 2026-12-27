#!/usr/bin/env bash
# The extension as a .vsix at the repository's root, and that what it needs at run time is inside: the world's Python,
# the images' Dockerfiles, the templates. ci.yml runs it too, so that a release is not the first to.
#   scripts/package.sh <file name>.vsix
set -euo pipefail
OUT="${1:?scripts/package.sh <file name>.vsix}"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
(cd extension && npm ci --no-audit --no-fund > /dev/null && npm run --silent package -- -o "../$OUT")
python3 - "$OUT" extension/package.json <<'PY'
import json
import sys
import zipfile

z = zipfile.ZipFile(sys.argv[1])
names = set(z.namelist())
need = ["dist/extension.js", "LICENSE.txt", "dist/THIRD_PARTY_NOTICES.txt", "dist/world/fw_world/__init__.py", "dist/world/fw_world/authoring/worldc.cjs", "dist/world/fw_world/authoring/spec/layout.md",
        "dist/docker/Dockerfile.mujoco", "dist/docker/Dockerfile.genesis",
        "dist/world/fw_world/authoring/templates/room/world.yaml"]
missing = [n for n in need if f"extension/{n}" not in names]
if missing:
    sys.exit(f"{sys.argv[1]}: missing {', '.join(missing)}")
packed, source = json.loads(z.read("extension/package.json"))["version"], json.load(open(sys.argv[2]))["version"]
if packed != source:
    sys.exit(f"{sys.argv[1]}: version {packed}, package.json says {source}")
print(f"{sys.argv[1]}: fw-sim {packed}, {len(names)} files")
PY
