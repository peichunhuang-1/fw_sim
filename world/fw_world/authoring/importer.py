"""Importing a 3D model as an asset: brought to fw_sim's conventions (Z up, metres, base at z = 0, centred in x/y,
front facing -Y) and written once for every backend, with its size, thumbnail and four-side views recorded.

<library>/assets/<id>/
    asset.yaml           fw_asset: 2 (manifest.py)
    src/                 the file as given, with those that it was read from: reimport rebuilds everything from it
    model.usdc           Isaac (UsdPreviewSurface per colour)
    model.glb            default (standard glTF: Y up, front +Z)
    mujoco/model.xml     MuJoCo and Genesis (a visual geom per colour, collision geoms)
    parts/<part>/        of a file with joints instead of the models: an asset for each part, with its own asset.yaml and
                         models; `object` in asset.yaml says how they hang together
    thumbnail.png, views.png
"""

from __future__ import annotations

import hashlib
import itertools
import json
import os
import shutil
import tempfile
from collections.abc import Iterator, Sequence

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import numpy as np

from ..core.bodies import as_a_block
from . import copies, export, manifest, preview, solids, world_tools
from .constants import COLLISIONS, FRONTS, PLACEMENTS, QUANTISE_STEPS
from .manifest import sanitize_id
from .mechanism import ITSELF, Part, parts_of
from .mesh import (
    Mesh,
    bbox_list,
    ground_surface,
    guess_unit,
    guess_up,
    joined,
    parse_scale_to,
    to_conventions,
    top_surface,
)
from .model import Joint, Model, Piece, read
from .solids import Solid

