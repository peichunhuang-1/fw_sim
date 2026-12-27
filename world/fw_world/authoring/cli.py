"""fw-sim: build worlds without reading fw_sim's source. Every command takes --json for a machine-readable answer.
The commands are in USAGE, which fw-sim --help prints."""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .catalog import SPEC_TOPICS, default_assets_root, find_asset, list_assets, spec_text
from .constants import COLLISIONS, FRONTS, PLACEMENTS, VIEW_NAMES

# What fw-sim --help prints, as written: a string, not the docstring, which ruff format re-indents
USAGE = """fw-sim: build worlds without reading fw_sim's source. Every command takes --json for a machine-readable answer.

  fw-sim guide                                       how to build a world, step by step (start here)
  fw-sim spec [conventions|world|asset|backends|layout]   the rules: axes, units, schemas, what each backend keeps

  fw-sim asset inspect <file> [--views out.png]      a model's size, up axis, unit; its four sides to find its front
  fw-sim asset import <file> --world DIR --lib NAME --front -Y [--scale-to height=2.1 | --scale F] [...]
  fw-sim asset reimport <ref> --world DIR [--front +X] [--scale-to ...]   rebuild from its source with changes
  fw-sim asset save <world.yaml> <thing>... [--id ID] [--lib NAME]        things of a world as one asset, with joints
  fw-sim asset list [--world DIR] [--category C] [--search TEXT]          what can be placed, its size and front
  fw-sim asset views <ref> [--world DIR]             the picture of its four sides
  fw-sim asset draw <ref> [--world DIR]              its pictures anew
  fw-sim asset import-pack <zip|dir> --preset P --world DIR --lib NAME    a whole kit (e.g. a Kenney kit)
  fw-sim asset upgrade <library dir> [--preset P]    v1 assets (one model) to v2 (every backend, views, placement)
  fw-sim asset upgrade <library dir> --overwrite     v2 ones too: their models and pictures anew, from src/
  fw-sim asset presets                               the kit presets import-pack knows
  fw-sim asset search <words>                        Poly Haven's CC0 models (needs the internet)
  fw-sim asset fetch polyhaven:<id> --world DIR [--lib polyhaven] [--front -Y] [--scale-to ...]

  fw-sim world new <dir> [--template room|street|warehouse|empty]
  fw-sim world check <world.yaml>                    schema, assets, files, overlaps, walls, spawn points
  fw-sim world render <world.yaml> [--view top|iso|front|side] [--out x.png]
  fw-sim world set <world.yaml> <objects|robots|views|libraries|layout> <name> '<json>'|null
  fw-sim world test <world.yaml> --backend mujoco [--steps 500] [--render out.png] [--docker]

  fw-sim sensor list [--dir DIR]                     list OmniPerception Livox scan tables & cache status
  fw-sim sensor fetch [mid360|...|all] [--dir DIR]   download pinned Livox scan tables once into shared cache

  fw-sim mcp                                         the same tools over MCP (stdio)
"""


def library_dir(args: argparse.Namespace) -> Path:
    """Where --lib lives: <world>/libraries/<lib> (project scope, the default with --world), or the global root."""
    lib = args.lib or "local_assets"
    if getattr(args, "lib_dir", None):
        return Path(args.lib_dir).resolve()
    if getattr(args, "global_scope", False) or not args.world:
        return Path(args.assets_root or default_assets_root()) / lib
    return Path(args.world).resolve() / "libraries" / lib


# ---------------------------------------------------------------------------------------------------------- output


def emit(args: argparse.Namespace, data: Any, text: str | None = None) -> None:
    if args.json or text is None:
        print(json.dumps(data, indent=1, ensure_ascii=False))
    else:
        print(text)


def fmt_check(res: dict[str, Any]) -> str:
    lines = [
        f"{res.get('file', '')}: {'OK' if res.get('ok') else 'PROBLEMS'}"
        f" ({res.get('objects', '?')} objects, {res.get('robots', '?')} robots)"
    ]
    for key in ("errors", "warnings", "info"):
        lines += [f"  {d['severity']:7s} {d['code']:14s} {d['message']}" for d in res.get(key, [])]
    return "\n".join(lines)


