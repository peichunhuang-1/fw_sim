"""The fw-sim tools over MCP (stdio): the same functions as the CLI, pictures returned as images so a model can look
at what it built. Start it with `fw-sim mcp` (or `python -m fw_world.authoring mcp`); register it, e.g. .mcp.json:

  {"mcpServers": {"fw-sim": {"command": "<authoring env>/bin/python", "args": ["-m", "fw_world.authoring", "mcp"],
                             "env": {"PYTHONPATH": "<fw_sim>/world"}}}}
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

try:  # mcp 2.x
    from mcp.server.mcpserver import Image, MCPServer  # pyright: ignore[reportMissingImports]
except ImportError:  # mcp 1.x
    from mcp.server.fastmcp import FastMCP as MCPServer  # pyright: ignore[reportMissingImports, reportAttributeAccessIssue]
    from mcp.server.fastmcp import Image  # pyright: ignore[reportMissingImports, reportAttributeAccessIssue]

from . import catalog, importer, world_tools, worldc

INSTRUCTIONS = """Build fw_sim simulation worlds (world.yaml) from 3D assets.
Start with the `guide` tool (the workflow) and `spec` (conventions: Z up, metres, yaw degrees counter-clockwise from +X,
every asset's front faces -Y at yaw 0, an asset's position is its base centre). Then: asset_list to see what can be
placed (sizes, placement, surface heights); asset_inspect + asset_import to add a model (look at its views to pick
--front); write world.yaml (world_set for one entry, or edit the file; `layout:` for roads, rows, rooms, grids;
asset_save for what is to stand in several places); world_check after every change and fix what it reports; world_render
to look at it."""

server = MCPServer("fw-sim", instructions=INSTRUCTIONS)


def _j(x: Any) -> str:
    return json.dumps(x, indent=1, ensure_ascii=False)


@server.tool()
def guide() -> str:
    """How to build a world with these tools, step by step, with examples. Read it first."""
    return catalog.spec_text("guide")


@server.tool()
def spec(topic: str = "conventions") -> str:
    """The rules. topic: conventions (axes, units, yaw, front, positions), world (world.yaml JSON schema), asset
    (asset.yaml schema), layout (roads, rows, rooms, grids, automatic heights), backends (what each backend keeps)."""
    return catalog.spec_text(topic)


@server.tool()
def asset_list(world: str | None = None, category: str | None = None, search: str | None = None) -> str:
    """Installed assets (the world folder's libraries/ and the global ones): ref (for `asset:` in world.yaml),
    bbox [x, y, z] m (centred in x/y, base at z = 0), placement, surface_height (where things stand on it), front.
    parts: what one is made of that is no single model, by the paths that `parts:` takes in world.yaml; what has a joint
    moves."""
    return _j(catalog.list_assets(world, None, category, search))


@server.tool()
def asset_inspect(file: str, up: str | None = None, unit: float | None = None) -> list[Any]:
    """A model file (glTF, OBJ, STL, PLY, Collada, USD, URDF, MJCF) before importing it: raw size, up axis and unit (said
    by the file or guessed), size in metres, moves (what is on a joint in it: doors, drawers), mass (kg, if it says that),
    warnings (what of it an import cannot keep), and a picture of its four sides: the side showing its front is the
    --front to import it with. When the model lies on its side in the picture, inspect again with the other up ("Y" or
    "Z"); unit = metres per file unit."""
    with tempfile.TemporaryDirectory(prefix="fw-sim-mcp-") as tmp:
        views = Path(tmp) / f"{Path(file).stem}_views.png"
        res = importer.inspect(file, views, up=up, unit=unit)
        data = views.read_bytes()
    res.pop("views", None)
    return [_j(res), Image(data=data, format="png")]


@server.tool()
def asset_import(
    file: str,
    world: str,
    lib: str = "local_assets",
    front: str = "-Y",
    scale_to: str | None = None,
    scale: float | None = None,
    up: str | None = None,
    unit: float | None = None,
    asset_id: str | None = None,
    name: str | None = None,
    category: str = "general",
    tags: list[str] | None = None,
    placement: str = "floor",
    collision: str | None = None,
    joints: bool = True,
    static: bool = True,
    mass: float | None = None,
    surface_height: float | str | None = None,
    layer: int | None = None,
    license: str | None = None,
    source: str | None = None,
    overwrite: bool = False,
) -> list[Any]:
    """Import a model (what asset_inspect takes) into <world>/libraries/<lib>: Z up, metres, base at z = 0, centred, its
    front turned to -Y, written for every backend (USD, glTF, MJCF). front: where its front faces in asset_inspect's
    views (-Y, +X, +Y, -X). scale_to: its real size, e.g. "height=2.1" (or width= depth= max=). placement: floor | ground
    (flat: roads, lawns; no collision) | wall | on_top | ceiling. surface_height: m above its base that things stand on
    (a table), or "auto" to find its top. collision: box | convex_hull | pieces (what is hollow stays so: a shelf, a
    drawer; what nothing is said of if the file has joints or its own colliders) | coacd | none. What is on a joint in
    the file (the doors and drawers of a USD, a URDF or an MJCF) moves here too: moves says what, by the names that
    `parts:` takes in world.yaml, e.g. parts: {door: {joint: {start: 60}}}; joints=False makes one still piece of it.
    Returns its ref, bbox and its four sides as now imported: check the -Y panel shows its front."""
    options = importer.ImportOptions(
        library_dir=Path(world).resolve() / "libraries" / lib,
        asset_id=asset_id,
        name=name,
        category=category,
        tags=tags or [],
        up=up,
        unit=unit,
        scale=scale,
        scale_to=scale_to,
        front=front,
        placement=placement,
        collision=collision,
        joints=joints,
        static=static,
        mass=mass,
        surface_height=surface_height,
        layer=layer,
        license=license,
        source=source,
        overwrite=overwrite,
    )
    res = importer.import_asset(file, options)
    return [_j(res), Image(path=res["views"])]


@server.tool()
def asset_reimport(
    ref: str,
    world: str | None = None,
    front: str | None = None,
    scale_to: str | None = None,
    scale: float | None = None,
    up: str | None = None,
    unit: float | None = None,
    placement: str | None = None,
    collision: str | None = None,
    joints: bool | None = None,
    surface_height: float | str | None = None,
    layer: int | None = None,
) -> list[Any]:
    """Rebuild an imported asset from its source with some settings changed (front facing the wrong way, wrong size).
    front is relative to the ORIGINAL file, as in asset_import."""
    res = importer.reimport(
        catalog.find_asset(ref, world)["dir"],
        front=front,
        scale_to=scale_to,
        scale=scale,
        up=up,
        unit=unit,
        placement=placement,
        collision=collision,
        joints=joints,
        surface_height=surface_height,
        layer=layer,
    )
    return [_j(res), Image(path=res["views"])]


@server.tool()
def asset_save(
    world_yaml: str,
    things: list[str],
    asset_id: str | None = None,
    lib: str = "local_assets",
    name: str | None = None,
    category: str | None = None,
    tags: list[str] | None = None,
    placement: str | None = None,
    overwrite: bool = False,
) -> list[Any]:
    """Things of a world (objects and layout entries, by name) with all that stands in their frames, as one asset in
    <world>/libraries/<lib>: a door in its wall, a cabinet with its drawers. Their joints go with them, and the models
    they use are copied in. The world stays as it is; place it as any asset, and say what is different of one with
    `parts:`. asset_id: default the first thing's name. Returns its ref, bbox and its four sides."""
    f = Path(world_yaml).resolve()
    res = world_tools.save_asset(
        f,
        things,
        f.parent / "libraries" / lib,
        asset_id,
        overwrite=overwrite,
        name=name,
        category=category,
        tags=tags,
        placement=placement,
    )
    return [_j(res), *([Image(path=res["views"])] if "views" in res else [])]


@server.tool()
def asset_views(ref: str, world: str | None = None) -> list[Any]:
    """An installed asset's four sides and top (its front should be the -Y panel), and its thumbnail."""
    a = catalog.find_asset(ref, world)
    out: list[Any] = [_j(a)]
    if a.get("views"):
        out.append(Image(path=a["views"]))
    elif a.get("thumbnail"):
        out.append(Image(path=a["thumbnail"]))
    return out


@server.tool()
def world_new(folder: str, template: str = "empty", name: str | None = None) -> str:
    """Create a world folder with a world.yaml from a template: empty, room, street, warehouse."""
    from . import templates

    return _j(templates.new_world(folder, template=template, name=name))


@server.tool()
def world_check(world_yaml: str, backend: str | None = None) -> str:
    """Everything likely wrong with a world.yaml: schema errors (with the key), missing assets or files, objects
    overlapping or inside walls, robots spawning inside something, floor objects floating or sunk, flickering flat
    pieces, and whether the world server accepts it. ok: true when there are no errors; fix warnings too."""
    return _j(world_tools.check(world_yaml, backend=backend))


@server.tool()
def world_render(
    world_yaml: str,
    view: str = "top",
    azimuth: float | None = None,
    elevation: float | None = None,
) -> list[Any]:
    """A picture of the world: view top (x right, y up, names on objects, robots with their heading), iso, front,
    side; or azimuth/elevation in degrees. Objects with problems are outlined in red."""
    with tempfile.TemporaryDirectory(prefix="fw-sim-mcp-") as tmp:
        out = Path(tmp) / f"{Path(world_yaml).resolve().parent.name}_{view}.png"
        res = world_tools.render(world_yaml, out, view=view, azimuth=azimuth, elevation=elevation)
        data = out.read_bytes()
    res.pop("image", None)
    return [_j(res), Image(data=data, format="png")]


@server.tool()
def world_set(world_yaml: str, section: str, name: str, value_json: str) -> str:
    """Write one entry of world.yaml, keeping its comments: section objects | robots | views | libraries | layout;
    value_json the entry as JSON (e.g. {"asset": "lib/chair", "position": [1, 2], "yaw": 90}), or null to remove it.
    Refused (nothing written) when the world would not pass the schema."""
    return _j(worldc.run("set", str(Path(world_yaml).resolve()), section, name, value_json))


@server.tool()
def world_test(world_yaml: str, backend: str = "mujoco", steps: int = 500) -> list[Any]:
    """Load the world in a simulator backend (headless, apart from any running sim), step it, and report objects
    that fall, fly off or sink, with a picture from the backend when it can render."""
    from . import loadtest

    with tempfile.TemporaryDirectory(prefix="fw-sim-mcp-") as tmp:
        out = Path(tmp) / f"{Path(world_yaml).resolve().parent.name}_{backend}.png"
        res = loadtest.run(world_yaml, backend=backend, steps=steps, render=str(out))
        data = out.read_bytes() if res.get("image") and out.is_file() else None
    res.pop("image", None)
    parts: list[Any] = [_j(res)]
    if data is not None:
        parts.append(Image(data=data, format="png"))
    return parts


def serve() -> None:
    server.run("stdio")


if __name__ == "__main__":
    serve()
