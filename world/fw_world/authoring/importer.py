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
import os
import shutil
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from . import export, manifest, preview, world_tools
from .constants import COLLISIONS, FRONTS, PLACEMENTS, QUANTISE_STEPS
from .manifest import sanitize_id
from .mesh import (
    Mesh,
    SourceInfo,
    bbox_list,
    ground_surface,
    guess_unit,
    guess_up,
    load,
    normalise,
    parse_scale_to,
    top_surface,
)

PARTS = "parts"  # the folder of an asset with those that it is made of
_GLTF_COMPANIONS = (".bin", ".png", ".jpg", ".jpeg", ".webp", ".ktx2")
_FLAT_COMPANIONS = (".mtl", ".bin", ".png", ".jpg", ".jpeg")


@dataclass(frozen=True)
class ImportOptions:
    """How a model becomes an asset. None: left to what the file says, or to what goes with the placement."""

    library_dir: str | Path
    asset_id: str | None = None  # the file's name
    part_of: str | None = None  # the asset that is made of it, in whose folder it is then
    name: str | None = None
    category: str = "general"
    tags: list[str] = field(default_factory=list)
    up: str | None = None  # Y | Z
    unit: float | None = None  # metres per file unit
    scale: float | None = None  # a factor on top, or
    scale_to: str | dict[str, float] | None = None  # its real size (mesh.parse_scale_to)
    front: str = "-Y"  # where its front faces once Z is up
    placement: str = "floor"
    collision: str | None = None  # none for ground, box for the rest
    static: bool = True
    mass: float | None = None
    surface_height: float | str | None = None  # m, or "auto"
    layer: int | None = None
    license: str | None = None
    source: dict[str, Any] | str | None = None
    also: dict[str, Any] = field(default_factory=dict)  # what else asset.yaml says, of which an import knows nothing
    overwrite: bool = False

    def checked(self, src: Path) -> ImportOptions:
        """The same for the model `src`, with its library, id, collision and size worked out."""
        if not src.is_file():
            raise FileNotFoundError(f"model file not found: {src}")
        if self.front not in FRONTS:
            raise ValueError(f"--front must be one of {', '.join(FRONTS)}, got {self.front!r}")
        if self.placement not in PLACEMENTS:
            raise ValueError(f"--placement must be one of {', '.join(PLACEMENTS)}, got {self.placement!r}")
        collision = self.collision if self.collision is not None else "none" if self.placement == "ground" else "box"
        if collision not in COLLISIONS:
            raise ValueError(f"--collision must be one of {', '.join(COLLISIONS)}, got {collision!r}")
        if self.scale is not None and self.scale <= 0:
            raise ValueError(f"--scale must be above 0, got {self.scale!r}")
        if self.scale is not None and self.scale_to:
            raise ValueError("give --scale or --scale-to, not both")
        out = replace(
            self,
            library_dir=Path(self.library_dir).resolve(),
            asset_id=sanitize_id(self.asset_id or src.stem),
            collision=collision,
            scale_to=parse_scale_to(self.scale_to),
        )
        if not self.overwrite and (out.asset_dir / "asset.yaml").exists():
            raise FileExistsError(f"asset {out.ref} exists ({out.asset_dir}): reimport it, or pass --overwrite")
        return out

    @property
    def path(self) -> str:
        """Its folder among the assets of the library, as a reference has it."""
        return f"{self.part_of}/{PARTS}/{self.asset_id}" if self.part_of else str(self.asset_id)

    @property
    def asset_dir(self) -> Path:
        return Path(self.library_dir) / "assets" / self.path

    @property
    def ref(self) -> str:
        return f"{manifest.library_name(Path(self.library_dir))}/{self.path}"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _copy_companions(src: Path, dst_dir: Path, *, beside: bool = False) -> None:
    """Copies a model and the textures, materials and buffers that go with it into `dst_dir`. `beside`: also what
    lies beside a model of a kind that names no companions (a v1 asset's folder)."""
    shutil.copy2(src, dst_dir / src.name)
    suffix = src.suffix.lower()
    if suffix == ".gltf":
        found = [f for f in src.parent.rglob("*") if f.suffix.lower() in _GLTF_COMPANIONS]
    elif suffix == ".obj" or beside:
        found = [f for f in src.parent.iterdir() if f.suffix.lower() in _FLAT_COMPANIONS]
    else:
        return
    for f in found:
        if f != src and f.is_file() and not (beside and f.name == "thumbnail.png"):
            dest = dst_dir / f.relative_to(src.parent)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, dest)


