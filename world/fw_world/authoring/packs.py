"""Importing a whole kit (a zip or a folder of models) with a preset: which files, their scale, where their front is,
and by file name their category, placement, layer and collision. Presets: presets/<name>.yaml.

A preset:
  name: kenney-furniture
  title: Kenney Furniture Kit
  url: https://kenney.nl/assets/furniture-kit      # where to download it (by hand: the site wants a browser)
  license: CC0-1.0
  author: Kenney (www.kenney.nl)
  glob: "**/*.glb"          # which files, inside the zip or folder
  exclude: ["**/Textures/**"]
  scale: 2.1                # metres per file unit
  up: Y                     # the files' up axis (glTF: Y)
  front: -Y                 # where the front faces once Z is up (glTF's +Z front: -Y)
  defaults: { category: furniture, placement: floor, collision: box }
  rules:                    # by the file's stem (regular expressions), first match wins
    - { match: "^rug", placement: ground, layer: 1, collision: none, category: decor }
    - { match: "table|desk", surface_height: auto }    # auto: its top surface (the largest high flat area)
"""

from __future__ import annotations

import fnmatch
import re
import tempfile
import zipfile
from pathlib import Path
from typing import Any

import yaml

from . import importer, manifest

PRESETS = Path(__file__).resolve().parent / "presets"


def presets() -> dict[str, dict[str, Any]]:
    out = {}
    for f in sorted(PRESETS.glob("*.yaml")):
        d = yaml.safe_load(f.read_text()) or {}
        out[d.get("name", f.stem)] = d
    return out


def get_preset(name: str) -> dict[str, Any]:
    p = presets()
    if name not in p:
        raise ValueError(f"no preset {name!r}: {', '.join(p) or 'none'}")
    return p[name]


def _matches(rel: str, pattern: str) -> bool:
    """fnmatch, but `**/` also stands for no folder at all: a file at the root."""
    return fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(f"/{rel}", pattern)


def _files(root: Path, glob: str, exclude: list[str]) -> list[Path]:
    out = []
    for f in sorted(root.rglob("*")):
        rel = f.relative_to(root).as_posix()
        if f.is_file() and _matches(rel, glob) and not any(_matches(rel, x) for x in exclude):
            out.append(f)
    return out


def settings_for(p: dict[str, Any], stem: str) -> dict[str, Any]:
    s = dict(p.get("defaults") or {})
    for rule in p.get("rules") or []:
        if re.search(rule["match"], stem):
            s.update({k: v for k, v in rule.items() if k != "match"})
            break
    return s


def import_pack(
    src: str | Path, *, preset: str, library_dir: str | Path, only: str | None = None, overwrite: bool = False
) -> dict[str, Any]:
    p = get_preset(preset)
    src = Path(src).resolve()
    lib_dir = Path(library_dir).resolve()
    manifest.ensure_library(
        lib_dir,
        importer.sanitize_id(lib_dir.name),
        description=p.get("title", preset),
        author=p.get("author", ""),
        license=p.get("license", ""),
        source=p.get("url", ""),
    )
    if p.get("license"):
        (lib_dir / "LICENSE.txt").write_text(
            f"{p.get('title', preset)} by {p.get('author', '?')}: {p['license']}\n{p.get('url', '')}\n"
        )
    with tempfile.TemporaryDirectory() as tmp:
        root = src
        if src.is_file() and src.suffix.lower() == ".zip":
            tmp_root = Path(tmp).resolve()
            with zipfile.ZipFile(src) as z:
                for member in z.infolist():
                    dest = (tmp_root / member.filename).resolve()
                    if dest != tmp_root and tmp_root not in dest.parents:
                        raise ValueError(f"{src}: unsafe archive entry {member.filename!r}")
                z.extractall(tmp_root)
            root = tmp_root
        files = _files(root, p.get("glob", "**/*.glb"), p.get("exclude") or [])
        if only:
            files = [f for f in files if fnmatch.fnmatch(f.name, only)]
        if not files:
            raise ValueError(f"{src}: no files match {p.get('glob')!r}{' and ' + only if only else ''}")
        imported, skipped = [], []
        for f in files:
            s = settings_for(p, f.stem)
            aid = importer.sanitize_id(f.stem)
            if (lib_dir / "assets" / aid / "asset.yaml").exists() and not overwrite:
                skipped.append({"file": f.name, "why": "exists (--overwrite)"})
                continue
            surface = s.get("surface_height")
            try:
                options = importer.ImportOptions(
                    library_dir=lib_dir,
                    asset_id=aid,
                    category=s.get("category", "general"),
                    tags=list(p.get("tags") or []),
                    up=p.get("up"),
                    unit=float(p.get("scale", 1.0)),
                    front=s.get("front", p.get("front", "-Y")),
                    placement=s.get("placement", "floor"),
                    collision=s.get("collision"),
                    layer=s.get("layer"),
                    surface_height=surface if surface in (None, "auto") else float(surface),
                    license=p.get("license"),
                    source={"url": p.get("url", ""), "file": f.name},
                    overwrite=True,
                )
                imported.append(importer.import_asset(f, options))
            except Exception as e:  # one bad file does not stop the kit
                skipped.append({"file": f.name, "why": f"{type(e).__name__}: {e}"})
    return {"library": str(lib_dir), "imported": imported, "skipped": skipped}
