"""An asset's model as a backend can load it: its own file, or one converted when it is first asked for.

A backend loads what it can itself: Genesis .glb, .obj, .stl, .urdf, .xml; Isaac .usd (its asset converter does the
others); MuJoCo .xml, .obj, .stl. What is left (a .glb for MuJoCo, an .obj to decompose with `obj2mjcf`, a .usd with
`usd2mjcf`) is converted into a folder named by the file's contents, so an edited model is converted anew.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import numpy as np

try:
    import fcntl
except ImportError:  # Windows: no advisory locks
    fcntl = None  # type: ignore[assignment]


@contextlib.contextmanager
def _publishing(target: Path) -> Iterator[None]:
    """One process at a time puts a folder in place as `target`: the others then find it there."""
    with (target.parent / f".{target.name}.lock").open("a+") as f:
        if fcntl is not None:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        yield  # closing the file lets go of the lock


@contextlib.contextmanager
def _staged_dir(target: Path, complete: Callable[[Path], bool]) -> Iterator[Path]:
    """Write into a process/thread-unique sibling directory and publish it as `target`. A `target` that is `complete`
    (another process made it meanwhile) is kept; one that is not (left half made) is replaced."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".{target.name}.tmp.{os.getpid()}.{threading.get_ident()}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        yield tmp
        with _publishing(target):
            if target.exists() and complete(target):
                return
            aside = target.parent / f".{target.name}.old.{os.getpid()}.{threading.get_ident()}"
            if target.exists():
                os.replace(target, aside)
            try:
                os.replace(tmp, target)
            finally:
                shutil.rmtree(aside, ignore_errors=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def default_cache_root() -> Path:
    env = os.environ.get("FW_SIM_ASSET_CACHE")
    if env:
        return Path(env)
    return Path(tempfile.gettempdir()) / "fw_sim" / "asset_cache"


def content_hash(file_path: str | Path, extra_key: str = "") -> str:
    """Of what is in the file, and in those a .gltf keeps its geometry and textures in."""
    h = hashlib.sha256()
    p = Path(file_path)
    for part in (p, *(_gltf_parts(p) if p.suffix.lower() == ".gltf" else ())):
        with part.open("rb") as f:
            for chunk in iter(lambda f=f: f.read(65536), b""):
                h.update(chunk)
    h.update(extra_key.encode("utf-8"))
    return h.hexdigest()[:16]


def _gltf_parts(gltf: Path) -> list[Path]:
    try:
        doc = json.loads(gltf.read_text(encoding="utf-8"))
        uris = [x.get("uri") for x in (*doc.get("buffers", ()), *doc.get("images", ()))]
    except (ValueError, AttributeError):
        return []  # not a glTF: its conversion says so
    parts = [gltf.parent / unquote(uri) for uri in uris if uri and not uri.startswith("data:")]
    return [part for part in parts if part.is_file()]


def _find_first(directory: Path, suffixes: tuple[str, ...]) -> Path | None:
    if not directory.is_dir():
        return None
    for p in sorted(directory.rglob("*")):
        if p.is_file() and p.suffix.lower() in suffixes:
            return p
    return None


def _convert_usd_to_mjcf(
    src: Path,
    *,
    backend_label: str,
    cache_subdir: str,
    cache_root: Path | None,
    alt_formats: str,
) -> dict[str, Any]:
    root = cache_root or default_cache_root()
    key = content_hash(src, "usd2mjcf")
    out_dir = root / cache_subdir / key
    cached_xml = _find_first(out_dir, (".xml",))
    if cached_xml is not None:
        return {"kind": "mjcf", "path": str(cached_xml), "cached": True, "converted": True}
    if not shutil.which("usd2mjcf"):
        raise RuntimeError(
            f"{backend_label} cannot load the USD model {src} (a model made for Isaac). An asset library's v1 "
            "assets get a model for every backend with `fw-sim asset upgrade <library folder>` (VS Code: fw sim: "
            f"Upgrade Asset Library); otherwise give a {alt_formats} model (or put 'usd2mjcf' on PATH)"
        )
    with _staged_dir(out_dir, lambda d: _find_first(d, (".xml",)) is not None) as stage:
        stage_xml = stage / f"{src.stem}.xml"
        res = subprocess.run(
            ["usd2mjcf", str(src), str(stage_xml)],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        if res.returncode != 0 or not stage_xml.exists():
            raise RuntimeError(f"usd2mjcf failed for {src}: {res.stderr.strip() or res.stdout.strip()}")
    final_xml = _find_first(out_dir, (".xml",)) or (out_dir / f"{src.stem}.xml")
    return {"kind": "mjcf", "path": str(final_xml), "cached": False, "converted": True}


def prepare_mujoco_asset(
    src_path: str,
    *,
    cache_root: Path | None = None,
    collision: str | bool = "coacd",
) -> dict[str, Any]:
    """Prepare a 3D asset file for MuJoCo `MjSpec`.

    Returns `{"kind": "mjcf" | "mesh", "path": str, "cached": bool, "converted": bool}`.
    """
    src = Path(src_path)
    if not src.exists():
        raise FileNotFoundError(f"asset file not found: {src_path}")
    suffix = src.suffix.lower()

    # Native MJCF / URDF XML
    if suffix in (".xml", ".mjcf", ".urdf"):
        return {"kind": "mjcf", "path": str(src.resolve()), "cached": False, "converted": False}

    root = cache_root or default_cache_root()

    # Native MuJoCo meshes (.obj / .stl): optionally use obj2mjcf for convex decomposition if installed
    if suffix in (".obj", ".stl"):
        want_decompose = collision in (True, "coacd", "convex_decomposition")
        if suffix == ".obj" and want_decompose and shutil.which("obj2mjcf"):
            key = content_hash(src, "obj2mjcf:decompose")
            out_dir = root / "mujoco" / key
            cached_xml = _find_first(out_dir, (".xml",))
            if cached_xml is not None:
                return {"kind": "mjcf", "path": str(cached_xml), "cached": True, "converted": True}
            try:
                with _staged_dir(out_dir, lambda d: _find_first(d, (".xml",)) is not None) as stage:
                    work_dir = stage / "src"
                    work_dir.mkdir(exist_ok=True)
                    shutil.copy2(src, work_dir / src.name)
                    res = subprocess.run(
                        [
                            "obj2mjcf",
                            "--obj-dir",
                            str(work_dir),
                            "--save-mjcf",
                            "--decompose",
                        ],
                        capture_output=True,
                        text=True,
                        timeout=120,
                        check=False,
                    )
                    if res.returncode != 0 or _find_first(work_dir, (".xml",)) is None:
                        raise RuntimeError("obj2mjcf produced no xml")
                xml = _find_first(out_dir, (".xml",))
                if xml is not None:
                    return {"kind": "mjcf", "path": str(xml), "cached": False, "converted": True}
            except (OSError, RuntimeError, subprocess.SubprocessError):
                pass  # the mesh as it is, then
        return {"kind": "mesh", "path": str(src.resolve()), "cached": False, "converted": False}

    # GLB / GLTF -> cached MJCF (Z up, a visual geom per colour, collision geoms) via the authoring tools and trimesh
    if suffix in (".glb", ".gltf"):
        mode = {True: "convex_hull", False: "none", "convex_decomposition": "coacd"}.get(collision, collision)
        mode = mode if mode in ("pieces", "coacd", "convex_hull", "box", "none") else "convex_hull"
        key = content_hash(src, f"glb2mjcf2:{mode}")
        out_dir = root / "mujoco" / key
        out_xml = out_dir / "model.xml"
        if out_xml.exists():
            return {"kind": "mjcf", "path": str(out_xml), "cached": True, "converted": True}
        try:
            import scipy  # noqa: F401
            import trimesh  # noqa: F401

            from ..authoring import solids
            from ..authoring.export import write_mjcf
            from ..authoring.mesh import Y_TO_Z, joined
            from ..authoring.model import read
        except ImportError as e:
            raise RuntimeError(
                f"MuJoCo cannot load {suffix} directly without 'trimesh' and 'scipy' installed "
                f"(pip install trimesh scipy), or provide a .obj/.stl/.xml model: {src_path}"
            ) from e
        upright = np.eye(4)
        upright[:3, :3] = Y_TO_Z.T  # glTF is Y up; its own origin is kept
        meshes = [piece.mesh.moved(upright) for piece in read(src).pieces]
        with _staged_dir(out_dir, lambda d: (d / "model.xml").exists()) as stage:
            write_mjcf(stage, joined(meshes), name=src.stem, solids=solids.of_meshes(meshes, mode))
        return {"kind": "mjcf", "path": str(out_xml), "cached": False, "converted": True}

    # USD -> cached MJCF via optional usd2mjcf CLI
    if suffix in (".usd", ".usda", ".usdc"):
        return _convert_usd_to_mjcf(
            src,
            backend_label="MuJoCo",
            cache_subdir="mujoco",
            cache_root=cache_root,
            alt_formats=".obj/.stl/.xml",
        )

    raise ValueError(f"unsupported asset format '{suffix}' for MuJoCo: {src_path}")


def prepare_genesis_asset(
    src_path: str,
    *,
    cache_root: Path | None = None,
) -> dict[str, Any]:
    """Prepare a 3D asset file for Genesis (natively handles .glb/.gltf/.obj/.stl/.ply/.urdf/.xml)."""
    src = Path(src_path)
    if not src.exists():
        raise FileNotFoundError(f"asset file not found: {src_path}")
    suffix = src.suffix.lower()
    if suffix in (".glb", ".gltf", ".obj", ".stl", ".ply"):
        return {"kind": "mesh", "path": str(src.resolve()), "cached": False, "converted": False}
    if suffix in (".xml", ".mjcf"):
        return {"kind": "mjcf", "path": str(src.resolve()), "cached": False, "converted": False}
    if suffix == ".urdf":
        return {"kind": "urdf", "path": str(src.resolve()), "cached": False, "converted": False}
    if suffix in (".usd", ".usda", ".usdc"):
        return _convert_usd_to_mjcf(
            src,
            backend_label="Genesis",
            cache_subdir="genesis",
            cache_root=cache_root,
            alt_formats=".glb/.obj/.stl/.urdf",
        )
    raise ValueError(f"unsupported asset format '{suffix}' for Genesis: {src_path}")
