"""External package & scan-table cache for aCodeDog/OmniPerception (CoRL 2025).

Livox non-repetitive scan patterns (`scan_mode/*.npy`, ~43 MB total) are never checked into git or
bundled into the VS Code `.vsix`. Instead, they are resolved in three tiers:

1. Explicit path (`cache_dir` / `FW_SIM_OMNIPERCEPTION_DIR`) or container bind-mount (`/opt/omniperception`).
2. An installed `LidarSensor` Python package (`pip install --no-deps -e` from OmniPerception).
3. On-demand fetch-once from the pinned upstream commit into `~/.local/share/fw_sim/packages/omniperception`
   with SHA-256 integrity verification and atomic writes.
"""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import os
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

OMNIPERCEPTION_REPO = "https://github.com/aCodeDog/OmniPerception"
OMNIPERCEPTION_COMMIT = "a1059ae3ffb91ebea2854f8633a28027a0477d1c"
OMNIPERCEPTION_SHORT_SHA = OMNIPERCEPTION_COMMIT[:12]
OMNIPERCEPTION_RAW_BASE = (
    f"https://raw.githubusercontent.com/aCodeDog/OmniPerception/{OMNIPERCEPTION_COMMIT}"
    "/LidarSensor/LidarSensor/sensor_pattern/sensor_lidar/scan_mode"
)

CACHE_ENV = "FW_SIM_OMNIPERCEPTION_DIR"
NO_DOWNLOAD_ENV = "FW_SIM_NO_DOWNLOAD"
CONTAINER_CACHE_DIR = "/opt/omniperception"


@dataclass(frozen=True)
class LivoxSpec:
    name: str
    filename: str
    samples: int
    range_min: float
    range_max: float
    size_bytes: int
    sha256: str
    hfov_deg: float
    vfov_deg: float


# Pinned to aCodeDog/OmniPerception @ a1059ae3ffb91ebea2854f8633a28027a0477d1c
LIVOX_SPECS: dict[str, LivoxSpec] = {
    "mid360": LivoxSpec(
        name="mid360",
        filename="mid360.npy",
        samples=20000,
        range_min=0.1,
        range_max=70.0,
        size_bytes=6400128,
        sha256="9fa0165576f0060488254f04bd647a891004d4f4faa6e9b03b69d830c117c9a3",
        hfov_deg=360.0,
        vfov_deg=59.0,
    ),
    "avia": LivoxSpec(
        name="avia",
        filename="avia.npy",
        samples=24000,
        range_min=0.1,
        range_max=200.0,
        size_bytes=7680128,
        sha256="2054fc915ad5e141d366b62d039eaa3ae936c437f65f5d1b926046d06b239f31",
        hfov_deg=70.4,
        vfov_deg=77.2,
    ),
    "horizon": LivoxSpec(
        name="horizon",
        filename="horizon.npy",
        samples=24000,
        range_min=0.1,
        range_max=200.0,
        size_bytes=7680128,
        sha256="bf7706c899b0c253e75054c799f2cf94161e9d1c9e8fed9aad0f46f20d839399",
        hfov_deg=81.7,
        vfov_deg=25.1,
    ),
    "hap": LivoxSpec(
        name="hap",
        filename="HAP.npy",
        samples=45300,
        range_min=0.1,
        range_max=200.0,
        size_bytes=8388728,
        sha256="0a1552624f3f377aa6daeff0e69797d00cd6089a4cc646a16f19868048623825",
        hfov_deg=120.0,
        vfov_deg=25.0,
    ),
    "mid40": LivoxSpec(
        name="mid40",
        filename="mid40.npy",
        samples=24000,
        range_min=0.1,
        range_max=200.0,
        size_bytes=3200128,
        sha256="87e0b43474689af940943d4daa8e026175349f7149ee85d56795b54c1a2c1973",
        hfov_deg=38.4,
        vfov_deg=38.4,
    ),
    "mid70": LivoxSpec(
        name="mid70",
        filename="mid70.npy",
        samples=10000,
        range_min=0.1,
        range_max=90.0,
        size_bytes=3200128,
        sha256="fed2a4eda89bd74173b7ba4c3eb8f001bb55394cdc3945e02b3880b436f4150e",
        hfov_deg=70.4,
        vfov_deg=70.4,
    ),
    "tele": LivoxSpec(
        name="tele",
        filename="tele.npy",
        samples=24000,
        range_min=0.1,
        range_max=200.0,
        size_bytes=7680128,
        sha256="3a5d0240fdafd95d7ebe34caee421dcbd9cb5c86f72b3ea87f59ea1065b8bd35",
        hfov_deg=14.5,
        vfov_deg=16.1,
    ),
}

