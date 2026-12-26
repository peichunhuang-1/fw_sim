"""World.yaml's objects in MuJoCo's spec: a model file with the scale, mass, colour and collision its object asks for,
and bodies with what is on joints on them. MuJoCo attaches the spec; Genesis is given it as a file."""

from __future__ import annotations

import hashlib
import itertools
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import numpy as np

from .asset_cache import prepare_mujoco_asset
from .bodies import EMPTY, HERE, Body, as_a_block, rgba_from_spec

PLANE_THICKNESS = 0.01  # m: a `plane` that moves is a box this thin
# How hard a joint's friction holds what it can hold: with MuJoCo's own 0.9 a door on a slope creeps by degrees a second
FRICTION_IMPEDANCE = (0.999, 0.999, 0.001, 0.5, 2.0)
UNCOLORED = (0.5, 0.5, 0.5, 1.0)  # MJCF's colour of a geom whose file gives it none
NOTHING = 1e-12  # kg, or kg m^2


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
    still = o.get("static", True)
    if still:
        _exclude_neighbours(spec, body)
    else:
        body.add_freejoint()
    if o.get("mass") is not None or not still:
        _weigh(mj, spec, {"object": o.get("mass")})
    return spec


def add_shape(
    mj: Any, spec: Any, body: Any, name: str, o: dict[str, Any], warn: Callable[[str], None], at: Any
) -> None:
    """Object `o` (flatten_objects) as part of `body`, at the pose `at` (position, quaternion wxyz) on it."""
    types, scale = mj.mjtGeom, o.get("scale", [1.0, 1.0, 1.0])
    geom: dict[str, Any] = {}
    if "file" in o:
        prepared = prepare_mujoco_asset(o["file"], collision=o.get("collision", "coacd"))
        if prepared["kind"] == "mjcf":
            model = object_model(mj, prepared["path"], {**o, "static": True}, warn)
            spec.attach(model, prefix=f"{name}/", frame=body.add_frame(pos=at[0], quat=at[1]))
            return
        geom = {"type": types.mjGEOM_MESH, "meshname": f"fw_mesh/{name}"}
        spec.add_mesh(name=f"fw_mesh/{name}", file=prepared["path"], scale=scale)
    elif "box" in o:
        geom = {"type": types.mjGEOM_BOX, "size": [0.5 * a * b for a, b in zip(o["box"], scale)]}
    elif "cylinder" in o:
        radius, height = o["cylinder"]["radius"] * max(scale[:2]), o["cylinder"]["height"] * scale[2]
        geom = {"type": types.mjGEOM_CYLINDER, "size": [radius, 0.5 * height, 0.0]}
    elif "sphere" in o:
        geom = {"type": types.mjGEOM_SPHERE, "size": [o["sphere"]["radius"] * max(scale), 0.0, 0.0]}
    elif "plane" in o:
        x, y = (0.5 * a * b for a, b in zip(o["plane"], scale))
        if o.get("static", True):
            geom = {"type": types.mjGEOM_PLANE, "size": [x, y, 0.1]}
        else:
            geom = {"type": types.mjGEOM_BOX, "size": [x, y, 0.5 * PLANE_THICKNESS]}
    if o.get("mass") is not None:
        geom["mass"] = o["mass"]
    if o.get("collision") in (False, "none"):
        geom.update(contype=0, conaffinity=0)
    body.add_geom(rgba=rgba_from_spec(o), pos=at[0], quat=at[1], **geom)


def mechanism_model(mj: Any, root: Body, warn: Callable[[str], None]) -> Any:
    """The MjSpec of `root`, at the origin, and all that hangs on it, each body and joint by its name. Its parts do not
    collide with one another (bodies.py)."""
    spec = mj.MjSpec()
    spec.compiler.degree = False
    built = {}
    for b in root.tree():
        p, q = b.on_parent() if b.parent else HERE
        parent = built[b.parent.name] if b.parent else spec.worldbody
        body = built[b.name] = parent.add_body(name=b.name, pos=p, quat=_wxyz(q))
        if b.free:
            body.add_freejoint()
        if b.joint is not None:
            j = b.joint
            kind = mj.mjtJoint.mjJNT_HINGE if j.kind == "hinge" else mj.mjtJoint.mjJNT_SLIDE
            joint = body.add_joint(name=b.name, type=kind, axis=j.axis, pos=j.at)
            for key in ("damping", "stiffness"):  # newer MuJoCos take a polynomial
                setattr(joint, key, np.eye(1, np.size(getattr(joint, key)))[0] * getattr(j, key))
            joint.frictionloss, joint.solimp_friction = j.friction, FRICTION_IMPEDANCE
            joint.springref = j.rest
            joint.limited = mj.mjtLimited.mjLIMITED_FALSE
            if j.range is not None:
                joint.limited, joint.range = mj.mjtLimited.mjLIMITED_TRUE, j.range
        for part in b.parts:
            add_shape(mj, spec, body, part.name, part.spec, warn, (part.on[0], _wxyz(part.on[1])))
    _name_bodies(spec)
    names = [root.name] + [body.name for body in built[root.name].find_all("body")]
    for i, one in enumerate(names):
        for other in names[i + 1 :]:
            spec.add_exclude(bodyname1=one, bodyname2=other)
    _weigh(mj, spec, {b.name: b.mass for b in root.tree()})
    return spec


