"""What each backend does with an asset's model: `fw-sim spec backends --json`, and spec/backends.md generated from
it (python -m fw_world.authoring.backends > spec/backends.md)."""

from __future__ import annotations

import importlib
from typing import Any


def capability_table() -> dict[str, dict[str, Any]]:
    from ..core.interfaces import BackendCapabilities

    out: dict[str, dict[str, Any]] = {}
    sources = {
        "isaac": ("..backends.isaac.backend", "ISAAC_CAPABILITIES"),
        "mujoco": ("..backends.mujoco.backend", "MUJOCO_CAPABILITIES"),
        "genesis": ("..backends.genesis.backend", "GENESIS_CAPABILITIES"),
        "mock": ("..backends.mock.backend", "MOCK_CAPABILITIES"),
    }
    for name, (mod, attr) in sources.items():
        caps: BackendCapabilities = getattr(importlib.import_module(mod, __package__), attr)
        out[name] = caps.assets_dict()
    return out


def markdown() -> str:
    t = capability_table()
    rows = [
        ("asset.yaml model key it loads", "asset_model_key"),
        ("model files (file:, model:)", "model_formats"),
        ("mesh files", "mesh_formats"),
        ("colours", "keeps_colors"),
        ("textures", "keeps_textures"),
        ("collision shapes", "collision_approx"),
    ]
    names = list(t)
    lines = [
        "# What each backend does with a model",
        "",
        "Generated from each backend's `BackendCapabilities` (`python -m fw_world.authoring.backends`); "
        "`fw-sim spec backends --json` gives the same as JSON.",
        "",
        "An asset imported with `fw-sim asset import` carries a model for each backend (asset.yaml `model:` map), so "
        "it looks and collides the same everywhere: `isaac` a USD with a UsdPreviewSurface per colour, `mujoco` and "
        "`genesis` an MJCF with a visual geom per colour and its collision geoms, `default` a standard glTF. A raw "
        "`file:` (or a v1 asset with one model) goes through the conversions below, which lose more.",
        "",
        "| | " + " | ".join(names) + " |",
        "|---|" + "---|" * len(names),
    ]
    for label, key in rows:
        cells = []
        for n in names:
            v = t[n].get(key)
            cells.append(", ".join(v) if isinstance(v, list) else str(v or "—"))
        lines.append(f"| {label} | " + " | ".join(cells) + " |")
    lines += [
        "",
        "Axes and units: every backend takes metres and Z up. glTF files are Y-up by their spec: an imported asset is "
        "already turned, and a raw `.glb` `file:` is turned by Isaac's converter and by the MuJoCo path. OBJ/STL say "
        "neither. Import models as assets rather than placing raw files, and confirm with `fw-sim world test`.",
        "",
    ]
    return "\n".join(lines)


if __name__ == "__main__":
    print(markdown())