# Process-wide cache of read-only float32 unit direction arrays keyed by (resolved path, mtime_ns, size).
_DIRS_CACHE: dict[tuple[str, int, int], np.ndarray] = {}


def normalize_livox_name(name: str) -> str:
    key = name.strip().lower()
    if key not in LIVOX_SPECS:
        known = ", ".join(LIVOX_SPECS)
        raise ValueError(f"unknown Livox scan pattern {name!r}; expected one of: {known}")
    return key


def default_cache_dir() -> Path:
    """Host-shared cache directory (override via `FW_SIM_OMNIPERCEPTION_DIR`)."""
    env = os.environ.get(CACHE_ENV, "").strip()
    if env:
        return Path(env).expanduser()
    return Path.home() / ".local" / "share" / "fw_sim" / "packages" / "omniperception"


def _candidate_files(root: Path, filename: str) -> list[Path]:
    return [
        root / "scan_mode" / filename,
        root / OMNIPERCEPTION_SHORT_SHA / "scan_mode" / filename,
        root / "LidarSensor" / "LidarSensor" / "sensor_pattern" / "sensor_lidar" / "scan_mode" / filename,
        root / "LidarSensor" / "sensor_pattern" / "sensor_lidar" / "scan_mode" / filename,
        root / filename,
    ]


def _installed_package_scan_mode(filename: str) -> Path | None:
    try:
        spec = importlib.util.find_spec("LidarSensor")
    except (ImportError, ValueError):
        return None
    if spec is None or not spec.submodule_search_locations:
        return None
    for loc in spec.submodule_search_locations:
        candidate = Path(loc) / "sensor_pattern" / "sensor_lidar" / "scan_mode" / filename
        if candidate.is_file():
            return candidate
    return None


def find_scan_mode_file(pattern: str, *, cache_dir: Path | str | None = None) -> Path | None:
    """Locate a cached Livox `.npy` scan table across explicit dir, container mount, installed package, and host cache."""
    spec = LIVOX_SPECS[normalize_livox_name(pattern)]
    roots: list[Path] = []
    if cache_dir is not None:
        roots.append(Path(cache_dir).expanduser())
    else:
        env = os.environ.get(CACHE_ENV, "").strip()
        if env:
            roots.append(Path(env).expanduser())
        roots.append(Path(CONTAINER_CACHE_DIR))

    for root in roots:
        for candidate in _candidate_files(root, spec.filename):
            if candidate.is_file() and candidate.stat().st_size > 0:
                return candidate

    if cache_dir is None:
        pkg_hit = _installed_package_scan_mode(spec.filename)
        if pkg_hit is not None:
            return pkg_hit
        for candidate in _candidate_files(default_cache_dir(), spec.filename):
            if candidate.is_file() and candidate.stat().st_size > 0:
                return candidate
    return None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _write_manifest(root: Path) -> None:
    manifest = root / "manifest.json"
    if manifest.exists():
        return
    with contextlib.suppress(OSError):
        manifest.write_text(
            json.dumps(
                {
                    "source": OMNIPERCEPTION_REPO,
                    "commit": OMNIPERCEPTION_COMMIT,
                    "attribution": "aCodeDog/OmniPerception (CoRL 2025)",
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )


def fetch_scan_mode(
    pattern: str,
    *,
    cache_dir: Path | str | None = None,
    url_base: str | None = None,
    verify_sha256: bool = True,
    force: bool = False,
    timeout: float = 60.0,
) -> Path:
    """Download one Livox `.npy` scan table from the pinned OmniPerception commit into `cache_dir`."""
    spec = LIVOX_SPECS[normalize_livox_name(pattern)]
    root = Path(cache_dir).expanduser() if cache_dir is not None else default_cache_dir()
    target_dir = root / "scan_mode"
    target = target_dir / spec.filename

    if (
        not force
        and target.is_file()
        and target.stat().st_size > 0
        and (not verify_sha256 or sha256_file(target) == spec.sha256)
    ):
        return target

    target_dir.mkdir(parents=True, exist_ok=True)
    url = f"{(url_base or OMNIPERCEPTION_RAW_BASE).rstrip('/')}/{spec.filename}"
    tmp = target_dir / f".{spec.filename}.tmp.{os.getpid()}"
    h = hashlib.sha256()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "fw-sim-omniperception/1"})
        with urllib.request.urlopen(req, timeout=timeout) as resp, open(tmp, "wb") as out:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
        digest = h.hexdigest()
        if verify_sha256 and digest != spec.sha256:
            raise ValueError(
                f"SHA-256 mismatch for {spec.filename}: expected {spec.sha256}, got {digest} (from {url})"
            )
        os.replace(tmp, target)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise
    _write_manifest(root)
    return target