def fmt_assets(assets: list[dict[str, Any]]) -> str:
    if not assets:
        return "no assets installed (fw-sim asset import, or the Assets view in VS Code)"
    lines = [f"{'ref':40s} {'bbox x y z (m)':22s} {'placement':9s} {'surface':7s} category"]
    for a in assets:
        b = a.get("bbox")
        bb = " ".join(f"{x:.2f}" for x in b) if b else "unknown"
        sh = f"{a['surface_height']:.2f}" if a.get("surface_height") is not None else ""
        lines.append(f"{a['ref']:40s} {bb:22s} {a.get('placement') or '':9s} {sh:7s} {a['category']}")
        moves = [
            f"{path} ({part['joint']['type']})" for path, part in (a.get("parts") or {}).items() if "joint" in part
        ]
        lines += [f"  moves: {', '.join(moves)}"] if moves else []
        lines += [f"  cannot be used: {a['flaw']}"] if a.get("flaw") else []
    lines.append("all face -Y at yaw 0 (spec/conventions.md); bbox centred in x/y, base at z = 0")
    return "\n".join(lines)


def _fmt_kv(res: dict[str, Any]) -> str:
    said = {**res, "moves": ", ".join(map(_fmt_moves, res.get("moves", []))), "warnings": ""}
    lines = [f"{k}: {v}" for k, v in said.items() if k in res and (v or k not in ("moves", "warnings"))]
    return "\n".join([*lines, *(f"warning: {text}" for text in res.get("warnings", []))])


def _fmt_moves(it: dict[str, Any]) -> str:
    unit = " deg" if it["type"] == "hinge" else " m"
    span = " to ".join(map(str, it["range"])) + unit if "range" in it else "without an end"
    return f"{it['name']} ({it['type']}, {span})"


# -------------------------------------------------------------------------------------------------- asset commands


def _asset_inspect(args: argparse.Namespace) -> None:
    from . import importer

    views = args.views or str(Path(args.file).with_suffix("")) + "_views.png"
    res = importer.inspect(args.file, views, up=args.up, unit=args.unit)
    emit(args, res, _fmt_kv(res))


def _asset_import(args: argparse.Namespace) -> None:
    from . import importer

    options = importer.ImportOptions(
        library_dir=library_dir(args),
        asset_id=args.id,
        name=args.name,
        category=args.category,
        tags=[t for t in (args.tags or "").split(",") if t],
        up=args.up,
        unit=args.unit,
        scale=args.scale,
        scale_to=args.scale_to,
        front=args.front,
        placement=args.placement,
        collision=args.collision,
        joints=args.joints is not False,
        static=not args.dynamic,
        mass=args.mass,
        surface_height=args.surface_height,
        layer=args.layer,
        license=args.license,
        source=args.source,
        overwrite=args.overwrite,
    )
    res = importer.import_asset(args.file, options)
    emit(args, res, _fmt_kv(res))


def _asset_reimport(args: argparse.Namespace) -> None:
    from . import importer

    a = find_asset(args.ref, args.world, args.assets_root)
    res = importer.reimport(
        a["dir"],
        front=args.front,
        scale=args.scale,
        scale_to=args.scale_to,
        up=args.up,
        unit=args.unit,
        collision=args.collision,
        joints=args.joints,
        placement=args.placement,
        surface_height=args.surface_height,
        layer=args.layer,
    )
    emit(args, res, _fmt_kv(res))


def _asset_views(args: argparse.Namespace) -> None:
    a = find_asset(args.ref, args.world, args.assets_root)
    pic = a.get("views") or a.get("thumbnail")
    emit(args, a, pic or f"{args.ref} has no views.png (fw-sim asset draw {args.ref})")


def _asset_draw(args: argparse.Namespace) -> None:
    from . import world_tools

    res = world_tools.draw_asset(
        find_asset(args.ref, args.world, args.assets_root)["dir"], assets_root=args.assets_root
    )
    emit(args, res, _fmt_kv(res))


def _asset_save(args: argparse.Namespace) -> None:
    from . import world_tools

    args.world = str(Path(args.file).resolve().parent)
    res = world_tools.save_asset(
        args.file,
        args.things,
        library_dir(args),
        args.id,
        overwrite=args.overwrite,
        assets_root=args.assets_root,
        name=args.name,
        category=args.category,
        tags=args.tags.split(",") if args.tags else None,
        placement=args.placement,
    )
    emit(args, res, _fmt_kv(res))


