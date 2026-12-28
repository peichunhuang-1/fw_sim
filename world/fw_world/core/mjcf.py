"""World.yaml's objects in MuJoCo's spec: a model file with the scale, mass, colour and collision its object asks for,
and bodies with what is on joints on them. MuJoCo attaches the spec; Genesis is given it as a file."""

from __future__ import annotations

import hashlib
import itertools
import os
import threading
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

import numpy as np

from .asset_cache import prepare_mujoco_asset
from .bodies import EMPTY, HERE, Body, as_a_block, play, rgba_from_spec

PLANE_THICKNESS = 0.01  # m: a `plane` that moves is a box this thin
# How hard a joint's friction holds what it can hold: with MuJoCo's own 0.9 a door on a slope creeps by degrees a second
FRICTION_IMPEDANCE = (0.999, 0.999, 0.001, 0.5, 2.0)
UNCOLORED = (0.5, 0.5, 0.5, 1.0)  # MJCF's colour of a geom whose file gives it none
NOTHING = 1e-12  # kg, or kg m^2
HARDLY = 0.1  # what is moved less easily than that times what it would be with nothing to hold it (given_way)


def strip_model_prefix(name: str, file_parts: set[str]) -> str:
    """Strip the `model/` segment added by `object_model` only after parts backed by a model file."""
    for part in file_parts:
        prefix = f"{part}/model/"
        if name.startswith(prefix):
            return f"{part}/{name[len(prefix) :]}"
    return name


def read_spec(mj: Any, path: str) -> Any:
    """The MjSpec of a model file, whatever its name ends in: the newer MuJoCos read only what is called .xml or .urdf. Any
    other is given to them as one that is called so and lies beside it: that finds what it refers to as it would."""
    if path.endswith((".xml", ".urdf")):
        return mj.MjSpec.from_file(path)
    called = f"{path}.xml"
    return mj.MjSpec.from_file(called, include={called: Path(path).read_bytes()})


def object_model(mj: Any, path: str, o: dict[str, Any], warn: Callable[[str], None], *, part: bool = False) -> Any:
    """The MjSpec of object `o` (flatten_objects) with model file `path`: one body, "object", free when it is not static.
    `part`: it is one of a mechanism, which sees to the play of its joints."""
    file = read_spec(mj, path)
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
    still, mass = o.get("static", True), o.get("mass")
    if still:
        _exclude_neighbours(spec, body)
    else:
        body.add_freejoint()
    to_weigh, on_joints = mass is not None or not still, still and not part and bool(file.joints)
    if to_weigh or on_joints:
        now = _tried(spec)
        if on_joints:
            _leave_play(mj, spec, now)
        if to_weigh:
            _weigh(mj, spec, now, {"object": mass})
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
            model = object_model(mj, prepared["path"], {**o, "static": True}, warn, part=True)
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


def mechanism_model(mj: Any, root: Body, warn: Callable[[str], None], *, masks: bool = False) -> Any:
    """The MjSpec of `root`, at the origin, and all that hangs on it, each body and joint by its name. Its parts do not
    collide with one another (bodies.py): each two of them are excluded. `masks`: their shapes have masks instead that match
    none of these, for Genesis, where the masks of a file say nothing of what is not in it. It makes such ones itself of
    what is excluded, and with a chest of eight drawers it does not get to an end."""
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
            for key in ("damping", "stiffness"):
                value, n = getattr(j, key), np.size(getattr(joint, key))  # newer MuJoCos take a polynomial
                setattr(joint, key, value if n == 1 else [value, *[0.0] * (n - 1)])
            joint.frictionloss, joint.solimp_friction = j.friction, FRICTION_IMPEDANCE
            joint.springref = j.rest
            joint.limited = mj.mjtLimited.mjLIMITED_FALSE
            if j.range is not None:
                joint.limited, joint.range = mj.mjtLimited.mjLIMITED_TRUE, j.range
        for part in b.parts:
            add_shape(mj, spec, body, part.name, part.spec, warn, (part.on[0], _wxyz(part.on[1])))
    _name_bodies(spec)
    if masks:
        for geom in spec.geoms:
            if geom.contype or geom.conaffinity:
                geom.contype, geom.conaffinity = 1, 0
    else:
        names = [root.name] + [body.name for body in built[root.name].find_all("body")]
        for one, other in itertools.combinations(names, 2):
            spec.add_exclude(bodyname1=one, bodyname2=other)
    now = _tried(spec)
    if not root.free:
        _leave_play(mj, spec, now)
    _weigh(mj, spec, now, {b.name: b.mass for b in root.tree()})
    return spec


def given_way(weights: np.ndarray, parents: Sequence[int], dofs: Sequence[int], masses: np.ndarray) -> np.ndarray:
    """How easily each link of a scene is moved, (n, 2): 1/kg and 1/(kg m^2), as MuJoCo and Genesis weigh what touches
    it, but for one that hardly anything can move from its place. A wheel on an axle that stands still, which can only
    turn about its own middle, has a 0 there, and then what touches it, the floor under it, may push as hard as it likes:
    the wheel does not turn, or all of it blows up. Here it is weighed as if nothing held it. Each link comes after its
    parent; `dofs`: how many it has on that."""
    tree = np.full(len(parents), -1)  # by the first link that moves; -1: it stands still
    for i, parent in enumerate(parents):
        tree[i] = tree[parent] if 0 <= parent < i and tree[parent] >= 0 else i if dofs[i] else -1
    moves = tree >= 0
    whole = np.bincount(tree[moves], np.asarray(masses)[moves], minlength=len(tree))
    out, loose = np.array(weights, dtype=float), 1 / np.maximum(whole[tree[moves]], NOTHING)
    out[moves, 0] = np.where(out[moves, 0] < HARDLY * loose, loose, out[moves, 0])
    return out