PARTS = "parts"  # the folder of an asset with those that it is made of
# What is nothing but a joint between two others weighs so much of what hangs on it, where the file does not say it: the
# less it is, the more that moves as in the file, but with a thousandth it does not stay in its place in Isaac Sim
LIGHT = 0.01
# What nothing slows in its file, neither damping nor friction, gets the damping by which it loses most of its speed in so
# long, be it a gate or a finger. What a world gives where nothing is said suits a door, and a small wheel would not turn;
# with none a chain of small things swings ever faster in the simulators, until all of it blows up
COASTS = 0.5  # s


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
    collision: str | None = None  # else what is usual (_usual)
    joints: bool = True  # what moves in the file is to move
    static: bool = True
    mass: float | None = None  # kg, of all of it; else what the file says
    surface_height: float | str | None = None  # m, or "auto"
    layer: int | None = None
    license: str | None = None
    source: dict[str, Any] | str | None = None
    also: dict[str, Any] = field(default_factory=dict)  # what else asset.yaml says, of which an import knows nothing
    overwrite: bool = False

    def checked(self, src: Path) -> ImportOptions:
        """The same for the model `src`, with its library, id and size worked out."""
        if not src.is_file():
            raise FileNotFoundError(f"model file not found: {src}")
        if self.front not in FRONTS:
            raise ValueError(f"--front must be one of {', '.join(FRONTS)}, got {self.front!r}")
        if self.placement not in PLACEMENTS:
            raise ValueError(f"--placement must be one of {', '.join(PLACEMENTS)}, got {self.placement!r}")
        if self.collision is not None and self.collision not in COLLISIONS:
            raise ValueError(f"--collision must be one of {', '.join(COLLISIONS)}, got {self.collision!r}")
        if self.mass is not None and not self.mass > 0:
            raise ValueError(f"--mass must be above 0 kg, got {self.mass!r}")
        if self.scale is not None and self.scale <= 0:
            raise ValueError(f"--scale must be above 0, got {self.scale!r}")
        if self.scale is not None and self.scale_to:
            raise ValueError("give --scale or --scale-to, not both")
        out = replace(
            self,
            library_dir=Path(self.library_dir).resolve(),
            asset_id=sanitize_id(self.asset_id or src.stem),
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


def _sizing(model: Model, mesh: Mesh, up: str | None, unit: float | None) -> tuple[str, str, float, str]:
    """A file's up axis and its metres per unit, each with where that is from: given, its own word, or a guess."""
    how = "given" if up else "the file" if model.info.up else "a guess"
    metres, why = (float(unit), "given") if unit else guess_unit(mesh, model.info)
    return up or guess_up(mesh, model.info), how, metres, why


def _moves(part: Part, within: str = "") -> Iterator[dict[str, Any]]:
    """What of a model moves, each by its name in a world after that of the asset, and how."""
    for it in part.parts:
        path = f"{within}{it.name}"
        joint = _joint(it.joint, np.zeros(3)) if it.joint else {}
        yield {"name": path, **{k: joint[k] for k in ("type", "range") if k in joint}}
        yield from _moves(it, f"{path}/")


def inspect(
    file: str | Path,
    views_out: str | Path | None = None,
    *,
    up: str | None = None,
    unit: float | None = None,
) -> dict[str, Any]:
    """What a model file is before importing it: its raw size, the up axis and unit it says (or a guess), its size in
    metres once Z is up, how many shapes it says that it collides as (colliders), what moves in it on joints (moves), what
    it weighs if it says so (mass, kg), what of it an import leaves out (warnings), and a picture of its four sides
    (views_out) to tell where its front is. up / unit override what the file says (a model lying on its side in the views
    wants the other up)."""
    src = Path(file).resolve()
    model = read(src)
    mesh = model.mesh
    up, up_from, unit, unit_why = _sizing(model, mesh, up, unit)
    to, _ = to_conventions(mesh, up=up, unit=unit)
    upright = mesh.moved(to)
    whole, lost = parts_of(model.moved(to))
    out: dict[str, Any] = {
        "file": str(src),
        "faces": len(mesh.faces),
        "raw_size": _rounded(mesh.size, 3),
        "up": up,
        "up_from": up_from,
        "meters_per_unit": unit,
        "unit_from": unit_why,
        "size_m": _rounded(upright.size, 3),
        "colors": len({tuple(c) for c in (mesh.face_rgb * QUANTISE_STEPS).round().tolist()}),
        "colliders": sum(it.collides is not None for it in model.pieces),
        "moves": list(_moves(whole)),
        "mass": _mass_of(model),
        "warnings": [*model.left_out, *lost],
    }
    if views_out:
        preview.side_views(views_out, upright, title=src.name, up_note=f"up {up} ({up_from}), {unit_why}")
        out["views"] = str(Path(views_out).resolve())
    out["hint"] = (
        "Look at views: the panel showing the model's front names --front (-Y, +X, +Y or -X). Size it with "
        "--scale-to height=<m> (or width / depth / max) to a real-world size, or --scale <factor>."
    )
    return out


# -- writing an asset --------------------------------------------------------------------------------------------------

# What asset.yaml says of an asset that is one model: of one that is made of parts it is in the asset.yaml of a part
_OF_ONE_MODEL = ("model", "bbox", "static", "mass", "collision", "collision_boxes", "surface_height", "layer")
_WRITTEN = ("model.usdc", "model.glb", "mujoco", PARTS)  # what an import puts beside asset.yaml, or did before
_BEING_MADE = ".new-"  # what the folder begins with in which it does that
_AXES = {"up_axis": "Z", "front": "-Y"}


def _rounded(values: Any, digits: int = 5) -> list[float | int]:
    """Numbers as a hand would write them: no 0.0, and no -0."""
    all_ = [round(float(v), digits) for v in values]
    return [int(v) if v == int(v) else v for v in all_]


def _in_six(value: float) -> float | int:
    """The same in six figures, however small it is."""
    out = float(f"{value:.6g}")
    return int(out) if out == int(out) else out


def _mass_of(model: Model) -> float | None:
    """What a file says that all of it weighs (kg)."""
    return _in_six(sum(body.mass or 0.0 for body in model.bodies.values())) or None


def _solids(pieces: Sequence[Piece], collision: str, own: bool, filled: list[Mesh]) -> list[Solid]:
    """What pieces collide as. `own`: their file says it, to which `collision: pieces` leaves it. `filled`: gets those
    that are hollow and are not to be here (solids.decomposed)."""
    if collision != "pieces" or not own:
        return solids.of_meshes([it.mesh for it in pieces if it.seen], collision, filled)

    def of(it: Piece) -> list[Solid]:
        if isinstance(it.collides, Solid):
            return [it.collides.settled()]
        return [solids.hull(it.mesh.verts)] if it.collides == "hull" else solids.decomposed(it.mesh, filled)

    return list(itertools.chain(*solids.each_of(of, (it for it in pieces if it.collides))))


def _write_model(asset_dir: Path, name: str, mesh: Mesh, hits: Sequence[Solid], collision: str) -> dict[str, Any]:
    """Writes every backend's model; returns what asset.yaml says of them."""
    asset_dir.mkdir(parents=True, exist_ok=True)
    export.write_usd(asset_dir / "model.usdc", mesh, hits)
    export.write_glb(asset_dir / "model.glb", mesh)
    export.write_mjcf(asset_dir / "mujoco", mesh, name=name, solids=hits)
    mjcf = "mujoco/model.xml"
    boxes = [it.reach for it in hits]
    all_of_it = len(boxes) == 1 and np.allclose(boxes[0], [mesh.lo, mesh.hi], atol=1e-3)
    return {
        "model": {"default": "model.glb", "isaac": "model.usdc", "mujoco": mjcf, "genesis": mjcf},
        "bbox": bbox_list(mesh),
        "collision": collision if hits else "none",
        **({} if all_of_it or not hits else {"collision_boxes": [_rounded(it.ravel(), 4) for it in boxes]}),
    }


def _stands_on(o: ImportOptions, mesh: Mesh, base: float = 0.0) -> dict[str, Any]:
    """What asset.yaml says of what stands on a model, whose base is so far above that of all of the asset (m)."""
    out: dict[str, Any] = {}
    if o.surface_height == "auto":
        out["surface_height"] = round(top_surface(mesh), 3)
    elif o.surface_height is not None:
        out["surface_height"] = round(float(o.surface_height) - base, 5)
    elif o.placement == "ground":
        out["surface_height"] = round(ground_surface(mesh), 3)  # sunk to this: a road's asphalt just above the floor
    if o.layer is not None or o.placement == "ground":
        out["layer"] = 1 if o.layer is None else o.layer
    return out


def _joint(joint: Joint, origin: np.ndarray) -> dict[str, Any]:
    """A joint as world.yaml writes it, of an object that has its origin there. What it is without a word is left out."""
    out: dict[str, Any] = {"type": joint.kind}
    if (axis := _rounded(joint.axis, 6)) != [0, 0, 1]:
        out["axis"] = axis
    if joint.kind == "hinge" and any(at := _rounded(joint.at - origin)):  # where a slide is changes nothing
        out["at"] = at
    nearest, start, rest = 0.0, joint.drawn, joint.rest
    if joint.range:
        out["range"] = _rounded(joint.range)
        nearest = min(max(0.0, joint.range[0]), joint.range[1])
    [nearest, start, rest] = _rounded([nearest, start, rest])
    if start != nearest:
        out["start"] = start
    out["damping"] = _in_six(max(joint.damping, 0.0))  # none, too: without a word a world has some
    if joint.friction > 0:
        out["friction"] = _in_six(joint.friction)
    if joint.stiffness > 0:
        out["stiffness"] = _in_six(joint.stiffness)
        if rest != nearest:
            out["rest"] = rest
    return out


def _write_parts(asset_dir: Path, whole: Part, o: ImportOptions, own: bool, filled: list[Mesh]) -> dict[str, Any]:
    """Writes an asset for each part of a model; returns what asset.yaml says of all of it (object)."""
    parts = list(whole.tree())
    of_each = solids.each_of(lambda part: _solids(part.pieces, str(o.collision), own, filled), parts)
    hits = {part.name: some for part, some in zip(parts, of_each)}
    mass = {part.name: part.mass for part in parts}
    if o.mass is not None:  # each has its share: of what the file says, or of what they hold
        full = {name: of or solids.DENSITY * sum(it.volume for it in hits[name]) for name, of in mass.items()}
        all_ = sum(full.values())
        mass = {name: o.mass * of / all_ if all_ else None for name, of in full.items()}
    blocks: dict[str, tuple[float, np.ndarray, np.ndarray]] = {}  # as_a_block of each
    for part in reversed(parts):  # what hangs on it comes after it
        if not part.pieces and not mass[part.name]:
            mass[part.name] = LIGHT * sum(blocks[it.name][0] for on_it in part.parts for it in on_it.tree())
        at = part.joint.at if part.joint else np.zeros(3)
        ends = [it.reach for it in hits[part.name]] or [(it.mesh.lo, it.mesh.hi) for it in part.pieces] or [(at, at)]
        of = mass[part.name] or solids.DENSITY * sum(it.volume for it in hits[part.name])
        blocks[part.name] = as_a_block(np.min(ends, axis=(0, 1)), np.max(ends, axis=(0, 1)), of)

    def slowed(joint: Joint, part: Part) -> Joint:
        """With what slows it where the file has nothing that does (COASTS): by the mass of all that is on it, or the
        inertia of that about its axis."""
        if joint.damping > 0 or joint.friction > 0:
            return joint
        moves = 0.0
        for of, middle, inertia in (blocks[it.name] for it in part.tree()):
            arm = np.cross(middle - joint.at, joint.axis)
            moves += of if joint.kind == "slide" else float(joint.axis**2 @ inertia + of * arm @ arm)
        return replace(joint, damping=float(f"{moves / COASTS:.3g}"))

    def made(part: Part) -> tuple[dict[str, Any], np.ndarray]:
        """The model of a part, and where its origin is in all of it; a part that is nothing but a joint has none."""
        look = joined([it.mesh for it in part.pieces if it.seen] or [it.mesh for it in part.pieces])
        if not len(look.faces):
            return {}, np.array(_rounded(part.joint.at if part.joint else np.zeros(3)))
        origin = np.array(_rounded([*(look.lo + look.hi)[:2] / 2, look.lo[2]]))
        away = np.eye(4)
        away[3, :3] = -origin
        folder, look = asset_dir / PARTS / part.name, look.moved(away)
        about = _write_model(folder, part.name, look, [it.moved(away) for it in hits[part.name]], str(o.collision))
        name = part.name.replace("_", " ").title()
        of = mass[part.name]
        on = _stands_on(o, look, float(origin[2])) if part is whole else {}
        said = {"mass": _in_six(of)} if of else {}
        manifest.write_asset(folder, {"fw_asset": manifest.FW_ASSET, "name": name, **about, **on, **said, **_AXES})
        return {"asset": f"./{PARTS}/{part.name}"}, origin

    def written(part: Part, around: np.ndarray) -> dict[str, Any]:
        """A part as an object in the frame of what it hangs on, which has its origin there."""
        model, origin = made(part)
        place: dict[str, Any] = {"position": _rounded(origin - around)}
        if part.joint:
            place["joint"] = _joint(slowed(part.joint, part), origin)
        if not model and (of := mass[part.name]):
            place["mass"] = _in_six(of)
        if not part.parts:
            return {**model, **place}
        itself = {ITSELF: {**model, "position": [0, 0, 0]}} if model else {}
        return {**place, "group": {**itself, **{it.name: written(it, origin) for it in part.parts}}}

    base, origin = made(whole)
    group = {whole.name: {**base, "position": _rounded(origin)}} if base else {}
    group |= {it.name: written(it, np.zeros(3)) for it in whole.parts}
    return {"object": {**({} if o.static else {"static": False}), "group": group}}


def _usual(placement: str, in_pieces: bool = False) -> str:
    """How something collides when nobody has asked for anything. `in_pieces`: it has parts that move, or its file says
    itself what of it collides."""
    return "none" if placement == "ground" else "pieces" if in_pieces else "box"


def _by_hand(asset_dir: Path, raw: dict[str, Any]) -> bool:
    """Whether what an import made of parts has been changed since."""
    return "object" in raw and (raw.get("import") or {}).get("made") != _made(asset_dir, raw["object"])


def _made(asset_dir: Path, object_: Any) -> str:
    """What tells an asset that is made of parts from the same with something changed."""
    h = hashlib.sha256(json.dumps(object_, sort_keys=True).encode())
    for f in sorted((asset_dir / PARTS).glob("*/asset.yaml")):
        h.update(f"{f.parent.name}\0".encode() + f.read_bytes())
    return h.hexdigest()[:16]


@contextmanager
def _asset_lock(asset_dir: Path) -> Iterator[None]:
    """Per-asset advisory file lock so concurrent imports never clobber each other. The locks are the user's own: beside
    the library they would show in its git status, and in a folder that all share the first user to make it would keep
    the others out."""
    uid = getattr(os, "getuid", lambda: "")()
    lock_dir = Path(os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()) / f"fw_sim_asset_locks-{uid}"
    lock_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = lock_dir.stat()
    if uid != "" and (st.st_uid != uid or st.st_mode & 0o077):
        raise RuntimeError(f"{lock_dir} is not this user's alone: remove it, and it is made anew")
    key = hashlib.sha256(str(asset_dir.resolve()).encode()).hexdigest()[:16]
    lock_path = lock_dir / f"{key}.lock"
    with lock_path.open("a+") as lock_file:
        if fcntl is not None:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if fcntl is not None:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


@contextmanager
def _in_place_of(asset_dir: Path) -> Iterator[Path]:
    """A folder to make an asset in: when that is done, what is in it takes the place of what an import once made. One that
    fails or is broken off leaves that as it was."""
    with _asset_lock(asset_dir):
        asset_dir.mkdir(parents=True, exist_ok=True)
        for left in asset_dir.glob(f"{_BEING_MADE}*"):  # by one that was killed
            shutil.rmtree(left, ignore_errors=True)
        try:
            with tempfile.TemporaryDirectory(prefix=_BEING_MADE, dir=asset_dir) as tmp:
                yield Path(tmp)
                made = list(Path(tmp).iterdir())
                for old in (asset_dir / name for name in {*_WRITTEN, *(it.name for it in made)}):
                    shutil.rmtree(old) if old.is_dir() and not old.is_symlink() else old.unlink(missing_ok=True)
                for it in made:
                    it.replace(asset_dir / it.name)
        finally:
            if asset_dir.exists() and not any(asset_dir.iterdir()):
                asset_dir.rmdir()


def _about(asset_dir: Path, src: Path, o: ImportOptions, factor: float) -> dict[str, Any]:
    """What asset.yaml says of an asset imported from `src`, its own copy of the file, with the options as used, whatever it
    is made of."""
    m: dict[str, Any] = {
        "fw_asset": manifest.FW_ASSET,
        "name": o.name or str(o.asset_id).replace("_", " ").title(),
        "category": o.category,
        "tags": o.tags,
        **_AXES,
        "placement": o.placement,
        "import": {
            "file": src.relative_to(asset_dir).as_posix(),
            "sha256": _sha256(src),
            "src_up": o.up,
            "meters_per_unit": o.unit,
            "front": o.front,
            **({"scale": o.scale} if o.scale is not None else {}),
            **({"scale_to": o.scale_to} if o.scale_to else {}),
            "factor": round(float(factor), 6),
            **({} if o.joints else {"joints": False}),
        },
    }
    if o.license:
        m["license"] = o.license
    if o.source:
        m["source"] = o.source if isinstance(o.source, dict) else {"url": o.source}
    return m


def import_asset(file: str | Path, options: ImportOptions) -> dict[str, Any]:
    """Imports one model into <library>/assets/<id>; returns {ref, dir, bbox, models, moves, thumbnail, views,
    warnings}."""
    src = Path(file).resolve()
    o = options.checked(src)
    raw = read(src)
    up, up_from, unit, _ = _sizing(raw, raw.mesh, o.up, o.unit)
    scale_to = parse_scale_to(o.scale_to)
    to, factor = to_conventions(raw.mesh, up=up, unit=unit, scale=o.scale, scale_to=scale_to, front=o.front)
    model = raw.moved(to)
    mesh = model.mesh
    whole, lost = parts_of(model) if o.joints else (None, [])
    in_parts = whole is not None and bool(whole.parts)
    own = any(it.collides is not None for it in model.pieces)
    usual = _usual(o.placement, in_parts or own)
    asked, o = o.collision, replace(o, up=up, unit=unit, collision=o.collision or usual)

    manifest.ensure_library(Path(o.library_dir), o.ref.split("/")[0], description="Imported with fw-sim asset import")
    filled: list[Mesh] = []
    with _in_place_of(o.asset_dir) as d:
        about = _about(d, copies.copy(src, raw, d / "src"), o, factor)
        if whole is not None and in_parts:
            about |= {**_write_parts(d, whole, o, own, filled), "bbox": bbox_list(mesh)}
            given = {"collision": o.collision, "mass": o.mass, "surface_height": o.surface_height, "layer": o.layer}
            about["import"] |= {k: v for k, v in given.items() if v is not None}
            about["import"]["made"] = _made(d, about["object"])
        else:
            hits = _solids(model.pieces, str(o.collision), own, filled)
            about |= {**_write_model(d, str(o.asset_id), mesh, hits, str(o.collision)), **_stands_on(o, mesh)}
            about |= {"static": o.static, **({"mass": mass} if (mass := o.mass or _mass_of(model)) else {})}
            about["import"] |= {"collision": asked} if asked not in (None, usual) else {}
        preview.thumbnail(d / "thumbnail.png", mesh)
        preview.side_views(d / "views.png", mesh, title=str(o.asset_id))
        manifest.write_asset(d, {**o.also, **about})
    warnings = [*model.left_out, *lost]
    if filled:
        warnings.append("what is hollow collides as if it were filled: CoACD is not installed (pip install coacd)")
    if max(about["bbox"]) > 200 or max(about["bbox"]) < 0.01:
        warnings.append(f"size {about['bbox']} m looks wrong: give --scale-to height=<m> or --unit")
    if up_from == "a guess":
        warnings.append(f"the file does not say its up axis: guessed {up}; check views.png, pass --up if wrong")
    return {
        "ref": o.ref,
        "dir": str(o.asset_dir),
        "bbox": about["bbox"],
        "models": about.get("model", {}),
        "moves": list(_moves(whole)) if whole is not None else [],
        "front": "-Y",
        "placement": o.placement,
        "surface_height": about.get("surface_height"),
        "collision": o.collision,
        "thumbnail": str(o.asset_dir / "thumbnail.png"),
        "views": str(o.asset_dir / "views.png"),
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
    source, placement = raw.get("source"), raw.get("placement", "floor")
    about, static = raw, raw.get("static", True)
    if "object" in raw:
        about, static = raw.get("import") or {}, raw["object"].get("static", True)
    collision = (raw.get("import") or {}).get("collision")
    if collision is None and raw.get("collision") != _usual(placement):
        collision = raw.get("collision")  # not what an import does by itself: it was asked for
    return ImportOptions(
        **_place(asset_dir),
        name=raw.get("name"),
        category=raw.get("category", "general"),
        tags=raw.get("tags") or [],
        placement=placement,
        collision=collision,
        static=static,
        mass=about.get("mass"),
        surface_height=about.get("surface_height"),
        layer=about.get("layer"),
        license=raw.get("license"),
        source=source if isinstance(source, dict) or not source else {"text": source},
        also={k: v for k, v in raw.items() if k not in (*_OF_ONE_MODEL, "object")},
        overwrite=True,
    )


BY_HAND = "what it is made of was changed since it was imported"


def _given(changes: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in changes.items() if v is not None}


def reimport(asset_dir: str | Path, **changes: Any) -> dict[str, Any]:
    """Rebuilds an imported asset from its src/ file with its recorded settings, some of them changed (front,
    scale, scale_to, up, unit, collision, placement, joints, ...; None: as recorded). Not one that is made of parts of
    which a hand has changed something: that would be lost."""
    d = Path(asset_dir).resolve()
    raw = manifest.read_yaml(d / "asset.yaml")
    imp = raw.get("import") or {}
    if not imp.get("file") or not (d / imp["file"]).exists():
        raise ValueError(f"the file it was imported from is not there: {imp.get('file') or 'none is recorded'}")
    if _by_hand(d, raw):
        raise ValueError(f"{BY_HAND}: import {imp['file']} again with --overwrite to lose that")
    changes = _given(changes)
    sized = "scale" in changes or "scale_to" in changes  # one takes the other's place
    options = replace(
        _recorded(raw, d),
        up=imp.get("src_up"),
        unit=imp.get("meters_per_unit"),
        scale=None if sized else imp.get("scale"),
        scale_to=None if sized else imp.get("scale_to"),
        front=imp.get("front", "-Y"),
        joints=imp.get("joints", True),
    )
    with tempfile.TemporaryDirectory() as tmp:  # src/ is rewritten: import from a copy, companions and all
        rel = Path(imp["file"])
        if rel.parent.parts:
            top = Path(rel.parent.parts[0])
            shutil.copytree(d / top, Path(tmp) / top, dirs_exist_ok=True)
        else:
            shutil.copy2(d / rel, Path(tmp) / rel.name)
        return import_asset(Path(tmp) / rel, replace(options, **changes))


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
    if _imported(raw):
        return BY_HAND if _by_hand(asset_dir, raw) else None
    if len(manifest.models_of(raw)) > 1:
        return "not imported: its models are somebody's own"
    return None


def _rebuild(
    asset_dir: Path, raw: dict[str, Any], rules: dict[str, Any], assets_root: str | None = None
) -> dict[str, Any]:
    """An asset of a library anew: from its src/, or from the one model of one that was never imported. That is taken as
    already facing -Y (the convention); it is re-centred in x/y with its base at z = 0. Of one that is made of others
    the pictures."""
    from .packs import settings_for

    settings = _given(settings_for(rules, asset_dir.name))
    if _imported(raw):
        return reimport(asset_dir, **{k: settings.get(k) for k in ("placement", "collision", "layer")})
    if "object" in raw:
        return world_tools.draw_asset(asset_dir, assets_root=assets_root)
    rel = manifest.model_for(manifest.models_of(raw), None)
    if not rel or not (asset_dir / rel).exists():
        raise ValueError("no model file")
    src = asset_dir / rel
    model = read(src)
    own = {  # what the asset says of itself comes before the preset's rules, which are about the kit's own files
        "up": None if model.info.up else raw.get("up_axis"),
        "front": raw.get("front", "-Y"),
        "license": raw.get("license") or rules.get("license"),
    }
    options = replace(_recorded(raw, asset_dir), **{**settings, **own})
    with tempfile.TemporaryDirectory() as tmp:
        r = import_asset(copies.copy(src, model, Path(tmp)), options)
    for old in ("model.usd", "model.usda", "model.usdc", "model.obj", "model.stl"):
        if (asset_dir / old).exists() and old not in r["models"].values():
            (asset_dir / old).unlink()
    return r


def _assets_in(folder: Path) -> Iterator[Path]:
    """The folders of the assets in one, each after those that it is made of; an import makes these itself."""
    for d in sorted(folder.iterdir()) if folder.is_dir() else []:
        if not _imported(manifest.read_yaml(d / "asset.yaml")):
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
