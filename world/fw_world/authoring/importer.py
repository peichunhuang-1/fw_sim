"""Importing a 3D model as an asset: brought to fw_sim's conventions (Z up, metres, base at z = 0, centred in x/y,
front facing -Y) and written once for every backend, with its size, thumbnail and four-side views recorded.

<library>/assets/<id>/
    asset.yaml           fw_asset: 2 (manifest.py)
    src/<original>       the file as given: reimport rebuilds everything from it
    model.usdc           Isaac (UsdPreviewSurface per colour)
    model.glb            default (standard glTF: Y up, front +Z)
    mujoco/model.xml     MuJoCo and Genesis (a visual geom per colour, collision geoms)
    thumbnail.png, views.png
"""

from __future__ import annotations

import hashlib
import re
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import export, manifest, preview
from .mesh import (
    FRONTS,
    QUANTISE_STEPS,
    Mesh,
    bbox_list,
    ground_surface,
    guess_unit,
    guess_up,
    load,
    normalise,
    parse_scale_to,
    top_surface,
)

_OBJ_COMPANION_SUFFIXES = (".mtl", ".png", ".jpg", ".jpeg")
_GLTF_COMPANION_SUFFIXES = (".bin", ".png", ".jpg", ".jpeg", ".webp", ".ktx2")
_FLAT_COMPANION_SUFFIXES = (".mtl", ".bin", ".png", ".jpg", ".jpeg")


@dataclass(frozen=True)
class ImportOptions:
    """Validated, structured parameters for importing one 3D model into an asset library."""

    library_dir: Path
    asset_id: str | None = None
    name: str | None = None
    category: str = "general"
    tags: list[str] | None = None
    up: str | None = None
    unit: float | None = None
    scale: float | None = None
    scale_to: str | dict[str, float] | None = None
    front: str = "-Y"
    placement: str = "floor"
    collision: str | None = None
    static: bool = True
    mass: float | None = None
    surface_height: float | str | None = None
    layer: int | None = None
    license: str | None = None
    source: dict[str, Any] | str | None = None
    overwrite: bool = False


def sanitize_id(raw: str) -> str:
    s = re.sub(r"[^a-z0-9_-]+", "_", raw.lower()).strip("_")
    return s or "asset"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _copy_companions(src: Path, dst_dir: Path, *, exclude_names: set[str] | None = None) -> None:
    """Copies a model file and its adjacent companion textures/materials/buffers into `dst_dir`."""
    exclude = exclude_names or set()
    shutil.copy2(src, dst_dir / src.name)
    suf = src.suffix.lower()
    if suf == ".gltf":
        for comp in src.parent.rglob("*"):
            if comp.is_file() and comp.suffix.lower() in _GLTF_COMPANION_SUFFIXES and comp.name not in exclude:
                dest = dst_dir / comp.relative_to(src.parent)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(comp, dest)
    elif suf == ".obj":
        for comp in src.parent.iterdir():
            if (
                comp.is_file()
                and comp.suffix.lower() in _OBJ_COMPANION_SUFFIXES
                and comp != src
                and comp.name not in exclude
            ):
                shutil.copy2(comp, dst_dir / comp.name)
    elif exclude_names is not None:
        # Generic flat-companion copy used when upgrading legacy v1 asset directories.
        for comp in src.parent.iterdir():
            if (
                comp.is_file()
                and comp.suffix.lower() in _FLAT_COMPANION_SUFFIXES
                and comp != src
                and comp.name not in exclude
            ):
                shutil.copy2(comp, dst_dir / comp.name)


def inspect(
    file: str | Path,
    views_out: str | Path | None = None,
    *,
    up: str | None = None,
    unit: float | None = None,
) -> dict[str, Any]:
    """What a model file is before importing it: its raw size, the up axis and unit it says (or a guess), its size in
    metres once Z is up, and a picture of its four sides (views_out) to tell where its front is. up / unit override
    what the file says (a model lying on its side in the views wants the other up)."""
    src = Path(file).resolve()
    mesh, info = load(src)
    given_up = up
    up = up or guess_up(mesh, info)
    if unit:
        unit_why = "given"
    else:
        unit, unit_why = guess_unit(mesh, info, up)
    upright, _ = normalise(mesh, up=up, unit=unit)
    out: dict[str, Any] = {
        "file": str(src),
        "faces": int(len(mesh.faces)),
        "raw_size": bbox_list(mesh),
        "up": up,
        "up_from": "given" if given_up else "the file" if info.up else "a guess",
        "meters_per_unit": unit,
        "unit_from": unit_why,
        "size_m": bbox_list(upright),
        "colors": int(len({tuple(c) for c in (mesh.face_rgb * QUANTISE_STEPS).round().tolist()})),
    }
    if views_out:
        preview.side_views(views_out, upright, title=src.name, up_note=f"up {up} ({out['up_from']}), {unit_why}")
        out["views"] = str(Path(views_out).resolve())
    out["hint"] = (
        "Look at views: the panel showing the model's front names --front (-Y, +X, +Y or -X). Size it with "
        "--scale-to height=<m> (or width / depth / max) to a real-world size, or --scale <factor>."
    )
    return out


