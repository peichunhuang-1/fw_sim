"""Shared asset-catalog, spec-lookup, and asset-directory helpers for both the fw-sim CLI and MCP server."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent

SPEC_TOPICS = {
    "conventions": "conventions.md",
    "world": "world.schema.json",
    "asset": "asset.schema.json",
    "backends": "backends.md",
    "layout": "layout.md",
    "guide": "authoring-guide.md",
}


def default_assets_root() -> str:
    return os.environ.get("FW_SIM_ASSETS_ROOT") or str(Path.home() / ".local" / "share" / "fw_sim" / "libraries")


def spec_dir() -> Path:
    for d in (HERE / "spec", HERE.parents[2] / "spec"):  # the extension's copy, or the repository's
        if (d / "conventions.md").exists():
            return d
    raise FileNotFoundError("spec/ not found next to fw_world (the repository's spec/ or the extension's copy)")


def spec_text(topic: str) -> str:
    if topic not in SPEC_TOPICS:
        raise ValueError(f"unknown topic {topic!r}: {', '.join(SPEC_TOPICS)}")
    return (spec_dir() / SPEC_TOPICS[topic]).read_text()


def list_assets(
    world: str | None,
    assets_root: str | None = None,
    category: str | None = None,
    search: str | None = None,
) -> list[dict[str, Any]]:
    from . import worldc

    flags = {"world": str(Path(world).resolve())} if world else {}
    res = worldc.run("assets", assets_root=assets_root or default_assets_root(), **flags)
    out: list[dict[str, Any]] = res["assets"]
    if category:
        out = [a for a in out if a["category"] == category]
    if search:
        s = search.lower()
        out = [a for a in out if s in a["ref"].lower() or s in a["name"].lower() or any(s in t for t in a["tags"])]
    return out


def find_asset(ref: str, world: str | None, assets_root: str | None = None) -> dict[str, Any]:
    for a in list_assets(world, assets_root):
        if a["ref"] == ref:
            return a
    raise ValueError(f"asset {ref} not found (fw-sim asset list{' --world ' + world if world else ''})")


def resolve_asset_dir(asset: dict[str, Any]) -> Path:
    """Walks up from a listed asset's model path to the folder containing its `asset.yaml`."""
    asset_dir = Path(next(iter(asset["models"].values()))).parent
    while not (asset_dir / "asset.yaml").exists() and asset_dir != asset_dir.parent:
        asset_dir = asset_dir.parent
    return asset_dir
