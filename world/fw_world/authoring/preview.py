"""Pictures to check a model or a world by: an asset's thumbnail and its four sides (to tell where its front is), and
a world from the top or at an angle (to see where things stand). Orthographic, at each point the face that is nearest,
shaded by its normal (no backend, no GPU: numpy, and matplotlib for what is written on them).
"""

from __future__ import annotations

import math
import threading
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import numpy as np

from .mesh import Y_TO_Z, Mesh
from .model import load

LIGHT = np.array([0.35, -0.5, 0.8])
LIGHT = LIGHT / np.linalg.norm(LIGHT)
SIDES = {  # label -> (azimuth, elevation) of the camera, degrees; azimuth -90 looks from -Y toward +Y
    "-Y (front)": (-90.0, 12.0),
    "+X": (0.0, 12.0),
    "+Y": (90.0, 12.0),
    "-X": (180.0, 12.0),
}
VIEWS = {"top": (-90.0, 90.0), "iso": (-60.0, 35.0), "front": (-90.0, 10.0), "side": (0.0, 10.0)}
THUMBNAIL_PX = 256
_AT_ONCE = 1 << 20  # points of a picture looked at together: how much memory one of a whole town takes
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

    def mesh(self) -> Mesh:
        """All that is in it as one model."""
        corners = np.concatenate([np.zeros((0, 3, 3)), *self.tris])
        rgb = np.concatenate([np.zeros((0, 3)), *self.rgb])
        return Mesh(corners.reshape(-1, 3), np.arange(3 * len(corners)).reshape(-1, 3), rgb)


