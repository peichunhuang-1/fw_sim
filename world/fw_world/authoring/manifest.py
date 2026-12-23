"""asset.yaml (fw_asset: 2, spec/asset.schema.json) and library.yaml: reading, writing, and the asset's model per
backend. v1 files (model: <file>, no fw_asset) read as before: their one model serves every backend.

The extension reads the same files (extension/src/assets/store.ts); tests/fixtures/assets holds the cases both pass.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

from ..common import is_finite_number
from .constants import COLLISIONS, FRONTS, PLACEMENTS

FW_ASSET = 2
BACKEND_KEYS = ("default", "isaac", "mujoco", "genesis", "mock")


def read_yaml(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        d = yaml.safe_load(path.read_text())
    except yaml.YAMLError:
        return {}
    return d if isinstance(d, dict) else {}


def models_of(raw: dict[str, Any]) -> dict[str, str]:
    """The asset's model file per backend key: a plain `model: f` is {"default": f}."""
    m = raw.get("model")
    if isinstance(m, str) and m:
        return {"default": m}
    if isinstance(m, dict):
        return {str(k): str(v) for k, v in m.items() if k in BACKEND_KEYS and isinstance(v, str) and v}
    return {}


def model_for(models: dict[str, str], backend: str | None) -> str | None:
    """The file a backend loads: its own, else default, else the first listed."""
    if backend and backend in models:
        return models[backend]
    if "default" in models:
        return models["default"]
    return next(iter(models.values()), None)


def check_asset(raw: dict[str, Any], where: str) -> list[str]:
    """What in an asset.yaml does not fit the schema (empty: it fits)."""
    errs: list[str] = []
    v = raw.get("fw_asset", 1)
    if v not in (1, 2):
        errs.append(f"{where}: fw_asset must be 1 or 2, got {v!r}")
    if not models_of(raw):
        errs.append(f"{where}: model must be a file or a map of {', '.join(BACKEND_KEYS)} to files")
    bbox = raw.get("bbox")
    if bbox is not None and not (
        isinstance(bbox, list) and len(bbox) == 3 and all(is_finite_number(x) and x > 0 for x in bbox)
    ):
        errs.append(f"{where}: bbox must be [x, y, z] in metres (> 0), got {bbox!r}")
    if raw.get("front", "-Y") not in FRONTS:
        errs.append(f"{where}: front must be {', '.join(FRONTS)}, got {raw.get('front')!r}")
    if raw.get("placement", "floor") not in PLACEMENTS:
        errs.append(f"{where}: placement must be one of {', '.join(PLACEMENTS)}, got {raw.get('placement')!r}")
    if raw.get("collision", "coacd") not in COLLISIONS and not isinstance(raw.get("collision"), bool):
        errs.append(f"{where}: collision must be one of {', '.join(COLLISIONS)}, got {raw.get('collision')!r}")
    errs += [
        f"{where}: {k} must be a number of at least 0, got {raw[k]!r}"
        for k in ("surface_height", "mass")
        if k in raw and not (is_finite_number(raw[k]) and raw[k] >= 0)
    ]
    if "layer" in raw and not (
        isinstance(raw["layer"], int) and not isinstance(raw["layer"], bool) and 0 <= raw["layer"] <= 9
    ):
        errs.append(f"{where}: layer must be an integer 0..9, got {raw['layer']!r}")
    c = raw.get("clearance")
    if c is not None and not (
        isinstance(c, dict)
        and all(k in ("front", "back", "left", "right") and is_finite_number(x) for k, x in c.items())
    ):
        errs.append(f"{where}: clearance must be {{front, back, left, right}} in metres, got {c!r}")
    return errs


def write_asset(asset_dir: Path, manifest: dict[str, Any]) -> None:
    order = [
        "fw_asset",
        "name",
        "category",
        "tags",
        "model",
        "bbox",
        "up_axis",
        "front",
        "placement",
        "surface_height",
        "clearance",
        "layer",
        "static",
        "mass",
        "collision",
        "license",
        "source",
        "import",
    ]
    out = {k: manifest[k] for k in order if k in manifest}
    out.update({k: v for k, v in manifest.items() if k not in out})
    head = (
        "# fw_sim asset (fw_asset: 2, spec/asset.schema.json). Written by fw-sim asset import: the model is Z-up, in\n"
        "# metres, its base at z = 0, centred in x/y, its front facing -Y. `fw-sim asset reimport` rebuilds it from src/.\n"
    )
    (asset_dir / "asset.yaml").write_text(head + yaml.safe_dump(out, sort_keys=False, allow_unicode=True))


def ensure_library(lib_dir: Path, name: str, **extra: Any) -> None:
    f = lib_dir / "library.yaml"
    if f.exists():
        return
    lib_dir.mkdir(parents=True, exist_ok=True)
    f.write_text(yaml.safe_dump({"fw_asset_lib": 1, "name": name, **extra}, sort_keys=False, allow_unicode=True))