def _build(asset_dir: Path, mesh: Mesh, *, asset_id: str, collision: str) -> dict[str, str]:
    """Writes every backend's model and the pictures; returns the model map."""
    export.write_usd(asset_dir / "model.usdc", mesh)
    export.write_glb(asset_dir / "model.glb", mesh)
    export.write_mjcf(asset_dir / "mujoco", mesh, name=asset_id, collision=collision)
    preview.thumbnail(asset_dir / "thumbnail.png", mesh)
    preview.side_views(asset_dir / "views.png", mesh, title=asset_id)
    return {"default": "model.glb", "isaac": "model.usdc", "mujoco": "mujoco/model.xml", "genesis": "mujoco/model.xml"}


def _validate_import_args(src: Path, opts: ImportOptions) -> tuple[Path, str, str, str, dict[str, float] | None, Path]:
    if not src.is_file():
        raise FileNotFoundError(f"model file not found: {src}")
    lib_dir = opts.library_dir.resolve()
    lib_name = sanitize_id(lib_dir.name)
    aid = sanitize_id(opts.asset_id or src.stem)
    if opts.front not in FRONTS:
        raise ValueError(f"--front must be one of {', '.join(FRONTS)}, got {opts.front!r}")
    if opts.placement not in manifest.PLACEMENTS:
        raise ValueError(f"--placement must be one of {', '.join(manifest.PLACEMENTS)}, got {opts.placement!r}")
    collision = opts.collision if opts.collision is not None else ("none" if opts.placement == "ground" else "box")
    if collision not in manifest.COLLISIONS:
        raise ValueError(f"--collision must be one of {', '.join(manifest.COLLISIONS)}, got {collision!r}")
    if opts.scale is not None and opts.scale <= 0:
        raise ValueError(f"--scale must be above 0, got {opts.scale!r}")
    if opts.scale is not None and opts.scale_to:
        raise ValueError("give --scale or --scale-to, not both")
    st = parse_scale_to(opts.scale_to)
    asset_dir = lib_dir / "assets" / aid
    if asset_dir.exists() and not opts.overwrite and (asset_dir / "asset.yaml").exists():
        raise FileExistsError(f"asset {lib_name}/{aid} exists ({asset_dir}): reimport it, or pass --overwrite")
    return lib_dir, lib_name, aid, collision, st, asset_dir


def _build_asset_manifest(
    *,
    src: Path,
    aid: str,
    opts: ImportOptions,
    collision: str,
    models: dict[str, str],
    norm: Mesh,
    bbox: list[float],
    up_used: str,
    unit_used: float,
    scale_to_parsed: dict[str, float] | None,
    factor: float,
) -> dict[str, Any]:
    m: dict[str, Any] = {
        "fw_asset": manifest.FW_ASSET,
        "name": opts.name or aid.replace("_", " ").title(),
        "category": opts.category,
        "tags": opts.tags or [],
        "model": models,
        "bbox": bbox,
        "up_axis": "Z",
        "front": "-Y",
        "placement": opts.placement,
        "static": opts.static,
        "collision": collision,
        "import": {
            "file": f"src/{src.name}",
            "sha256": _sha256(src),
            "src_up": up_used,
            "meters_per_unit": float(unit_used),
            "front": opts.front,
            **({"scale": opts.scale} if opts.scale is not None else {}),
            **({"scale_to": scale_to_parsed} if scale_to_parsed else {}),
            "factor": round(float(factor), 6),
        },
    }
    if opts.mass is not None:
        m["mass"] = opts.mass
    surface_height = opts.surface_height
    if surface_height == "auto":
        surface_height = round(top_surface(norm), 3)
    if surface_height is None and opts.placement == "ground":
        surface_height = round(ground_surface(norm), 3)  # sunk to this: a road's asphalt just above the floor
    if surface_height is not None:
        m["surface_height"] = float(surface_height)
    if opts.layer is not None:
        m["layer"] = opts.layer
    elif opts.placement == "ground":
        m["layer"] = 1
    if opts.license:
        m["license"] = opts.license
    if opts.source:
        m["source"] = opts.source if isinstance(opts.source, dict) else {"url": opts.source}
    return m