def _left_out(info: SourceInfo) -> list[str]:
    """What an import would lose of a model, as warnings."""
    n = len(info.joints)
    if not n:
        return []
    names = ", ".join(info.joints[:5]) + (", ..." if n > 5 else "")
    return [
        f"{n} joint{'s' if n > 1 else ''} in it ({names}), which an import leaves out: it becomes one solid piece, and "
        "nothing of it moves. To keep them place the file itself (file: in world.yaml; a USD one in Isaac only), or a "
        "URDF of it."
    ]


def inspect(
    file: str | Path,
    views_out: str | Path | None = None,
    *,
    up: str | None = None,
    unit: float | None = None,
) -> dict[str, Any]:
    """What a model file is before importing it: its raw size, the up axis and unit it says (or a guess), its size in
    metres once Z is up, what of it an import leaves out (warnings), and a picture of its four sides (views_out) to tell
    where its front is. up / unit override what the file says (a model lying on its side in the views wants the other
    up)."""
    src = Path(file).resolve()
    mesh, info = load(src)
    given_up = up
    up = up or guess_up(mesh, info)
    if unit:
        unit_why = "given"
    else:
        unit, unit_why = guess_unit(mesh, info)
    upright, _ = normalise(mesh, up=up, unit=unit)
    out: dict[str, Any] = {
        "file": str(src),
        "faces": len(mesh.faces),
        "raw_size": bbox_list(mesh),
        "up": up,
        "up_from": "given" if given_up else "the file" if info.up else "a guess",
        "meters_per_unit": unit,
        "unit_from": unit_why,
        "size_m": bbox_list(upright),
        "colors": len({tuple(c) for c in (mesh.face_rgb * QUANTISE_STEPS).round().tolist()}),
        "warnings": _left_out(info),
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


def _manifest(src: Path, o: ImportOptions, mesh: Mesh, factor: float, models: dict[str, str]) -> dict[str, Any]:
    """The asset.yaml of `mesh`, imported from `src` with the options as used."""
    m: dict[str, Any] = {
        "fw_asset": manifest.FW_ASSET,
        "name": o.name or str(o.asset_id).replace("_", " ").title(),
        "category": o.category,
        "tags": o.tags,
        "model": models,
        "bbox": bbox_list(mesh),
        "up_axis": "Z",
        "front": "-Y",
        "placement": o.placement,
        "static": o.static,
        "collision": o.collision,
        "import": {
            "file": f"src/{src.name}",
            "sha256": _sha256(src),
            "src_up": o.up,
            "meters_per_unit": o.unit,
            "front": o.front,
            **({"scale": o.scale} if o.scale is not None else {}),
            **({"scale_to": o.scale_to} if o.scale_to else {}),
            "factor": round(float(factor), 6),
        },
    }
    if o.mass is not None:
        m["mass"] = o.mass
    if o.surface_height == "auto":
        m["surface_height"] = round(top_surface(mesh), 3)
    elif o.surface_height is not None:
        m["surface_height"] = float(o.surface_height)
    elif o.placement == "ground":
        m["surface_height"] = round(ground_surface(mesh), 3)  # sunk to this: a road's asphalt just above the floor
    if o.layer is not None or o.placement == "ground":
        m["layer"] = 1 if o.layer is None else o.layer
    if o.license:
        m["license"] = o.license
    if o.source:
        m["source"] = o.source if isinstance(o.source, dict) else {"url": o.source}
    return {**o.also, **m}


def import_asset(file: str | Path, options: ImportOptions) -> dict[str, Any]:
    """Imports one model into <library>/assets/<id>; returns {ref, dir, bbox, models, thumbnail, views, warnings}."""
    src = Path(file).resolve()
    o = options.checked(src)
    raw, info = load(src)
    up = o.up or guess_up(raw, info)
    o = replace(o, up=up, unit=float(o.unit if o.unit is not None else guess_unit(raw, info)[0]))
    scale_to = parse_scale_to(o.scale_to)
    mesh, factor = normalise(raw, up=up, unit=o.unit or 1.0, scale=o.scale, scale_to=scale_to, front=o.front)

    manifest.ensure_library(Path(o.library_dir), o.ref.split("/")[0], description="Imported with fw-sim asset import")
    d = o.asset_dir
    d.mkdir(parents=True, exist_ok=True)
    src_dir = d / "src"
    if src.parent != src_dir.resolve():
        if src_dir.exists():
            shutil.rmtree(src_dir)
        src_dir.mkdir()
        _copy_companions(src, src_dir)

    models = _build(d, mesh, asset_id=str(o.asset_id), collision=str(o.collision))
    m = _manifest(src, o, mesh, factor, models)
    manifest.write_asset(d, m)
    bbox = m["bbox"]
    warnings = _left_out(info)
    if max(bbox) > 200 or max(bbox) < 0.01:
        warnings.append(f"size {bbox} m looks wrong: give --scale-to height=<m> or --unit")
    if not info.up and not options.up:
        warnings.append(f"the file does not say its up axis: guessed {up}; check views.png, pass --up if wrong")
    return {
        "ref": o.ref,
        "dir": str(d),
        "bbox": bbox,
        "models": models,
        "front": "-Y",
        "placement": o.placement,
        "surface_height": m.get("surface_height"),
        "collision": o.collision,
        "thumbnail": str(d / "thumbnail.png"),
        "views": str(d / "views.png"),
        "warnings": warnings,
    }


def _place(asset_dir: Path) -> dict[str, Any]:
    """Where an asset's folder is, as the options that import to there."""
    if asset_dir.parent.name != PARTS:
        return {"library_dir": asset_dir.parents[1], "asset_id": asset_dir.name}
    whole = ImportOptions(**_place(asset_dir.parents[1]))
    return {"library_dir": whole.library_dir, "asset_id": asset_dir.name, "part_of": whole.path}


def _recorded(raw: dict[str, Any], asset_dir: Path) -> ImportOptions:
    """What the asset.yaml in a folder says of the asset, as the options that import it again."""
    source = raw.get("source")
    return ImportOptions(
        **_place(asset_dir),
        name=raw.get("name"),
        category=raw.get("category", "general"),
        tags=raw.get("tags") or [],
        placement=raw.get("placement", "floor"),
        collision=raw.get("collision"),
        static=raw.get("static", True),
        mass=raw.get("mass"),
        surface_height=raw.get("surface_height"),
        layer=raw.get("layer"),
        license=raw.get("license"),
        source=source if isinstance(source, dict) or not source else {"text": source},
        also=raw,
        overwrite=True,
    )


def _given(changes: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in changes.items() if v is not None}


def reimport(asset_dir: str | Path, **changes: Any) -> dict[str, Any]:
    """Rebuilds an imported asset from its src/ file with its recorded settings, some of them changed (front,
    scale, scale_to, up, unit, collision, placement, ...; None: as recorded)."""
    d = Path(asset_dir).resolve()
    raw = manifest.read_yaml(d / "asset.yaml")
    imp = raw.get("import") or {}
    if not imp.get("file") or not (d / imp["file"]).exists():
        raise ValueError(f"the file it was imported from is not there: {imp.get('file') or 'none is recorded'}")
    changes = _given(changes)
    sized = "scale" in changes or "scale_to" in changes  # one takes the other's place
    options = replace(
        _recorded(raw, d),
        up=imp.get("src_up"),
        unit=imp.get("meters_per_unit"),
        scale=None if sized else imp.get("scale"),
        scale_to=None if sized else imp.get("scale_to"),
        front=imp.get("front", "-Y"),
    )
    src = d / imp["file"]
    with tempfile.TemporaryDirectory() as tmp:  # src/ is rewritten: import from a copy, companions and all
        copy = Path(tmp) / "src"
        shutil.copytree(src.parent, copy)
        return import_asset(copy / src.name, replace(options, **changes))


def _imported(raw: dict[str, Any]) -> bool:
    return raw.get("fw_asset") == manifest.FW_ASSET and bool((raw.get("import") or {}).get("file"))


def _left_alone(raw: dict[str, Any], asset_dir: Path, overwrite: bool) -> str | None:
    """Why an asset of a library is not rebuilt; None: it is."""
    if asset_dir.parent.name == PARTS and not _imported(raw):
        return "not imported: the asset that is made of it places it by its model's own origin"
    if raw.get("fw_asset") != manifest.FW_ASSET and "object" not in raw:
        return None
    if not overwrite:
        return "already fw_asset: 2"
    if not _imported(raw) and len(manifest.models_of(raw)) > 1:
        return "not imported: its models are somebody's own"
    return None


def _rebuild(
    asset_dir: Path, raw: dict[str, Any], rules: dict[str, Any], assets_root: str | None = None
) -> dict[str, Any]:
    """An asset of a library anew: from its src/, or from the one model of one that was never imported. That is taken as
    already facing -Y (the convention); it is re-centred in x/y with its base at z = 0. Of one that is made of others
    the pictures."""
    from .packs import settings_for

    if "object" in raw:
        return world_tools.draw_asset(asset_dir, assets_root=assets_root)
    settings = _given(settings_for(rules, asset_dir.name))
    if _imported(raw):
        return reimport(asset_dir, **{k: settings.get(k) for k in ("placement", "collision", "layer")})
    rel = manifest.model_for(manifest.models_of(raw), None)
    if not rel or not (asset_dir / rel).exists():
        raise ValueError("no model file")
    src = asset_dir / rel
    says_up = src.suffix.lower() in (".usd", ".usda", ".usdc", ".glb", ".gltf")
    own = {  # what the asset says of itself comes before the preset's rules, which are about the kit's own files
        "up": None if says_up else raw.get("up_axis"),
        "front": raw.get("front", "-Y"),
        "license": raw.get("license") or rules.get("license"),
    }
    options = replace(_recorded(raw, asset_dir), **{**settings, **own})
    with tempfile.TemporaryDirectory() as tmp:
        _copy_companions(src, Path(tmp), beside=True)
        r = import_asset(Path(tmp) / src.name, options)
    for old in ("model.usd", "model.usda", "model.usdc", "model.obj", "model.stl"):
        if (asset_dir / old).exists() and old not in r["models"].values():
            (asset_dir / old).unlink()
    return r


def _assets_in(folder: Path) -> Iterator[Path]:
    """The folders of the assets in one, each after those that it is made of."""
    for d in sorted(folder.iterdir()) if folder.is_dir() else []:
        yield from _assets_in(d / PARTS)
        if (d / "asset.yaml").exists():
            yield d


def upgrade(
    library_dir: str | Path,
    *,
    rules: dict[str, Any] | None = None,
    overwrite: bool = False,
    assets_root: str | None = None,
) -> dict[str, Any]:
    """Rebuilds a library's v1 assets (one model, maybe for one backend) as v2: every backend's model, views, placement.
    overwrite: the v2 ones too, as the importer makes them now, but for those whose models are not an import's; of one
    that is made of others, those, and then its pictures (assets_root: where else they are looked for). rules: a preset's
    (packs.py) defaults and rules, matched on the asset id, for placement, layer, ... One that cannot be rebuilt is in
    `failed`, and the others go on."""
    lib = Path(os.path.abspath(library_dir))  # of one that is linked, where it is linked: beside others
    done, skipped, failed = [], [], []
    for d in _assets_in(lib / "assets"):
        raw = manifest.read_yaml(d / "asset.yaml")
        if not raw:
            continue
        name = d.relative_to(lib / "assets").as_posix()
        if why := _left_alone(raw, d, overwrite):
            skipped.append({"asset": name, "why": why})
            continue
        try:
            done.append(_rebuild(d, raw, rules or {}, assets_root))
        except Exception as e:
            failed.append({"asset": name, "why": f"{type(e).__name__}: {e}"})
    return {"library": str(lib), "upgraded": done, "skipped": skipped, "failed": failed}
