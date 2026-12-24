"""A model file as an object of world.yaml asks for it: its scale, mass, colour and collision, put into MuJoCo's spec of
the file. MuJoCo attaches the spec; Genesis, whose own reader takes none of them for an MJCF, is given it as a file."""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

UNCOLORED = (0.5, 0.5, 0.5, 1.0)  # MJCF's colour of a geom whose file gives it none


def object_model(mj: Any, path: str, o: dict[str, Any], warn: Callable[[str], None]) -> Any:
    """The MjSpec of object `o` (flatten_objects) with model file `path`: one body, "object", free when it is not static."""
    file = mj.MjSpec.from_file(path)
    folder = Path(path).resolve().parent
    for asset, asset_dir in ((file.meshes, file.meshdir), (file.textures, file.texturedir)):
        for a in asset:
            if a.file:
                a.file = str(folder / asset_dir / a.file)
    scale = np.asarray(o.get("scale", (1.0, 1.0, 1.0)), dtype=float)
    if np.any(scale != 1.0):
        if np.any(scale != scale[0]) and _turned(file):
            warn(f"parts of {path} are turned: a scale of {scale.tolist()} is only near what it says")
        _scale(mj, file, scale)
    for geom in file.geoms:
        if o.get("collision") in (False, "none"):
            geom.contype = geom.conaffinity = 0
        if o.get("color") and not geom.material and np.allclose(geom.rgba, UNCOLORED):
            geom.rgba = [*o["color"], 1.0][:4]

    spec = mj.MjSpec()
    body = spec.worldbody.add_body(name="object")
    spec.attach(file, prefix="model/", frame=body.add_frame())
    if not o.get("static", True):
        body.add_freejoint()
        if o.get("mass") is not None:
            _set_mass(spec, float(o["mass"]))
    return spec


def written(spec: Any, folder: Path) -> str:
    """`spec` as a file in `folder`, named by what is in it."""
    spec.compile()
    xml = spec.to_xml()
    out = folder / f"{hashlib.sha256(xml.encode()).hexdigest()[:16]}.xml"
    if not out.exists():
        folder.mkdir(parents=True, exist_ok=True)
        out.write_text(xml)
    return str(out)


def _turned(spec: Any) -> bool:
    return any(not np.allclose(np.abs(e.quat), (1.0, 0.0, 0.0, 0.0)) for e in (*spec.bodies, *spec.geoms, *spec.frames))


def _scale(mj: Any, spec: Any, s: np.ndarray) -> None:
    kinds, volume = mj.mjtGeom, float(np.prod(s))
    for mesh in spec.meshes:
        mesh.scale = mesh.scale * s
    for e in (*spec.bodies, *spec.geoms, *spec.frames, *spec.joints, *spec.sites, *spec.cameras, *spec.lights):
        e.pos = e.pos * s
    for body in spec.bodies:
        body.ipos = body.ipos * s
        _times(body, volume, inertia=volume * float(np.mean(s)) ** 2)
    for geom in spec.geoms:
        geom.fromto = geom.fromto * np.tile(s, 2)  # not a number: it has none
        x, y, z = geom.size
        if geom.type == kinds.mjGEOM_SPHERE:
            geom.size = [x * s.max(), y, z]
        elif geom.type in (kinds.mjGEOM_CYLINDER, kinds.mjGEOM_CAPSULE):
            geom.size = [x * max(s[:2]), y * s[2], z]
        elif geom.type == kinds.mjGEOM_PLANE:
            geom.size = [x * s[0], y * s[1], z]
        elif geom.type != kinds.mjGEOM_MESH:
            geom.size = geom.size * s


def _set_mass(spec: Any, mass: float) -> None:
    now = float(spec.copy().compile().body_subtreemass[1])
    if now <= 0:
        return
    for geom in spec.geoms:
        geom.density *= mass / now
        geom.mass *= mass / now  # not a number: its density counts
    for body in spec.bodies:
        _times(body, mass / now, inertia=mass / now)


def _times(body: Any, mass: float, inertia: float) -> None:
    """Scale the mass that a body's own file entry gives it (without one, its geoms' counts)."""
    body.mass *= mass
    body.inertia = body.inertia * inertia
    body.fullinertia = body.fullinertia * inertia