def import_asset(
    file: str | Path,
    *,
    library_dir: str | Path,
    asset_id: str | None = None,
    name: str | None = None,
    category: str = "general",
    tags: list[str] | None = None,
    up: str | None = None,
    unit: float | None = None,
    scale: float | None = None,
    scale_to: str | dict[str, float] | None = None,
    front: str = "-Y",
    placement: str = "floor",
    collision: str | None = None,
    static: bool = True,
    mass: float | None = None,
    surface_height: float | str | None = None,
    layer: int | None = None,
    license: str | None = None,
    source: dict[str, Any] | str | None = None,
    overwrite: bool = False,
) -> dict[str, Any]:
    """Imports one model into library_dir/assets/<id>; returns {ref, dir, bbox, models, thumbnail, views, warnings}."""
    src = Path(file).resolve()
    opts = ImportOptions(
        library_dir=Path(library_dir),
        asset_id=asset_id,
        name=name,
        category=category,
        tags=tags,
        up=up,
        unit=unit,
        scale=scale,
        scale_to=scale_to,
        front=front,
        placement=placement,
        collision=collision,
        static=static,
        mass=mass,
        surface_height=surface_height,
        layer=layer,
        license=license,
        source=source,
        overwrite=overwrite,
    )
    lib_dir, lib_name, aid, resolved_collision, st, asset_dir = _validate_import_args(src, opts)

    mesh, info = load(src)
    up_used = opts.up or guess_up(mesh, info)
    unit_used = opts.unit if opts.unit is not None else guess_unit(mesh, info, up_used)[0]
    norm, factor = normalise(mesh, up=up_used, unit=unit_used, scale=opts.scale, scale_to=st, front=opts.front)

    manifest.ensure_library(lib_dir, lib_name, description="Imported with fw-sim asset import")
    asset_dir.mkdir(parents=True, exist_ok=True)
    src_dir = asset_dir / "src"
    if src.parent != src_dir.resolve():
        if src_dir.exists():
            shutil.rmtree(src_dir)
        src_dir.mkdir()
        _copy_companions(src, src_dir)

    models = _build(asset_dir, norm, asset_id=aid, collision=resolved_collision)
    bbox = bbox_list(norm)
    m = _build_asset_manifest(
        src=src,
        aid=aid,
        opts=opts,
        collision=resolved_collision,
        models=models,
        norm=norm,
        bbox=bbox,
        up_used=up_used,
        unit_used=unit_used,
        scale_to_parsed=st,
        factor=factor,
    )
    manifest.write_asset(asset_dir, m)
    warnings = []
    if max(bbox) > 200 or max(bbox) < 0.01:
        warnings.append(f"size {bbox} m looks wrong: give --scale-to height=<m> or --unit")
    if not info.up and not opts.up:
        warnings.append(f"the file does not say its up axis: guessed {up_used}; check views.png, pass --up if wrong")
    return {
        "ref": f"{lib_name}/{aid}",
        "dir": str(asset_dir),
        "bbox": bbox,
        "models": models,
        "front": "-Y",
        "placement": opts.placement,
        "surface_height": m.get("surface_height"),
        "collision": resolved_collision,
        "thumbnail": str(asset_dir / "thumbnail.png"),
        "views": str(asset_dir / "views.png"),
        "warnings": warnings,
    }