def _asset_list(args: argparse.Namespace) -> None:
    assets = list_assets(args.world, args.assets_root, args.category, args.search)
    emit(args, assets, fmt_assets(assets))


def _asset_upgrade(args: argparse.Namespace) -> None:
    from . import importer, packs

    res = importer.upgrade(
        args.dir,
        rules=packs.get_preset(args.preset) if args.preset else None,
        overwrite=args.overwrite,
        assets_root=args.assets_root,
    )
    lines = [f"{r['ref']:40s} {r['bbox']} {r['placement']}" for r in res["upgraded"]]
    lines += [f"{what} {one['asset']}: {one['why']}" for what in ("skipped", "failed") for one in res[what]]
    emit(args, res, "\n".join(lines))


def _asset_presets(args: argparse.Namespace) -> None:
    from . import packs

    ps = packs.presets()
    emit(
        args,
        ps,
        "\n".join(
            f"{k:24s} {v.get('title', '')}  scale {v.get('scale', 1)}  {v.get('url', '')}" for k, v in ps.items()
        ),
    )


def _asset_search(args: argparse.Namespace) -> None:
    from . import polyhaven

    res = polyhaven.search(" ".join(args.words), args.category)
    emit(
        args,
        res,
        "\n".join(f"{r['ref']:40s} {r['name']:30s} {', '.join(r['categories'])}" for r in res) or "nothing found",
    )


def _asset_fetch(args: argparse.Namespace) -> None:
    from . import importer, polyhaven

    if not args.ref.startswith("polyhaven:"):
        raise ValueError("fetch takes polyhaven:<id> (fw-sim asset search)")
    args.lib = args.lib or "polyhaven"
    options = importer.ImportOptions(
        library_dir=library_dir(args),
        front=args.front,
        scale=args.scale,
        scale_to=args.scale_to,
        up=args.up,
        unit=args.unit,
        placement=args.placement or "floor",
        collision=args.collision,
        surface_height=args.surface_height,
        layer=args.layer,
        overwrite=args.overwrite,
    )
    res = polyhaven.fetch(args.ref, options, args.resolution)
    emit(args, res, _fmt_kv(res))


def _asset_import_pack(args: argparse.Namespace) -> None:
    from . import packs

    res = packs.import_pack(
        args.file, preset=args.preset, library_dir=library_dir(args), only=args.only, overwrite=args.overwrite
    )
    emit(
        args,
        res,
        "\n".join(f"{r['ref']:40s} {r['bbox']}" for r in res["imported"])
        + (f"\nskipped: {len(res['skipped'])}" if res["skipped"] else ""),
    )


_ASSET_ACTIONS: dict[str, Callable[[argparse.Namespace], None]] = {
    "inspect": _asset_inspect,
    "import": _asset_import,
    "reimport": _asset_reimport,
    "views": _asset_views,
    "draw": _asset_draw,
    "save": _asset_save,
    "list": _asset_list,
    "upgrade": _asset_upgrade,
    "presets": _asset_presets,
    "search": _asset_search,
    "fetch": _asset_fetch,
    "import-pack": _asset_import_pack,
}


def cmd_asset(args: argparse.Namespace) -> int:
    handler = _ASSET_ACTIONS.get(args.action)
    if handler is None:
        return 2
    handler(args)
    return 0


def cmd_world(args: argparse.Namespace) -> int:
    from . import world_tools, worldc

    if args.action == "check":
        res = world_tools.check(
            args.file, backend=args.backend, assets_root=args.assets_root, robots_root=args.robots_root
        )
        emit(args, res, fmt_check(res))
        return 0 if res.get("ok") else 1
    if args.action == "render":
        out = args.out or str(Path(args.file).resolve().parent / f"render_{args.view}.png")
        res = world_tools.render(
            args.file,
            out,
            view=args.view,
            azimuth=args.azimuth,
            elevation=args.elevation,
            assets_root=args.assets_root,
            labels=False if args.no_labels else None,
        )
        emit(
            args,
            res,
            f"wrote {res['image']}" + (f" ({len(res['flagged'])} with problems, in red)" if res["flagged"] else ""),
        )
        return 0
    if args.action == "set":
        f = str(Path(args.file).resolve())
        res = worldc.run("set", f, args.section, args.name, args.value, assets_root=args.assets_root)
        emit(args, res, f"set {args.section}.{args.name} in {res.get('file')}")
        return 0
    if args.action == "new":
        from . import templates

        res = templates.new_world(args.file, template=args.template, name=args.name)
        emit(args, res, f"wrote {res['world']}\n{res['next']}")
        return 0
    if args.action == "test":
        from . import loadtest

        res = loadtest.run(
            args.file,
            backend=args.backend,
            steps=args.steps,
            render=args.render,
            docker=args.docker,
            assets_root=args.assets_root,
            robots_root=args.robots_root,
        )
        emit(args, res, loadtest.format_result(res))
        return 0 if res.get("ok") else 1
    return 2