def _wxyz(q: Any) -> list[float]:
    x, y, z, w = (float(v) for v in q)
    return [w, x, y, z]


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


def _exclude_neighbours(spec: Any, body: Any) -> None:
    """No contacts between `body`, which stands still, and what is jointed to it: MuJoCo leaves them out only of bodies
    that move."""
    _name_bodies(spec)
    still, jointed = [body], []
    for one in still:
        for child in one.bodies:
            (jointed if child.joints else still).append(child)
    for one in still:
        for other in jointed:
            spec.add_exclude(bodyname1=one.name, bodyname2=other.name)


def _name_bodies(spec: Any) -> None:
    for i, body in enumerate(spec.bodies):
        body.name = body.name or f"unnamed_{i}"


def _weigh(mj: Any, spec: Any, masses: Mapping[str, float | None]) -> None:
    """Some bodies, each together with what is fixed on it but for the others of them: they weigh that, or, for None, what
    they do now. What moves, or is to weigh something, and collides as nothing has no mass by itself: that is given one."""
    _name_bodies(spec)
    trial = spec.copy()
    trial.compiler.boundmass = trial.compiler.boundinertia = NOTHING  # it does not compile what moves without a mass
    m = trial.compile()
    at = mj.MjData(m)
    mj.mj_kinematics(m, at)
    ids = {m.body(body.name).id: body for body in spec.bodies}
    for name, mass in masses.items():
        first = m.body(name).id
        fixed_on = [first]
        for i in range(first + 1, m.nbody):  # parents come first
            if m.body_parentid[i] in fixed_on and not m.body_jntnum[i] and ids[i].name not in masses:
                fixed_on.append(i)
        now = float(sum(m.body_mass[i] for i in fixed_on))
        if now <= len(fixed_on) * NOTHING:
            if mass is not None or m.body_jntnum[first]:
                body = ids[first]
                body.mass, body.ipos, body.inertia = as_a_block(*_reach(m, at, fixed_on), mass)
                body.iquat, body.explicitinertial = [1.0, 0.0, 0.0, 0.0], True
        elif mass is not None:
            for body in (ids[i] for i in fixed_on):
                _times(body, mass / now, inertia=mass / now)
                for geom in body.geoms:
                    geom.density *= mass / now
                    geom.mass *= mass / now  # not a number: its density counts


def _reach(m: Any, at: Any, bodies: list[int]) -> tuple[Any, Any]:
    """The lowest and the highest corner of what is on bodies, in the frame of the first."""
    geoms = np.flatnonzero(np.isin(m.geom_bodyid, bodies))
    if not len(geoms):
        return -EMPTY / 2, EMPTY / 2
    middle, half = np.split(m.geom_aabb[geoms], 2, axis=1)
    corners = middle[:, None] + half[:, None] * np.array(list(itertools.product((-1.0, 1.0), repeat=3)))
    turned = corners @ at.geom_xmat[geoms].reshape(-1, 3, 3).swapaxes(1, 2) + at.geom_xpos[geoms][:, None]
    corners = (turned.reshape(-1, 3) - at.xpos[bodies[0]]) @ at.xmat[bodies[0]].reshape(3, 3)
    return corners.min(axis=0), corners.max(axis=0)


def _times(body: Any, mass: float, inertia: float) -> None:
    """Scale the mass that a body's own file entry gives it (without one, its geoms' counts)."""
    body.mass *= mass
    body.inertia = body.inertia * inertia
    body.fullinertia = body.fullinertia * inertia