def resolve_scan_mode(
    pattern: str,
    *,
    auto_fetch: bool = True,
    cache_dir: Path | str | None = None,
    url_base: str | None = None,
    verify_sha256: bool = True,
) -> Path:
    """Return a local path to the Livox `.npy` file, fetching it once on demand if allowed."""
    key = normalize_livox_name(pattern)
    found = find_scan_mode_file(key, cache_dir=cache_dir)
    if found is not None:
        return found
    spec = LIVOX_SPECS[key]
    no_dl = os.environ.get(NO_DOWNLOAD_ENV, "").strip() in ("1", "true", "TRUE", "yes")
    if auto_fetch and not no_dl:
        try:
            return fetch_scan_mode(key, cache_dir=cache_dir, url_base=url_base, verify_sha256=verify_sha256)
        except Exception as err:
            raise FileNotFoundError(
                f"Livox scan pattern {key!r} ({spec.filename}) is not cached and download failed ({err}). "
                f"Run 'fw-sim sensor fetch {key}' on a host with internet access or set {CACHE_ENV}."
            ) from err
    raise FileNotFoundError(
        f"Livox scan pattern {key!r} ({spec.filename}) is not cached. "
        f"Run 'fw-sim sensor fetch {key}' or place {spec.filename} under {default_cache_dir() / 'scan_mode'}."
    )


def list_scan_modes(*, cache_dir: Path | str | None = None) -> list[dict[str, Any]]:
    """Summary of all supported Livox scan tables and whether each is currently cached."""
    out: list[dict[str, Any]] = []
    for name, spec in LIVOX_SPECS.items():
        path = find_scan_mode_file(name, cache_dir=cache_dir)
        out.append(
            {
                "pattern": name,
                "filename": spec.filename,
                "samples": spec.samples,
                "size_mb": round(spec.size_bytes / (1024 * 1024), 2),
                "cached": path is not None,
                "path": str(path) if path is not None else None,
            }
        )
    return out


def angles_to_unit_dirs(angles: np.ndarray) -> np.ndarray:
    """Convert `(N, 2)` `[theta_rad, phi_rad]` angles (OmniPerception convention) to normalized `(N, 3)` float32 vectors."""
    arr = np.asarray(angles, dtype=np.float32)
    if arr.ndim != 2 or arr.shape[1] != 2 or arr.shape[0] < 1:
        raise ValueError(f"expected Livox scan table of shape (N, 2) with N >= 1, got {arr.shape}")
    theta = arr[:, 0]
    phi = arr[:, 1]
    cphi = np.cos(phi)
    dirs = np.stack([cphi * np.cos(theta), cphi * np.sin(theta), np.sin(phi)], axis=1).astype(np.float32)
    norms = np.linalg.norm(dirs, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    dirs /= norms
    return np.ascontiguousarray(dirs, dtype=np.float32)


def load_livox_unit_dirs(
    pattern: str,
    *,
    auto_fetch: bool = True,
    cache_dir: Path | str | None = None,
    url_base: str | None = None,
    verify_sha256: bool = True,
) -> np.ndarray:
    """Load and cache read-only `(M, 3)` float32 unit ray directions for a Livox pattern."""
    path = resolve_scan_mode(
        pattern,
        auto_fetch=auto_fetch,
        cache_dir=cache_dir,
        url_base=url_base,
        verify_sha256=verify_sha256,
    )
    st = path.stat()
    key = (str(path.resolve()), st.st_mtime_ns, st.st_size)
    cached = _DIRS_CACHE.get(key)
    if cached is not None:
        return cached
    raw = np.load(path, allow_pickle=False)
    dirs = angles_to_unit_dirs(raw)
    dirs.setflags(write=False)
    _DIRS_CACHE[key] = dirs
    return dirs