def _seen(scene: Scene, right: np.ndarray, up: np.ndarray, back: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The faces of a scene as a camera has them: (k, 3, 3) corners by x and y on the picture and how near they are (m),
    and (k, 3) their colours in its light."""
    tris = np.concatenate([np.zeros((0, 3, 3)), *scene.tris])
    rgb = np.concatenate([np.zeros((0, 3)), *scene.rgb])
    n = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1), 1e-12)[:, None]
    keep = np.abs(n @ back) > 1e-6  # of one seen from its edge there is nothing to be seen
    tris, rgb, n = tris[keep], rgb[keep], n[keep]
    n = np.where((n @ back)[:, None] < 0, -n, n)  # double-sided: shade the side the camera sees
    shade = 0.55 + 0.45 * np.clip(n @ LIGHT, 0, 1)
    return tris @ np.stack([right, up, back], axis=1), np.clip(rgb * shade[:, None], 0, 1)


def _whole(first: np.ndarray, last: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The whole numbers from first[i] to last[i], for one i after the other: the i of each, and the number."""
    n = np.maximum(last - first + 1, 0)
    i = np.repeat(np.arange(len(n)), n)
    return i, first[i] + np.arange(len(i)) - (np.cumsum(n) - n)[i]


def _points(faces: np.ndarray, width: int, height: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """The points of a picture whose middles are in a face, row by row: which face, which point, and how near it is
    there."""

    def middles(low: np.ndarray, high: np.ndarray, end: int) -> tuple[np.ndarray, np.ndarray]:
        first, last = np.ceil(np.clip(low, 0, end) - 0.5), np.floor(np.clip(high, 0, end) - 0.5)
        return _whole(first.astype(np.int64), last.astype(np.int64))

    corners = np.take_along_axis(faces, np.argsort(faces[:, :, 1], axis=1)[:, :, None], axis=1)  # from the lowest up
    face, row = middles(corners[:, 0, 1], corners[:, 2, 1], height)

    def edge(a: int, b: int) -> np.ndarray:
        """Where an edge of the face is at the middle of a row: x, and how near."""
        low, high = corners[face, a], corners[face, b]
        part = (row + 0.5 - low[:, 1]) / np.maximum(high[:, 1] - low[:, 1], 1e-12)
        return (low + part[:, None] * (high - low))[:, ::2]

    long = edge(0, 2)
    bent = np.where((row + 0.5 < corners[face, 1, 1])[:, None], edge(0, 1), edge(1, 2))
    turned = (long[:, 0] > bent[:, 0])[:, None]
    left, right = np.where(turned, bent, long), np.where(turned, long, bent)
    slope = (right[:, 1] - left[:, 1]) / np.maximum(right[:, 0] - left[:, 0], 1e-12)
    i, column = middles(left[:, 0], right[:, 0], width)
    return face[i], row[i] * width + column, left[i, 1] + (column + 0.5 - left[i, 0]) * slope[i]


def nearest(faces: np.ndarray, width: int, height: int) -> np.ndarray:
    """Which face is nearest at each point of a picture, (height, width) with the lowest row first; -1: none. faces:
    (k, 3, 3), corners by x and y in points and how near they are. Of two as near it is the later one."""
    seen, near = np.full(width * height, -1), np.full(width * height, -np.inf)
    low, high = (np.clip(xy, 0, [width, height]) for xy in (faces[:, :, :2].min(axis=1), faces[:, :, :2].max(axis=1)))
    parts = np.cumsum(np.prod(high - low + 1, axis=1)) // _AT_ONCE
    for some in np.split(np.arange(len(faces)), np.flatnonzero(np.diff(parts)) + 1):
        face, point, z = _points(faces[some], width, height)
        front = z >= near[point]
        face, point, z = some[face[front]], point[front], z[front]
        order = np.argsort(z, kind="stable")  # what is put at a point last stays there
        seen[point[order]], near[point[order]] = face[order], z[order]
    return seen.reshape(height, width)


def _picture(faces: np.ndarray, colors: np.ndarray, low: np.ndarray, high: np.ndarray, per_m: float) -> np.ndarray:
    """What is between two corners of the picture (m), `per_m` points to a metre: (rows, columns, 4) RGBA, the lowest row
    first; where nothing is it is see-through."""
    width, height = np.maximum(np.rint((high - low) * per_m), 1).astype(int)
    points = (faces - [*low, 0.0]) * [width / (high[0] - low[0]), height / (high[1] - low[1]), 1.0]
    return np.vstack([np.insert(colors, 3, 1.0, axis=1), np.zeros((1, 4))])[nearest(points, width, height)]


def _draw_faces(
    ax: Any,
    scene: Scene,
    basis: tuple[np.ndarray, np.ndarray, np.ndarray],
    extent: tuple[float, float, float, float] | None,
) -> tuple[np.ndarray, np.ndarray]:
    """Draws the faces of a scene, of which `extent` is seen; the corners of all of them on the picture (m)."""
    from matplotlib.collections import PolyCollection  # pyright: ignore[reportMissingImports]

    faces, colors = _seen(scene, *basis)
    if not len(faces):
        return np.array([-5.0, -5.0]), np.array([5.0, 5.0])
    lo, hi = faces[:, :, :2].min(axis=(0, 1)), faces[:, :, :2].max(axis=(0, 1))
    low, high = lo, hi
    if extent:
        low, high = np.maximum(lo, extent[::2]), np.minimum(hi, extent[1::2])
    if (high > low).all():
        box = ax.get_window_extent()
        rgba = _picture(faces, colors, low, high, 2 * max(box.width, box.height) / float((high - low).max()))
        white = rgba[..., :3] + 1 - rgba[..., 3:]  # paper
        ax.imshow(white, extent=(low[0], high[0], low[1], high[1]), origin="lower")
    for t in scene.flagged:
        outline = t @ np.stack(basis[:2], axis=1)
        ax.add_collection(PolyCollection(outline, facecolors="none", edgecolors=(0.9, 0.1, 0.1), linewidths=0.6))  # pyright: ignore[reportArgumentType]  matplotlib's types say a sequence; it takes this (N, k, 2) array
    return lo, hi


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
    pad = 0.05 * float((hi - lo).max()) or 0.1  # m: around nothing at all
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
        lo, hi = _draw_faces(ax, scene, (right, up, back), extent)
        lo, hi = _draw_overlays(ax, scene, right, up, elevation, lo, hi)
        _configure_axes(ax, lo, hi, elevation=elevation, grid=grid, title=title, extent=extent)
        if fig is not None:
            fig.tight_layout()
            fig.savefig(str(out))
    finally:
        if fig is not None:
            plt.close(fig)


def thumbnail(path: str | Path, mesh: Mesh) -> None:
    """THUMBNAIL_PX square, see-through where nothing is, from the front-left and above (the -Y side, its front, in
    view)."""
    s = Scene()
    s.add(mesh, np.eye(3), np.zeros(3))
    faces, colors = _seen(s, *view_basis(-60, 25))
    lo, hi = faces[:, :, :2].min(axis=(0, 1)), faces[:, :, :2].max(axis=(0, 1))
    half = 0.54 * float((hi - lo).max())  # with a little around it
    fine = 4  # points to a pixel, each way
    rgba = _picture(faces, colors, (lo + hi) / 2 - half, (lo + hi) / 2 + half, THUMBNAIL_PX * fine / (2 * half))
    pixels = rgba.reshape(THUMBNAIL_PX, fine, THUMBNAIL_PX, fine, 4).mean(axis=(1, 3))
    pixels[..., :3] /= np.maximum(pixels[..., 3:], 1e-9)  # the colour of what is there, however little of a pixel it is
    _plt().imsave(str(path), np.clip(pixels, 0, 1), origin="lower")


FIND_FRONT = "The front is the side a person would face it from: give that panel's axis as --front."


def side_views(path: str | Path, mesh: Mesh, *, title: str = "", up_note: str = "", below: str = FIND_FRONT) -> None:
    """The model from -Y, +X, +Y and -X, each panel labelled, with its size: whichever side shows the front is the
    one to give `--front`, which `below` the title says. The mesh is drawn as given (Z up)."""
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
            f"{title}  size x {sx:.3f}  y {sy:.3f}  z {sz:.3f} (m){'  ' + up_note if up_note else ''}\n{below}",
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


_MODEL_CACHE_LOCK = threading.Lock()
_MODEL_CACHE: OrderedDict[tuple[str, int], Mesh] = OrderedDict()


def model_mesh(file: str) -> Mesh:
    """A model file in the world's axes (Z up, metres), its own origin kept: as a backend places it."""
    p = Path(file)
    mtime_ns = p.stat().st_mtime_ns if p.exists() else 0
    key = (file, mtime_ns)
    with _MODEL_CACHE_LOCK:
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
    mesh = replace(m, verts=v)
    with _MODEL_CACHE_LOCK:
        _MODEL_CACHE[key] = mesh
        _MODEL_CACHE.move_to_end(key)
        while len(_MODEL_CACHE) > _MODEL_CACHE_MAX:
            _MODEL_CACHE.popitem(last=False)
    return mesh


def world_scene(ir: dict[str, Any], *, flagged: set[str] | None = None, labels: bool = True) -> tuple[Scene, list[str]]:
    """The world's objects (WorldIR: files resolved, groups nested) as a Scene; and what could not be drawn."""
    from ..core.bodies import flatten_objects
    from ..core.sensor_math import rotate_many

    flagged = flagged or set()
    s, problems = Scene(), []
    for name, o in flatten_objects(ir.get("objects") or {}):
        rot = rotate_many(o["quat"], np.eye(3)).T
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
            m = replace(m, verts=m.verts * sc)
            s.add(m.painted(o["color"][:3]) if o.get("color") else m, rot, pos, flag)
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
