"""Checking and drawing a world: what `fw-sim world check|render` and the MCP tools run."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .. import world_schema
from . import preview, worldc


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
