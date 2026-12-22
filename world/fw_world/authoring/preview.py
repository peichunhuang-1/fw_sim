"""Pictures to check a model or a world by: an asset's thumbnail and its four sides (to tell where its front is), and
a world from the top or at an angle (to see where things stand). Orthographic, faces drawn far to near (no backend,
no GPU: matplotlib only), shaded by their normal.
"""

from __future__ import annotations

import math
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from .mesh import Y_TO_Z, Mesh, load

LIGHT = np.array([0.35, -0.5, 0.8])
LIGHT = LIGHT / np.linalg.norm(LIGHT)
SIDES = {  # label -> (azimuth, elevation) of the camera, degrees; azimuth -90 looks from -Y toward +Y
    "-Y (front)": (-90.0, 12.0),
    "+X": (0.0, 12.0),
    "+Y": (90.0, 12.0),
    "-X": (180.0, 12.0),
}
VIEWS = {"top": (-90.0, 90.0), "iso": (-60.0, 35.0), "front": (-90.0, 10.0), "side": (0.0, 10.0)}
_MODEL_CACHE_MAX = 64


def _plt() -> Any:
    import matplotlib  # pyright: ignore[reportMissingImports]

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt  # pyright: ignore[reportMissingImports]

    return plt


def view_basis(azimuth: float, elevation: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """(right, up, toward the camera) for a camera at azimuth (from +X, counter-clockwise) and elevation, degrees."""
    a, e = math.radians(azimuth), math.radians(elevation)
    back = np.array([math.cos(e) * math.cos(a), math.cos(e) * math.sin(a), math.sin(e)])
    # looking straight down, "up" on the picture is the way the camera faces: azimuth -90 -> +y up, x right
    world_up = np.array([0.0, 0.0, 1.0]) if abs(e) < math.radians(89.9) else np.array([-math.cos(a), -math.sin(a), 0.0])
    right = np.cross(world_up, back)
    right /= np.linalg.norm(right)
    up = np.cross(back, right)
    return right, up, back


@dataclass
class Scene:
    """Triangles in the world with an sRGB colour each, and what to mark: names at points, robots, problems."""

    tris: list[np.ndarray] = field(default_factory=list)  # (k, 3, 3)
    rgb: list[np.ndarray] = field(default_factory=list)  # (k, 3)
    labels: list[tuple[str, np.ndarray]] = field(default_factory=list)
    robots: list[tuple[str, np.ndarray, float]] = field(default_factory=list)
    flagged: list[np.ndarray] = field(default_factory=list)  # (k, 3, 3) triangles to outline in red

    def add(self, mesh: Mesh, rot: np.ndarray, pos: np.ndarray, flag: bool = False) -> None:
        v = mesh.verts @ rot.T + pos
        t = v[mesh.faces]
        self.tris.append(t)
        self.rgb.append(mesh.face_rgb)
        if flag:
            self.flagged.append(t)


def _draw_triangles(
    ax: Any, scene: Scene, right: np.ndarray, up: np.ndarray, back: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    if not scene.tris:
        return np.array([-5.0, -5.0]), np.array([5.0, 5.0])
    tris = np.concatenate(scene.tris)
    rgb = np.concatenate(scene.rgb)
    n = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    nl = np.linalg.norm(n, axis=1)
    keep = nl > 1e-12
    tris, rgb, n = tris[keep], rgb[keep], n[keep] / nl[keep, None]
    n = np.where((n @ back)[:, None] < 0, -n, n)  # double-sided: shade the side the camera sees
    shade = 0.55 + 0.45 * np.clip(n @ LIGHT, 0, 1)
    col = np.clip(rgb * shade[:, None], 0, 1)
    depth = (tris @ back).mean(axis=1)  # centroids: a big face does not jump ahead of a small one on it
    order = np.argsort(depth)
    p2 = np.stack([tris @ right, tris @ up], axis=2)[order]
    from matplotlib.collections import PolyCollection  # pyright: ignore[reportMissingImports]

    ax.add_collection(PolyCollection(p2, facecolors=col[order], edgecolors=col[order], linewidths=0.2))  # pyright: ignore[reportArgumentType]  matplotlib's types say a sequence; it takes this (N, k, 2) array
    for t in scene.flagged:
        q = np.stack([t @ right, t @ up], axis=2)
        ax.add_collection(PolyCollection(q, facecolors="none", edgecolors=(0.9, 0.1, 0.1), linewidths=0.6))  # pyright: ignore[reportArgumentType]  matplotlib's types say a sequence; it takes this (N, k, 2) array
    return p2.reshape(-1, 2).min(axis=0), p2.reshape(-1, 2).max(axis=0)


def _draw_overlays(
    ax: Any,
    scene: Scene,
    right: np.ndarray,
    up: np.ndarray,
    elevation: float,
    lo: np.ndarray,
    hi: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    for name, p, yaw in scene.robots:
        x, y = float(p @ right), float(p @ up)
        ax.plot([x], [y], marker="o", markersize=9, color=(0.85, 0.2, 0.6), zorder=5)
        if elevation > 80:
            dx, dy = math.cos(math.radians(yaw)), math.sin(math.radians(yaw))
            ax.arrow(x, y, dx * 0.8, dy * 0.8, width=0.06, color=(0.85, 0.2, 0.6), zorder=5)
        ax.annotate(name, (x, y), xytext=(6, 6), textcoords="offset points", fontsize=8, color=(0.6, 0.0, 0.4))
        lo, hi = np.minimum(lo, [x - 1, y - 1]), np.maximum(hi, [x + 1, y + 1])
    for name, p in scene.labels:
        ax.annotate(name, (float(p @ right), float(p @ up)), fontsize=6, ha="center", color=(0.1, 0.1, 0.3), zorder=6)
    return lo, hi


def _configure_axes(
    ax: Any,
    lo: np.ndarray,
    hi: np.ndarray,
    *,
    elevation: float,
    grid: bool,
    title: str | None,
    extent: tuple[float, float, float, float] | None,
) -> None:
    pad = max(0.05 * float((hi - lo).max()), 0.1)
    if extent:
        ax.set_xlim(extent[0], extent[1])
        ax.set_ylim(extent[2], extent[3])
    else:
        ax.set_xlim(lo[0] - pad, hi[0] + pad)
        ax.set_ylim(lo[1] - pad, hi[1] + pad)
    if grid and elevation > 80:
        ax.grid(True, linewidth=0.3, alpha=0.5)
        ax.set_xlabel("x (m)")
        ax.set_ylabel("y (m)")
    else:
        ax.set_xticks([])
        ax.set_yticks([])
    if title:
        ax.set_title(title, fontsize=10)


def draw(
    scene: Scene,
    out: str | Path | None,
    *,
    azimuth: float = -90.0,
    elevation: float = 90.0,
    size_px: int = 1200,
    title: str | None = None,
    grid: bool = True,
    ax: Any = None,
    extent: tuple[float, float, float, float] | None = None,
) -> None:
    """Draws the scene orthographically from (azimuth, elevation); top view: elevation 90 (x right, y up)."""
    plt = _plt()
    right, up, back = view_basis(azimuth, elevation)
    own = ax is None
    fig = plt.figure(figsize=(size_px / 100, size_px / 100), dpi=100) if own else None
    try:
        if fig is not None:
            ax = fig.add_subplot(111)
        ax.set_aspect("equal")
        lo, hi = _draw_triangles(ax, scene, right, up, back)
        lo, hi = _draw_overlays(ax, scene, right, up, elevation, lo, hi)
        _configure_axes(ax, lo, hi, elevation=elevation, grid=grid, title=title, extent=extent)
        if fig is not None:
            fig.tight_layout()
            fig.savefig(str(out))
    finally:
        if fig is not None:
            plt.close(fig)


def thumbnail(path: str | Path, mesh: Mesh) -> None:
    """256 px, from the front-left and above (the -Y side, its front, in view)."""
    plt = _plt()
    fig = plt.figure(figsize=(2.56, 2.56), dpi=100)
    try:
        ax = fig.add_subplot(111)
        s = Scene()
        s.add(mesh, np.eye(3), np.zeros(3))
        draw(s, None, azimuth=-60, elevation=25, ax=ax, grid=False)
        ax.set_axis_off()
        fig.subplots_adjust(0, 0, 1, 1)
        fig.savefig(str(path), transparent=True)
    finally:
        plt.close(fig)


def side_views(path: str | Path, mesh: Mesh, *, title: str = "", up_note: str = "") -> None:
    """The model from -Y, +X, +Y and -X, each panel labelled, with its size: whichever side shows the front is the
    one to give `--front`. The mesh is drawn as given (Z up)."""
    plt = _plt()
    fig, axes = plt.subplots(1, 5, figsize=(17, 3.8), dpi=72, gridspec_kw={"width_ratios": [1, 1, 1, 1, 1]})
    try:
        s = Scene()
        s.add(mesh, np.eye(3), np.zeros(3))
        for ax, (label, (az, el)) in zip(axes[:4], SIDES.items()):
            draw(s, None, azimuth=az, elevation=el, ax=ax, grid=False, title=f"seen from {label.split()[0]}")
            ax.set_xlabel(label, fontsize=9)
        draw(s, None, azimuth=-90, elevation=90, ax=axes[4], grid=True, title="top (x right, y up)")
        sx, sy, sz = mesh.size
        fig.suptitle(
            f"{title}  size x {sx:.3f}  y {sy:.3f}  z {sz:.3f} (m){'  ' + up_note if up_note else ''}"
            "\nThe front is the side a person would face it from: give that panel's axis as --front.",
            fontsize=10,
        )
        fig.tight_layout()
        fig.savefig(str(path))
    finally:
        plt.close(fig)


# ---------------------------------------------------------------------------------------------------------- worlds


def _primitive(o: dict[str, Any]) -> Mesh | None:
    import trimesh  # pyright: ignore[reportMissingImports]

    s = np.asarray(o.get("scale", [1.0, 1.0, 1.0]), dtype=float)
    if "box" in o:
        tm = trimesh.creation.box(extents=np.asarray(o["box"], dtype=float) * s)
    elif "cylinder" in o:
        c = o["cylinder"]
        tm = trimesh.creation.cylinder(radius=c["radius"] * max(s[0], s[1]), height=c["height"] * s[2], sections=24)
    elif "sphere" in o:
        tm = trimesh.creation.icosphere(subdivisions=2, radius=o["sphere"]["radius"] * float(s.max()))
    elif "plane" in o:
        px, py = o["plane"]
        tm = trimesh.creation.box(extents=[px * s[0], py * s[1], 0.001])
    else:
        return None
    col = o.get("color") or [0.30, 0.62, 0.82]
    return Mesh(
        np.asarray(tm.vertices), np.asarray(tm.faces), np.tile(np.asarray(col[:3], dtype=float), (len(tm.faces), 1))
    )


_MODEL_CACHE: OrderedDict[tuple[str, int], Mesh] = OrderedDict()


def model_mesh(file: str) -> Mesh:
    """A model file in the world's axes (Z up, metres), its own origin kept: as a backend places it."""
    p = Path(file)
    mtime_ns = p.stat().st_mtime_ns if p.exists() else 0
    key = (file, mtime_ns)
    cached = _MODEL_CACHE.get(key)
    if cached is not None:
        _MODEL_CACHE.move_to_end(key)
        return cached
    m, info = load(file)
    v = m.verts
    if info.up == "Y":
        v = v @ Y_TO_Z.T
    if info.meters_per_unit:
        v = v * info.meters_per_unit
    mesh = Mesh(v, m.faces, m.face_rgb)
    _MODEL_CACHE[key] = mesh
    while len(_MODEL_CACHE) > _MODEL_CACHE_MAX:
        _MODEL_CACHE.popitem(last=False)
    return mesh


def world_scene(ir: dict[str, Any], *, flagged: set[str] | None = None, labels: bool = True) -> tuple[Scene, list[str]]:
    """The world's objects (WorldIR: files resolved, groups nested) as a Scene; and what could not be drawn."""
    from ..backends.base import flatten_objects, quat_wxyz_to_matrix

    flagged = flagged or set()
    s, problems = Scene(), []
    for name, o in flatten_objects(ir.get("objects") or {}):
        q = o.get("_quat_wxyz") or [1.0, 0.0, 0.0, 0.0]
        rot = quat_wxyz_to_matrix(q)
        pos = np.asarray(o["position"], dtype=float)
        top = name.split("/")[0]
        flag = name in flagged or top in flagged
        if "file" in o:
            try:
                m = model_mesh(o["file"])
            except Exception as e:  # a missing or unreadable model: record and skip drawing
                problems.append(f"{name}: {e}")
                continue
            sc = np.asarray(o.get("scale", [1.0, 1.0, 1.0]), dtype=float)
            col = o.get("color")
            rgb = np.tile(np.asarray(col[:3], dtype=float), (len(m.faces), 1)) if col else m.face_rgb
            s.add(Mesh(m.verts * sc, m.faces, rgb), rot, pos, flag)
        else:
            m = _primitive(o)
            if m is not None:
                s.add(m, rot, pos, flag)
        if labels:
            s.labels.append((name, pos))
    for ns, r in (ir.get("robots") or {}).items():
        s.robots.append((ns, np.asarray(r.get("position", [0, 0, 0]), dtype=float), float(r.get("yaw", 0.0))))
    return s, problems


def render_world(
    ir: dict[str, Any],
    out: str | Path,
    *,
    view: str = "top",
    azimuth: float | None = None,
    elevation: float | None = None,
    flagged: set[str] | None = None,
    labels: bool | None = None,
    size_px: int = 1400,
    extent: tuple[float, float, float, float] | None = None,
) -> list[str]:
    """Draws a WorldIR to a PNG; returns the objects it could not draw."""
    az, el = VIEWS.get(view, VIEWS["top"])
    az = az if azimuth is None else azimuth
    el = el if elevation is None else elevation
    n = sum(1 for _ in (ir.get("objects") or {}))
    scene, problems = world_scene(ir, flagged=flagged, labels=(n <= 200 and el > 80) if labels is None else labels)
    title = f"{ir.get('name', 'world')} - {view if azimuth is None else f'az {az:g} el {el:g}'}"
    if flagged:
        title += f"  (red: {len(flagged)} with problems)"
    draw(scene, out, azimuth=az, elevation=el, size_px=size_px, title=title, extent=extent)
    return problems
