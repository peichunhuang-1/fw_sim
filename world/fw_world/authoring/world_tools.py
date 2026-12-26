"""Checking and drawing a world, or an asset as a world has it, and saving things of a world as an asset: what `fw-sim
world check|render`, `fw-sim asset draw|save` and the MCP tools run."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from .. import world_schema
from . import manifest, preview, worldc
from .mesh import bbox_list


def check(
    world_yaml: str | Path,
    *,
    backend: str | None = None,
    assets_root: str | None = None,
    robots_root: str | None = None,
) -> dict[str, Any]:
    """world.yaml as the extension reads it (schema, layout, assets, files, robots) and lints it (overlaps, walls,
    spawn points, floating or sunk objects), then the WorldIR as the world server checks it (world_schema.world_spec)."""
    f = str(Path(world_yaml).resolve())
    res = worldc.run("check", f, assets_root=assets_root, robots_root=robots_root, backend=backend)
    if res.get("errors") and any(e.get("code") in ("schema", "layout") for e in res["errors"]):
        return res
    try:
        ir = worldc.run("wire", f, assets_root=assets_root, robots_root=robots_root, backend=backend)
        ir.pop("_sources", None)
        world_schema.world_spec(ir)
    except (ValueError, worldc.WorldcError) as e:
        res.setdefault("errors", []).append(
            {"severity": "error", "code": "world_server", "message": f"the world server refuses it: {e}", "objects": []}
        )
        res["ok"] = False
    return res


def flagged_names(res: dict[str, Any]) -> set[str]:
    out: set[str] = set()
    for d in [*res.get("errors", []), *res.get("warnings", [])]:
        out.update(d.get("objects") or [])
    return out


def render(
    world_yaml: str | Path,
    out: str | Path,
    *,
    view: str = "top",
    azimuth: float | None = None,
    elevation: float | None = None,
    backend: str | None = "isaac",
    assets_root: str | None = None,
    mark_problems: bool = True,
    labels: bool | None = None,
    extent: tuple[float, float, float, float] | None = None,
) -> dict[str, Any]:
    """A picture of the world (no simulator: its objects' meshes and boxes, orthographic), problems outlined in red.
    backend picks which of an asset's models to draw (isaac: the USD, Z up)."""
    f = str(Path(world_yaml).resolve())
    ir = worldc.run("wire", f, assets_root=assets_root, backend=backend)
    flagged: set[str] = set()
    res: dict[str, Any] = {}
    if mark_problems:
        res = worldc.run("check", f, assets_root=assets_root, backend=backend)
        objects = ir.get("objects") or {}
        flagged = {name for name in flagged_names(res) if name.split("/")[0] in objects}  # a view is not in the picture
    problems = preview.render_world(
        ir, out, view=view, azimuth=azimuth, elevation=elevation, flagged=flagged, labels=labels, extent=extent
    )
    return {
        "image": str(Path(out).resolve()),
        "view": view if azimuth is None else {"azimuth": azimuth, "elevation": elevation},
        "not_drawn": problems,
        "problems": len(res.get("errors", [])) + len(res.get("warnings", [])),
        "flagged": sorted(flagged),
    }


def draw_asset(asset_dir: str | Path, *, assets_root: str | None = None) -> dict[str, Any]:
    """Makes the pictures of an asset anew, from its folder in a library: as all of it is in a world. What it is made of
    is looked for beside that library and, where that is one of a world's, among those of all worlds (assets_root)."""
    d = Path(os.path.abspath(asset_dir))  # of a library that is linked, where it is linked
    libraries = d.parents[2]
    ref = f"{manifest.library_name(d.parents[1])}/{d.name}"
    world = str(libraries.parent) if libraries.name == "libraries" else None
    root = assets_root if world else str(libraries)
    ir = worldc.run("wire", asset=ref, world=world, assets_root=root, backend="isaac")
    scene, not_drawn = preview.world_scene(ir, labels=False)
    if not scene.tris:
        raise ValueError(f"{ref} has nothing in it that can be drawn: {'; '.join(not_drawn)}")
    mesh = scene.mesh()
    pictures = {"thumbnail": d / "thumbnail.png", "views": d / "views.png"}
    preview.thumbnail(pictures["thumbnail"], mesh)
    preview.side_views(pictures["views"], mesh, title=d.name, below="")
    return {
        "ref": ref,
        "dir": str(d),
        "bbox": bbox_list(mesh),
        "placement": manifest.read_yaml(d / "asset.yaml").get("placement", "floor"),
        **{what: str(file) for what, file in pictures.items()},
        "warnings": [f"not in the pictures: {what}" for what in not_drawn],
    }


def save_asset(
    world_yaml: str | Path,
    things: list[str],
    library_dir: str | Path,
    asset_id: str | None = None,
    *,
    overwrite: bool = False,
    assets_root: str | None = None,
    **about: Any,
) -> dict[str, Any]:
    """Things of a world, by their names, with all that stands in their frames, as one asset of a library, with its
    pictures; about: what its asset.yaml says for those who look for one (name, category, tags, placement). The world
    stays as it is."""
    asked = {
        "things": things,
        "library": os.path.abspath(library_dir),
        "id": asset_id or things[0],
        "replace": overwrite,
        "about": {k: v for k, v in about.items() if v is not None},
    }
    f = str(Path(world_yaml).resolve())
    saved = worldc.run("save", f, json.dumps(asked), assets_root=assets_root)
    left = [f"{one['name']} is not in it: a {one['kind']} can be no part of an asset" for one in saved.pop("left")]
    try:
        drawn = draw_asset(saved["dir"], assets_root=assets_root)
    except (ValueError, OSError, RuntimeError) as e:  # it is an asset for all that
        return {**saved, "warnings": [*left, f"no pictures of it: {e}"]}
    return {**saved, **drawn, "warnings": left + drawn["warnings"]}