def cmd_spec(args: argparse.Namespace) -> int:
    if args.topic == "backends" and args.json:
        from .backends import capability_table

        print(json.dumps(capability_table(), indent=1))
        return 0
    print(spec_text(args.topic))
    return 0


def surface(v: str) -> float | str:
    return v if v == "auto" else float(v)


def cmd_sensor(args: argparse.Namespace) -> int:
    from .. import omniperception_store as store

    cache_dir = Path(args.dir).expanduser() if getattr(args, "dir", None) else None
    if args.action == "list":
        rows = store.list_scan_modes(cache_dir=cache_dir)
        lines = [
            f"cache dir: {cache_dir or store.default_cache_dir()}",
            f"source:    {store.OMNIPERCEPTION_REPO} @ {store.OMNIPERCEPTION_SHORT_SHA}",
            f"{'pattern':10s} {'file':14s} {'samples':>8s} {'size':>8s}  status",
        ]
        for r in rows:
            status = f"cached ({r['path']})" if r["cached"] else "not cached"
            lines.append(f"{r['pattern']:10s} {r['filename']:14s} {r['samples']:8d} {r['size_mb']:6.2f}MB  {status}")
        emit(args, {"cache_dir": str(cache_dir or store.default_cache_dir()), "patterns": rows}, "\n".join(lines))
        return 0
    if args.action == "fetch":
        wanted = (
            list(store.LIVOX_SPECS)
            if (not args.patterns or "all" in [p.lower() for p in args.patterns])
            else args.patterns
        )
        fetched: dict[str, str] = {}
        for name in wanted:
            key = store.normalize_livox_name(name)
            path = store.fetch_scan_mode(key, cache_dir=cache_dir, force=bool(args.force))
            fetched[key] = str(path)
        lines = [f"{k}: {v}" for k, v in fetched.items()]
        emit(args, {"ok": True, "fetched": fetched}, "\n".join(lines))
        return 0
    return 2


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="fw-sim", description=USAGE, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--json", action="store_true", help="answer in JSON")
    p.add_argument(
        "--assets-root", default=None, help="global asset libraries (default ~/.local/share/fw_sim/libraries)"
    )
    sub = p.add_subparsers(dest="group", required=True)

    sub.add_parser("guide", help="how to build a world, step by step")
    sp = sub.add_parser("spec", help="the rules: conventions, schemas, backends, layout")
    sp.add_argument("topic", nargs="?", default="conventions", choices=list(SPEC_TOPICS))

    a = sub.add_parser("asset", help="import, list and fix 3D assets")
    asub = a.add_subparsers(dest="action", required=True)
    kinds = "a glTF, OBJ, STL, PLY, Collada (.dae), USD, URDF or MJCF (.xml) file"
    ins = asub.add_parser("inspect", help="size, up axis, unit, joints and four-side views of a model file")
    ins.add_argument("file", help=kinds)
    ins.add_argument("--views", help="where to write the four-side picture (default <file>_views.png)")
    ins.add_argument(
        "--up", choices=["Y", "Z"], help="the file's up axis, when the guess is wrong (it lies on its side)"
    )
    ins.add_argument("--unit", type=float, help="metres per file unit, when the guess is wrong")

    def placing(x: argparse.ArgumentParser) -> None:
        x.add_argument("--front", choices=list(FRONTS), help="where its front faces (see inspect's views)")
        x.add_argument("--scale", type=float, help="factor on top of the unit")
        x.add_argument("--scale-to", help="real size: height=2.1 (or width= depth= max=, metres)")
        x.add_argument("--up", choices=["Y", "Z"], help="the file's up axis, when it does not say")
        x.add_argument("--unit", type=float, help="metres per file unit (0.01 for cm), when it does not say")
        x.add_argument(
            "--collision",
            choices=list(COLLISIONS),
            help="what it collides as (default box; pieces if it has joints or its file says what collides)",
        )
        x.add_argument("--placement", choices=list(PLACEMENTS))
        x.add_argument(
            "--surface-height", type=surface, help="m above its base that things stand on (a table top), or auto"
        )
        x.add_argument("--layer", type=int, help="ground pieces: higher draws over lower (lawn 0, pavement 1, road 2)")

    def moving(x: argparse.ArgumentParser) -> None:
        text = "whether what is on joints in the file is to move"
        x.add_argument("--joints", action=argparse.BooleanOptionalAction, help=text)

    def library(x: argparse.ArgumentParser) -> None:
        x.add_argument("--lib", help="library name (default local_assets)")
        x.add_argument("--lib-dir", help="a library folder anywhere")
        x.add_argument("--global", dest="global_scope", action="store_true", help="into the global libraries")

    def where(x: argparse.ArgumentParser) -> None:
        x.add_argument("--world", help="the world folder: its libraries/ (project scope)")
        library(x)

    imp = asub.add_parser("import", help="import a model: normalised, for every backend, with its size and front")
    imp.add_argument("file", help=kinds)
    where(imp)
    placing(imp)
    moving(imp)
    imp.set_defaults(front="-Y", placement="floor")
    imp.add_argument("--id")
    imp.add_argument("--name")
    imp.add_argument("--category", default="general")
    imp.add_argument("--tags", help="comma-separated")
    imp.add_argument("--dynamic", action="store_true", help="it moves (pushed by robots): give --mass")
    imp.add_argument("--mass", type=float, help="kg, of all of it (default: what the file says)")
    imp.add_argument("--license")
    imp.add_argument("--source", help="where it came from (URL)")
    imp.add_argument("--overwrite", action="store_true")

    re_ = asub.add_parser("reimport", help="rebuild an imported asset with changed settings")
    re_.add_argument("ref")
    re_.add_argument("--world")
    placing(re_)
    moving(re_)

    vw = asub.add_parser("views", help="an installed asset's four sides (its front is the -Y panel)")
    vw.add_argument("ref")
    vw.add_argument("--world")

    dr = asub.add_parser("draw", help="an installed asset's pictures anew: thumbnail.png and views.png")
    dr.add_argument("ref")
    dr.add_argument("--world")

    sv = asub.add_parser("save", help="things of a world, with all that is in their frames, as one asset")
    sv.add_argument("file", help="the world.yaml, which stays as it is")
    sv.add_argument("things", nargs="+", help="objects and layout entries, by their names")
    library(sv)
    sv.add_argument("--id", help="the asset's id (default: the first thing's name)")
    sv.add_argument("--name")
    sv.add_argument("--category")
    sv.add_argument("--tags", help="comma-separated")
    sv.add_argument("--placement", choices=list(PLACEMENTS))
    sv.add_argument("--overwrite", action="store_true", help="in the place of the asset of that id")

    ls = asub.add_parser("list", help="installed assets: ref, size, placement, front")
    ls.add_argument("--world")
    ls.add_argument("--category")
    ls.add_argument("--search")

    se = asub.add_parser("search", help="search Poly Haven's CC0 models")
    se.add_argument("words", nargs="*")
    se.add_argument("--category")
    fe = asub.add_parser("fetch", help="download a Poly Haven model and import it")
    fe.add_argument("ref", help="polyhaven:<id>")
    where(fe)
    placing(fe)
    fe.set_defaults(front="-Y")
    fe.add_argument("--resolution", default="1k")
    fe.add_argument("--overwrite", action="store_true")

    pk = asub.add_parser("import-pack", help="import a whole kit with a preset (scale, categories, placement)")
    pk.add_argument("file", help="the kit's zip or folder")
    pk.add_argument("--preset", required=True, help="a preset name (see `fw-sim asset presets`)")
    pk.add_argument("--only", help="only files matching this glob")
    pk.add_argument("--overwrite", action="store_true")
    where(pk)

    up_ = asub.add_parser("upgrade", help="rebuild a library's v1 assets as v2 (every backend, views, placement)")
    up_.add_argument("dir", help="the library folder")
    up_.add_argument("--preset", help="take placement / layer / collision by asset id from this kit preset")
    up_.add_argument("--overwrite", action="store_true", help="v2 assets too")
    asub.add_parser("presets", help="the kit presets import-pack knows")

    w = sub.add_parser("world", help="check, draw, edit and test a world")
    wsub = w.add_subparsers(dest="action", required=True)
    ck = wsub.add_parser("check", help="everything likely wrong with a world.yaml")
    ck.add_argument("file")
    ck.add_argument("--backend", help="check the models this backend would load")
    ck.add_argument("--robots-root", default=os.environ.get("FW_SIM_ROBOTS_ROOT"))
    rd = wsub.add_parser("render", help="a picture of the world (problems outlined in red)")
    rd.add_argument("file")
    rd.add_argument("--view", default="top", choices=list(VIEW_NAMES))
    rd.add_argument("--azimuth", type=float)
    rd.add_argument("--elevation", type=float)
    rd.add_argument("--out")
    rd.add_argument("--no-labels", action="store_true")
    st = wsub.add_parser("set", help="write one entry of world.yaml (checked; comments kept); null removes it")
    st.add_argument("file")
    st.add_argument("section", choices=["objects", "robots", "views", "libraries", "layout"])
    st.add_argument("name")
    st.add_argument("value", help="the entry as JSON, or null")
    nw = wsub.add_parser("new", help="a new world folder from a template")
    nw.add_argument("file", help="the folder")
    nw.add_argument("--template", default="empty")
    nw.add_argument("--name")
    ts = wsub.add_parser("test", help="load the world in a backend, step it, report what falls or explodes")
    ts.add_argument("file")
    ts.add_argument("--backend", default="mujoco", choices=["mujoco", "genesis", "mock"])
    ts.add_argument("--steps", type=int, default=500)
    ts.add_argument("--render", help="also write a picture from the backend")
    ts.add_argument("--docker", action="store_true", help="in a throw-away container (fw_sim's backend image)")
    ts.add_argument("--robots-root", default=os.environ.get("FW_SIM_ROBOTS_ROOT"))

    sn = sub.add_parser("sensor", help="manage external OmniPerception LiDAR scan-table cache")
    snsub = sn.add_subparsers(dest="action", required=True)
    sn_ls = snsub.add_parser("list", help="list supported Livox scan tables and their cache status")
    sn_ls.add_argument(
        "--dir", help="override cache directory (default: ~/.local/share/fw_sim/packages/omniperception)"
    )
    sn_ft = snsub.add_parser("fetch", help="download pinned Livox scan tables once into the shared cache")
    sn_ft.add_argument(
        "patterns", nargs="*", help="pattern names (mid360, avia, horizon, hap, mid40, mid70, tele) or 'all'"
    )
    sn_ft.add_argument("--dir", help="override cache directory")
    sn_ft.add_argument("--force", action="store_true", help="re-download even if already cached")

    sub.add_parser("mcp", help="serve these tools over MCP (stdio)")
    return p


def joined_values(argv: list[str]) -> list[str]:
    """`--front -Y` as `--front=-Y`: argparse takes a value starting with "-" for an option (-Y, -X are fronts)."""
    out: list[str] = []
    i = 0
    while i < len(argv):
        if argv[i] == "--front" and i + 1 < len(argv) and argv[i + 1] in ("-Y", "-X"):
            out.append(f"--front={argv[i + 1]}")
            i += 2
        else:
            out.append(argv[i])
            i += 1
    return out


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(joined_values(sys.argv[1:] if argv is None else argv))
    try:
        if args.group == "guide":
            print(spec_text("guide"))
            return 0
        if args.group == "spec":
            return cmd_spec(args)
        if args.group == "asset":
            return cmd_asset(args)
        if args.group == "world":
            return cmd_world(args)
        if args.group == "sensor":
            return cmd_sensor(args)
        if args.group == "mcp":
            from .mcp_server import serve

            serve()
            return 0
    except (ValueError, OSError, RuntimeError) as e:
        if args.json:
            print(json.dumps({"ok": False, "error": str(e)}))
        else:
            print(f"fw-sim: {e}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    sys.exit(main())
