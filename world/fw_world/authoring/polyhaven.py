"""Poly Haven (polyhaven.com, every model CC0) as a source: search its models, download one's glTF and import it.

  fw-sim asset search <words> [--category C]             (api.polyhaven.com/assets?type=models)
  fw-sim asset fetch polyhaven:<id> --world DIR --lib polyhaven [--front -Y] [--scale-to ...]

Poly Haven models are real-world size in metres, glTF (Y up, front +Z): they import with --front -Y unless their
views say otherwise.
"""

from __future__ import annotations

import json
import re
import shutil
import tempfile
import urllib.parse
import urllib.request
from dataclasses import replace
from pathlib import Path
from typing import Any

from . import importer

API = "https://api.polyhaven.com"
UA = {"User-Agent": "fw-sim-asset-tools"}
_ASSET_ID = re.compile(r"^[A-Za-z0-9_-]+$")


def _get(url: str) -> Any:
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
        return json.loads(r.read().decode())


def search(
    words: str = "", category: str | None = None, limit: int = 30, index: dict[str, Any] | None = None
) -> list[dict[str, Any]]:
    """Models whose id, name, tags or categories contain every word. index: the API's answer (tests pass one)."""
    data = (
        index
        if index is not None
        else _get(
            f"{API}/assets?type=models" + (f"&categories={urllib.parse.quote(category, safe='')}" if category else "")
        )
    )
    ws = [w.lower() for w in words.split() if w]
    out = []
    for aid, a in data.items():
        hay = " ".join([aid, a.get("name", ""), *a.get("tags", []), *a.get("categories", [])]).lower()
        if all(w in hay for w in ws):
            out.append(
                {
                    "ref": f"polyhaven:{aid}",
                    "name": a.get("name", aid),
                    "categories": a.get("categories", []),
                    "tags": a.get("tags", []),
                    "downloads": a.get("download_count", 0),
                }
            )
    out.sort(key=lambda a: -a["downloads"])
    return out[:limit]


def gltf_files(files: dict[str, Any], resolution: str = "1k") -> tuple[str, dict[str, str]]:
    """From the API's /files/<id> answer: the .gltf's URL and its companions (bin, textures) by relative path."""
    g = files.get("gltf") or {}
    res = g.get(resolution) or (g[min(g)] if g else None)
    if not res or "gltf" not in res:
        raise ValueError("no glTF download for it")
    main = res["gltf"]
    return main["url"], {rel: inc["url"] for rel, inc in (main.get("include") or {}).items()}


def fetch(ref: str, options: importer.ImportOptions, resolution: str = "1k") -> dict[str, Any]:
    """Downloads the model `ref` (polyhaven:<id>) and imports it, under the name and category it has there."""
    aid = ref.split(":", 1)[1] if ref.startswith("polyhaven:") else ref
    if not _ASSET_ID.fullmatch(aid):
        raise ValueError(f"invalid Poly Haven asset id {aid!r}: must match ^[A-Za-z0-9_-]+$")
    info = _get(f"{API}/info/{aid}")
    url, includes = gltf_files(_get(f"{API}/files/{aid}"), resolution)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_root = Path(tmp).resolve()
        main = tmp_root / f"{aid}.gltf"
        for rel, u in {main.name: url, **includes}.items():
            dest = (tmp_root / rel).resolve()
            if dest != tmp_root and tmp_root not in dest.parents:
                raise ValueError(f"polyhaven:{aid}: unsafe relative path {rel!r}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            with urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=120) as r, dest.open("wb") as f:
                shutil.copyfileobj(r, f)
        options = replace(
            options,
            asset_id=aid,
            name=info.get("name"),
            category=(info.get("categories") or ["general"])[0],
            tags=list(info.get("tags") or []),
            license="CC0-1.0",
            source={"url": f"https://polyhaven.com/a/{aid}", "author": ", ".join(info.get("authors", {}))},
        )
        return importer.import_asset(main, options)
