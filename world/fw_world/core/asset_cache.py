"""On-demand asset conversion and content-hash cache for simulator backends.

Design philosophy (minimal, zero-bloat pipeline):
- Asset Libraries store raw source 3D models (`.glb`, `.obj`, `.stl`, `.usd`, `.urdf`, `.xml`).
- Each backend uses its native importer first:
  * Genesis: natively loads `.glb`, `.obj`, `.stl`, `.urdf`, `.xml` with built-in CoACD (`convexify=True`).
  * Isaac Sim: natively loads `.usd`/`.usda`/`.usdc` and converts `.glb`/`.obj`/`.stl` via built-in
    `omni.kit.asset_converter` + PhysX `convexDecomposition`.
  * MuJoCo: natively loads `.xml`/`.mjcf` and `.obj`/`.stl` meshes via `MjSpec.add_mesh()`.
- Only when an explicit CLI converter (`obj2mjcf`, `usd2mjcf`) or `trimesh` is available AND needed
  for a format mismatch (e.g. `.glb` -> `.obj` for MuJoCo, `.obj` -> decomposed MJCF via `obj2mjcf`,
  `.usd` -> `.xml` via `usd2mjcf`), we convert on-demand into a SHA-256 content-addressed cache.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any


def default_cache_root() -> Path:
    env = os.environ.get("FW_SIM_ASSET_CACHE")
    if env:
        return Path(env)
    return Path(tempfile.gettempdir()) / "fw_sim" / "asset_cache"


def content_hash(file_path: str | Path, extra_key: str = "") -> str:
    """Compute a short deterministic SHA-256 hash of a file's contents (plus optional variant key)."""
    h = hashlib.sha256()
    p = Path(file_path)
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    if extra_key:
        h.update(extra_key.encode("utf-8"))
    return h.hexdigest()[:16]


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
    out_dir.mkdir(parents=True, exist_ok=True)
    out_xml = out_dir / f"{src.stem}.xml"
    res = subprocess.run(
        ["usd2mjcf", str(src), str(out_xml)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if res.returncode != 0 or not out_xml.exists():
        raise RuntimeError(f"usd2mjcf failed for {src}: {res.stderr.strip() or res.stdout.strip()}")
    return {"kind": "mjcf", "path": str(out_xml), "cached": False, "converted": True}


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
            out_dir.mkdir(parents=True, exist_ok=True)
            work_dir = out_dir / "src"
            work_dir.mkdir(exist_ok=True)
            shutil.copy2(src, work_dir / src.name)
            try:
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
                if res.returncode == 0:
                    xml = _find_first(work_dir, (".xml",))
                    if xml is not None:
                        return {"kind": "mjcf", "path": str(xml), "cached": False, "converted": True}
            except (OSError, subprocess.SubprocessError):
                pass  # graceful fallback to native mesh
        return {"kind": "mesh", "path": str(src.resolve()), "cached": False, "converted": False}

    # GLB / GLTF -> cached MJCF (Z up, a visual geom per colour, collision geoms) via the authoring tools and trimesh
    if suffix in (".glb", ".gltf"):
        mode = {True: "convex_hull", False: "none", "convex_decomposition": "coacd"}.get(collision, collision)
        mode = mode if mode in ("coacd", "convex_hull", "box", "none") else "convex_hull"
        key = content_hash(src, f"glb2mjcf:{mode}")
        out_dir = root / "mujoco" / key
        out_xml = out_dir / "model.xml"
        if out_xml.exists():
            return {"kind": "mjcf", "path": str(out_xml), "cached": True, "converted": True}
        try:
            from ..authoring.export import write_mjcf
            from ..authoring.mesh import Y_TO_Z, Mesh, load
        except ImportError as e:
            raise RuntimeError(
                f"MuJoCo cannot load {suffix} directly without 'trimesh' installed "
                f"(pip install trimesh), or provide a .obj/.stl/.xml model: {src_path}"
            ) from e
        mesh, _ = load(src)
        mesh = Mesh(mesh.verts @ Y_TO_Z.T, mesh.faces, mesh.face_rgb)  # glTF is Y up; its own origin is kept
        write_mjcf(out_dir, mesh, name=src.stem, collision=mode)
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