def reimport(asset_dir: str | Path, **overrides: Any) -> dict[str, Any]:
    """Rebuilds an imported asset from its src/ file with its recorded settings, some of them changed (front,
    scale, scale_to, up, unit, collision, placement, ...)."""
    d = Path(asset_dir).resolve()
    raw = manifest.read_yaml(d / "asset.yaml")
    imp = raw.get("import") or {}
    if not imp.get("file") or not (d / imp["file"]).exists():
        raise ValueError(f"{d}: no src/ file recorded (not imported with fw-sim asset import); import it again")
    over = {k: v for k, v in overrides.items() if v is not None}
    if "scale" in over:
        imp.pop("scale_to", None)
    if "scale_to" in over:
        imp.pop("scale", None)
    src = d / imp["file"]
    with tempfile.TemporaryDirectory() as tmp:  # src/ is rewritten: import from a copy, companions and all
        copy = Path(tmp) / "src"
        shutil.copytree(src.parent, copy)
        return import_asset(
            copy / src.name,
            library_dir=d.parent.parent,
            asset_id=d.name,
            name=over.get("name", raw.get("name")),
            category=over.get("category", raw.get("category", "general")),
            tags=over.get("tags", raw.get("tags")),
            up=over.get("up", imp.get("src_up")),
            unit=over.get("unit", imp.get("meters_per_unit")),
            scale=over.get("scale", imp.get("scale")),
            scale_to=over.get("scale_to", imp.get("scale_to")),
            front=over.get("front", imp.get("front", "-Y")),
            placement=over.get("placement", raw.get("placement", "floor")),
            collision=over.get("collision", raw.get("collision")),
            static=over.get("static", raw.get("static", True)),
            mass=over.get("mass", raw.get("mass")),
            surface_height=over.get("surface_height", raw.get("surface_height")),
            layer=over.get("layer", raw.get("layer")),
            license=over.get("license", raw.get("license")),
            source=over.get("source", raw.get("source")),
            overwrite=True,
        )


def upgrade(library_dir: str | Path, *, rules: dict[str, Any] | None = None, overwrite: bool = False) -> dict[str, Any]:
    """Rebuilds a library's v1 assets (one model, maybe for one backend) as v2: every backend's model, views,
    placement. Their model is taken as already facing -Y (the convention); it is re-centred in x/y with its base at
    z = 0. rules: a preset's (packs.py) defaults and rules, matched on the asset id, for placement, layer, ..."""
    from .packs import settings_for

    lib = Path(library_dir).resolve()
    done, skipped = [], []
    for d in sorted((lib / "assets").iterdir()) if (lib / "assets").is_dir() else []:
        raw = manifest.read_yaml(d / "asset.yaml")
        if not raw:
            continue
        if raw.get("fw_asset") == 2 and not overwrite:
            skipped.append({"asset": d.name, "why": "already fw_asset: 2"})
            continue
        if raw.get("fw_asset") == 2 and (raw.get("import") or {}).get("file"):  # rebuilt from its own source
            s = settings_for(rules, d.name) if rules else {}
            done.append(reimport(d, placement=s.get("placement"), collision=s.get("collision"), layer=s.get("layer")))
            continue
        models = manifest.models_of(raw)
        rel = manifest.model_for(models, None)
        if not rel or not (d / rel).exists():
            skipped.append({"asset": d.name, "why": "no model file"})
            continue
        s = settings_for(rules, d.name) if rules else {}
        src = d / rel
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            _copy_companions(src, tmp_dir, exclude_names={"thumbnail.png"})
            try:
                r = import_asset(
                    tmp_dir / src.name,
                    library_dir=lib,
                    asset_id=d.name,
                    name=raw.get("name"),
                    category=s.get("category", raw.get("category", "general")),
                    tags=raw.get("tags"),
                    up=raw.get("up_axis")
                    if src.suffix.lower() not in (".usd", ".usda", ".usdc", ".glb", ".gltf")
                    else None,
                    front=raw.get("front", "-Y"),
                    placement=s.get("placement", raw.get("placement", "floor")),
                    collision=s.get("collision", raw.get("collision")),
                    static=raw.get("static", True),
                    mass=raw.get("mass"),
                    surface_height=raw.get("surface_height")
                    if s.get("surface_height") is None
                    else s["surface_height"],
                    layer=s.get("layer", raw.get("layer")),
                    license=raw.get("license") or (rules or {}).get("license"),
                    source=(
                        raw.get("source")
                        if isinstance(raw.get("source"), dict)
                        else ({"text": raw["source"]} if raw.get("source") else None)
                    ),
                    overwrite=True,
                )
            except Exception as e:
                skipped.append({"asset": d.name, "why": f"{type(e).__name__}: {e}"})
                continue
        for old in ("model.usd", "model.usda", "model.usdc", "model.obj", "model.stl"):
            if (d / old).exists() and old not in r["models"].values():
                (d / old).unlink()
        done.append(r)
    return {"library": str(lib), "upgraded": done, "skipped": skipped}
