"""The extension's own reading of world.yaml and the asset libraries (extension/src/cli/worldc.ts, bundled to
worldc.cjs next to this file by the extension's build), run with node: Python never re-reads world.yaml itself."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent


class WorldcError(RuntimeError):
    pass


def bundle() -> Path:
    for p in (Path(os.environ.get("FW_SIM_WORLDC", "")), HERE / "worldc.cjs"):
        if str(p) not in ("", ".") and p.is_file():
            return p
    raise WorldcError(
        f"{HERE / 'worldc.cjs'} is missing: build it with `npm run build` in extension/ (the VS Code extension ships it)"
    )


def node() -> str:
    n = os.environ.get("FW_SIM_NODE") or shutil.which("node")
    if not n:
        raise WorldcError("node is needed to read world.yaml (Node.js 18 or later on PATH, or FW_SIM_NODE=<node>)")
    return n


def run(
    cmd: str, *args: str, assets_root: str | None = None, robots_root: str | None = None, **flags: str | None
) -> Any:
    argv = [node(), str(bundle()), cmd, *args]
    if assets_root:
        argv += ["--assets-root", assets_root]
    if robots_root:
        argv += ["--robots-root", robots_root]
    for k, v in flags.items():
        if v is not None:
            argv += [f"--{k.replace('_', '-')}", str(v)]
    env = dict(os.environ)
    if env.get("FW_SIM_NODE", "").endswith(("code", "Code", "electron")):
        env["ELECTRON_RUN_AS_NODE"] = "1"  # the extension passes VS Code's own binary as node
    try:
        r = subprocess.run(argv, capture_output=True, text=True, env=env, timeout=60, check=False)
    except subprocess.TimeoutExpired as e:
        raise WorldcError(f"worldc {cmd} timed out after 60 s") from e
    try:
        out = json.loads(r.stdout)
    except json.JSONDecodeError as e:
        raise WorldcError(f"worldc {cmd} failed: {(r.stderr or r.stdout).strip()[:2000]}") from e
    if r.returncode != 0:
        err = out.get("error") if isinstance(out, dict) else None
        raise WorldcError(err or f"worldc {cmd} exited with code {r.returncode}")
    return out