def _wxyz(q: Any) -> list[float]:
    x, y, z, w = (float(v) for v in q)
    return [w, x, y, z]


def written(spec: Any, folder: Path) -> str:
    """`spec` as a file in `folder`, named by what is in it. What its bodies weigh is in there as they have it: MuJoCo writes
    six figures, and does not read them again of what is thin, which by these is no body that there can be, or light."""
    m = spec.compile()
    root = ElementTree.fromstring(spec.to_xml())
    for body in root.iter("body"):
        if (inertial := body.find("inertial")) is not None:
            i = m.body(body.get("name")).id
            of = {"pos": m.body_ipos, "quat": m.body_iquat, "mass": m.body_mass, "diaginertia": m.body_inertia}
            inertial.attrib = {key: " ".join(map(repr, np.ravel(values[i]).tolist())) for key, values in of.items()}
    xml = ElementTree.tostring(root, encoding="unicode")
    out = folder / f"{hashlib.sha256(xml.encode()).hexdigest()[:16]}.xml"
    if not out.exists():
        folder.mkdir(parents=True, exist_ok=True)
        tmp = folder / f".{out.name}.tmp.{os.getpid()}.{threading.get_ident()}"
        try:
            tmp.write_text(xml, encoding="utf-8")
            os.replace(tmp, out)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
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


def _tried(spec: Any) -> Any:
    """The compiled model of `spec` as it is now, with a name for each body."""
    _name_bodies(spec)
    trial = spec.copy()
    trial.compiler.boundmass = trial.compiler.boundinertia = NOTHING  # it does not compile what moves without a mass
    return trial.compile()


def _leave_play(mj: Any, spec: Any, m: Any) -> None:
    """What is on joints in `spec`, of something that stands still, collides as so much smaller (bodies.play) and weighs
    what it did. `m`: what `spec` is now (_tried)."""
    kinds, meshes = mj.mjtGeom, set()
    sizes = {kinds.mjGEOM_SPHERE: 1, kinds.mjGEOM_CAPSULE: 1, kinds.mjGEOM_CYLINDER: 2}
    sizes |= {kinds.mjGEOM_BOX: 3, kinds.mjGEOM_ELLIPSOID: 3}
    for body in spec.bodies:
        i = m.body(body.name).id
        if m.body_weldid[i] == 0:
            continue
        if not body.explicitinertial:
            body.mass, body.ipos, body.iquat = m.body_mass[i], m.body_ipos[i], m.body_iquat[i]
            body.inertia, body.explicitinertial = m.body_inertia[i], True
        for geom in body.geoms:
            if not (geom.contype or geom.conaffinity):
                continue
            if geom.type == kinds.mjGEOM_MESH:
                meshes.add(geom.meshname)
            elif geom.type in sizes and not geom.meshname:
                _shrink(geom, sizes[geom.type])
    for mesh in spec.meshes:
        if mesh.name in meshes:
            _shrink_mesh(mj, mesh, m)


def _shrink(geom: Any, sizes: int) -> None:
    """A geom of a shape with so many sizes, by its play."""
    size, ends = np.array(geom.size), np.reshape(geom.fromto, (2, 3))
    way = ends[1] - ends[0]
    length = float(np.linalg.norm(way))  # not a number: it is given by its sizes alone
    if between := sizes > 1 and length > 0:
        size[sizes - 1] = length / 2
    by = play(2 * float(size[:sizes].min()))
    size[:sizes] -= by
    geom.size = size
    if between:
        geom.fromto = [*(ends[0] + way / length * by), *(ends[1] - way / length * by)]


def _shrink_mesh(mj: Any, mesh: Any, m: Any) -> None:
    """A mesh about its middle, by its play. `m` has it as it is now."""
    i, turn, moved = m.mesh(mesh.name).id, np.zeros(9), np.zeros(3)
    first = m.mesh_vertadr[i]
    mj.mju_quat2Mat(turn, m.mesh_quat[i])
    corners = m.mesh_vert[first : first + m.mesh_vertnum[i]] @ turn.reshape(3, 3).T + m.mesh_pos[i]
    lo, hi = corners.min(axis=0), corners.max(axis=0)
    by = 1 - 2 * play(float((hi - lo).min())) / (hi - lo)
    mesh.scale = mesh.scale * by
    # what is subtracted from a corner of the file, which is then turned and scaled
    mj.mju_rotVecQuat(moved, (1 - by) * (lo + hi) / 2 / mesh.scale, mesh.refquat / np.linalg.norm(mesh.refquat))
    mesh.refpos = mesh.refpos - moved


def _weigh(mj: Any, spec: Any, m: Any, masses: Mapping[str, float | None]) -> None:
    """Some bodies, each together with what is fixed on it but for the others of them: they weigh that, or, for None, what
    they do now. What moves, or is to weigh something, and collides as nothing has no mass by itself: that is given one.
    `m`: what `spec` was before anything of it was made smaller (_tried)."""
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
