"""An MJCF as a `Model`, read by MuJoCo: its shapes, bodies and joints as the simulator has them, with all that the file
includes, repeats, attaches or leaves to a default.
"""

from __future__ import annotations

import math
import os
import re
import warnings
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET
from xml.sax.saxutils import unescape

import mujoco as _mujoco
import numpy as np

from .. import rayscene as rs
from ..core.mjcf import read_spec
from .mesh import SourceInfo
from .model import XML_SUFFIXES, Body, Joint, LeftOut, Model, Piece, coloured, sampled
from .solids import Solid

mujoco: Any = _mujoco  # most of it is in a library that is no Python, and has no types
KINDS = {mujoco.mjtJoint.mjJNT_HINGE: "hinge", mujoco.mjtJoint.mjJNT_SLIDE: "slide"}
SOLIDS = {
    mujoco.mjtGeom.mjGEOM_BOX: ("box", 3),
    mujoco.mjtGeom.mjGEOM_SPHERE: ("sphere", 1),
    mujoco.mjtGeom.mjGEOM_CYLINDER: ("cylinder", 2),
    mujoco.mjtGeom.mjGEOM_CAPSULE: ("capsule", 2),
}
MESHES = {mujoco.mjtGeom.mjGEOM_MESH: "hull", mujoco.mjtGeom.mjGEOM_SDF: "pieces"}  # as what these collide
HOLD = {mujoco.mjtEq.mjEQ_WELD, mujoco.mjtEq.mjEQ_CONNECT}  # what two bodies are held together by
COUPLE = {mujoco.mjtEq.mjEQ_JOINT, mujoco.mjtEq.mjEQ_TENDON}  # and has joints move together; the others are of a flex
PICTURES = (mujoco.mjtTextureRole.mjTEXROLE_RGB, mujoco.mjtTextureRole.mjTEXROLE_RGBA)
GROUPS = 3  # those of a geom that are drawn where nobody has chosen any are the first
NO_COLOR = (0.5, 0.5, 0.5, 1.0)  # what a geom has of which nothing is said: then its material says it
NOTHING = 1e-12  # kg, kg m^2: what MuJoCo is to give a body that weighs nothing, which it refuses


@contextmanager
def _quietly() -> Iterator[None]:
    """Without what MuJoCo warns of, which is for one who simulates it, and its file of that in the folder this runs in."""
    before = mujoco.get_mju_user_warning()
    mujoco.set_mju_user_warning(lambda _: None)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            yield
    finally:
        mujoco.set_mju_user_warning(before)


@_quietly()
def read(path: Path) -> Model:
    try:
        file = _File(read_spec(mujoco, str(path)), path)
    except ValueError as e:
        raise ValueError(f"{path}: {' '.join(str(e).split())}") from e
    files, stay = _refers_to(path)
    for it in stay:
        what = "named by a whole path, and not copied: where that is not, the asset cannot be imported again"
        file.left_out.say(it.name, "is", "are", what)
    model = file.model()
    model.files = files
    return model


def _refers_to(path: Path) -> tuple[list[Path], list[Path]]:
    """The files that one is made of, by the ways to them from its folder or from that of the one that names them; and those
    that are named by a whole path. (MuJoCo has a function for this, but it does not see a `meshdir` that comes after an
    include, and that has a say too.)"""
    names: list[tuple[Path, str]] = []
    folders = {""}
    near, whole = {path: None}, {}
    for file in (parts := [path]):  # those that are XML too come in behind
        text = re.sub(r"<!--.*?-->", "", Path(os.path.normpath(file)).read_text(errors="replace"), flags=re.DOTALL)
        for attribute, _, said in re.findall(r"\b(file|\w+dir)\w*\s*=\s*([\"'])(.*?)\2", text):
            if attribute == "file":
                names.append((file.parent, unescape(said)))
            else:
                folders.add(unescape(said))
        for beside, name in names:
            for way in (Path(folder, it) for folder in folders for it in (name, os.path.basename(name))):  # strippath
                if way.is_absolute():
                    found = {way: None} if way.is_file() else {}
                    whole |= found
                else:
                    found = {
                        it: None for it in (path.parent / way, beside / way) if os.path.isfile(os.path.normpath(it))
                    }
                    near |= found
                parts += [it for it in found if it.suffix.lower() in XML_SUFFIXES and it not in parts]
    return list(near)[1:], list(whole)


class _File:
    def __init__(self, spec: Any, path: Path) -> None:
        self.left_out = LeftOut()
        of_geoms = (it.mass > 0 or it.density not in (0, 1000) for it in spec.geoms)
        of_bodies = (it.explicitinertial for it in spec.bodies)
        self.weighs = spec.compiler.settotalmass > 0 or any(of_bodies) or any(of_geoms)  # it says so of something
        self._without_what_is_not_read(spec)
        self._drop_missing_textures(spec, path)
        spec.compiler.discardvisual = spec.compiler.fusestatic = False
        spec.compiler.balanceinertia = True
        spec.compiler.boundmass = max(spec.compiler.boundmass, NOTHING)
        spec.compiler.boundinertia = max(spec.compiler.boundinertia, NOTHING)
        # it tries a step, and the older ones refuse a file that it goes wrong with: nothing is to happen in that
        spec.option.disableflags = 2 ** int(mujoco.mjtDisableBit.mjNDISABLE) - 1
        for joint in spec.joints:
            joint.armature = 1.0
        try:
            self.m = spec.compile()
        except ValueError:  # a remaining texture file may be corrupt/unreadable
            self._drop_unreadable_textures(spec)
            self.m = spec.compile()
        self.d = mujoco.MjData(self.m)
        mujoco.mj_kinematics(self.m, self.d)  # at qpos0: as the file has it
        self.bodies = {"": Body("")}  # by _body; "": the world
        self._rgba_named, self._rgba_indices, self._xml_geom_count = _explicit_rgba_geoms(path)

    def _drop_missing_textures(self, spec: Any, path: Path) -> None:
        """Remove only textures whose files are missing on disk and record them in left_out."""
        base = path.parent
        texdir = getattr(spec, "texturedir", "") or ""
        strippath = bool(getattr(spec, "strippath", False))
        dirs = [base / texdir, base] if texdir else [base]

        def exists(ref: str) -> bool:
            p = Path(ref)
            if p.is_absolute():
                return p.is_file()
            names = (ref, os.path.basename(ref)) if strippath else (ref,)
            return any((d / n).is_file() for d in dirs for n in names)

        for tex in list(spec.textures):
            refs = [r for r in (tex.file, *(getattr(tex, "cubefiles", ()) or ())) if r]
            missing = [r for r in refs if not exists(r)]
            if missing:
                for ref in missing:
                    self.left_out.missing(ref)
                _remove_texture(spec, tex)

    def _drop_unreadable_textures(self, spec: Any) -> None:
        """Fallback when spec.compile() fails on a corrupt texture: drop unreadable textures and warn."""
        for tex in list(spec.textures):
            ref = tex.file or tex.name or "a texture"
            self.left_out.say(ref, "could", "could", "not be loaded as a texture, and was left out")
            _remove_texture(spec, tex)

    def _without_what_is_not_read(self, spec: Any) -> None:
        """Takes that out of a file, so that nothing that is wrong with it does any harm."""
        for it in spec.actuators:
            self.left_out.say(it.name or it.target, "drives", "drive", "something in the file: here nothing does")
        for kind, some in (("flex", spec.flexes), ("skin", spec.skins)):
            for _ in some:
                self.left_out.unread(kind)
        some = (spec.keys, spec.sensors, spec.tuples, spec.actuators, spec.flexes, spec.skins)
        of_a_flex = [it for it in spec.equalities if it.type not in HOLD | COUPLE]
        for it in [*of_a_flex, *(it for each in some for it in each)]:
            spec.delete(it)

    def model(self) -> Model:
        joints = [*self._joints(), *self._held()]
        for i in range(self.m.ntendon):
            self.left_out.alone(self.m.tendon(i).name or "a tendon", "tendon")
        pieces = list(self._pieces())
        del self.bodies[""]
        return Model(pieces, SourceInfo("Z", 1.0), self.bodies, joints, self.left_out.lines)

    # -- shapes --------------------------------------------------------------------------------------------------------

    def _pieces(self) -> Iterator[Piece]:
        m = self.m
        hits = (m.geom_contype | m.geom_conaffinity) != 0
        looks = {self._shape(i) for i in map(int, np.flatnonzero(~hits)) if self._is_seen(i)}
        for i in range(m.ngeom):
            kind = mujoco.mjtGeom(m.geom_type[i])
            place = np.eye(4)
            place[:3, :3], place[3, :3] = self.d.geom_xmat[i].reshape(3, 3).T, self.d.geom_xpos[i]
            collides: Solid | str | None = None
            if kind in SOLIDS:
                name, n = SOLIDS[kind]
                collides = Solid(name, tuple(map(float, m.geom_size[i][:n])), place)
            elif kind == mujoco.mjtGeom.mjGEOM_ELLIPSOID:
                collides = Solid("sphere", (1.0,), np.diag([*m.geom_size[i], 1.0]) @ place)
            if isinstance(collides, Solid):
                verts, faces = collides.triangles()
            elif kind in MESHES and (mesh := m.geom_dataid[i]) >= 0:
                collides = MESHES[kind]
                verts, faces = (
                    np.array(of[start : start + n])
                    for of, start, n in (
                        (m.mesh_vert, m.mesh_vertadr[mesh], m.mesh_vertnum[mesh]),
                        (m.mesh_face, m.mesh_faceadr[mesh], m.mesh_facenum[mesh]),
                    )
                )
                verts = rs.transform(verts, place)
            elif kind == mujoco.mjtGeom.mjGEOM_PLANE and not hits[i] and m.geom_size[i][:2].all():
                verts, faces = rs.plane("Z", 1.0)
                verts = rs.transform(verts * [*m.geom_size[i][:2], 0.0], place)
            elif kind == mujoco.mjtGeom.mjGEOM_PLANE:
                self.left_out.say(m.geom(i).name or "a plane", "is", "are", "a ground without an end, and left out")
                continue
            else:
                self.left_out.unread(kind.name.removeprefix("mjGEOM_").lower())
                continue
            # one that also is there only to be seen, in the same place, is there twice: the other has its colour
            seen = self._is_seen(i) and not (hits[i] and self._shape(i) in looks)
            look = coloured(verts, faces, self._colors(i, verts[faces]))
            yield Piece(look, self._body(m.geom_bodyid[i]), seen, collides if hits[i] else None)

    def _is_seen(self, geom: int) -> bool:
        return self.m.geom_group[geom] < GROUPS and self._rgba(geom)[3] != 0

    def _shape(self, geom: int) -> tuple:
        """What a geom has in common with another that is the same shape in the same place."""
        m, d = self.m, self.d
        where = (*m.geom_size[geom], *d.geom_xpos[geom], *d.geom_xmat[geom])
        about = (m.geom_bodyid[geom], m.geom_type[geom], m.geom_dataid[geom])
        return (*map(int, about), *(round(float(it), 4) + 0.0 for it in where))

    def _rgba(self, geom: int) -> np.ndarray:
        """Its colour, with nan where the file says none."""
        own, material = self.m.geom_rgba[geom], self.m.geom_matid[geom]
        explicit = (
            tuple(own) != NO_COLOR
            or self.m.geom(geom).name in self._rgba_named
            or (self._xml_geom_count == self.m.ngeom and geom in self._rgba_indices)
        )
        if explicit:
            return np.array(own, dtype=float)
        return np.array(self.m.mat_rgba[material], dtype=float) if material >= 0 else np.array([np.nan] * 3 + [1.0])

    def _colors(self, geom: int, triangles: np.ndarray) -> np.ndarray:
        """The sRGB colour of each of its triangles, (n, 3, 3): that of the picture of its material too, by where they are
        on it as the mesh says (the newest MuJoCo repeats it there as often as it does on a simple shape), else the mean
        of it."""
        m, n = self.m, len(triangles)
        rgb = np.tile(self._rgba(geom)[:3], (n, 1))
        used = m.mat_texid[m.geom_matid[geom]] if m.geom_matid[geom] >= 0 else []
        for picture in (used[role] for role in PICTURES if len(used) and used[role] >= 0):
            shape = (m.tex_height[picture], m.tex_width[picture], m.tex_nchannel[picture])
            pixels = m.tex_data[m.tex_adr[picture] :][: math.prod(map(int, shape))].reshape(shape)[..., :3]
            mesh = m.geom_dataid[geom] if mujoco.mjtGeom(m.geom_type[geom]) in MESHES else -1
            if mesh < 0 or m.mesh_texcoordadr[mesh] < 0 or m.tex_type[picture] != mujoco.mjtTexture.mjTEXTURE_2D:
                return rgb * pixels.mean(axis=(0, 1)) / 255
            corners = m.mesh_texcoordadr[mesh] + m.mesh_facetexcoord[m.mesh_faceadr[mesh] :][:n]
            return rgb * sampled(pixels, m.mesh_texcoord[corners], triangles) / 255
        return rgb

    # -- bodies and joints ---------------------------------------------------------------------------------------------

    def _body(self, i: int) -> str:
        """The key of a body."""
        if not i:
            return ""
        key = f"body {i}"
        if key not in self.bodies:
            mass = float(self.m.body_mass[i])
            weighs = self.weighs and mass > 1e3 * NOTHING
            self.bodies[key] = Body(self.m.body(i).name or "part", mass=mass if weighs else None)
        return key

    def _joints(self) -> Iterator[Joint]:
        """What each body hangs on the one that it is in by: one joint, or none, or several, of which each moves the next.
        There is nothing between these."""
        m = self.m
        for i in range(1, m.nbody):
            on, body, name = self._body(m.body_parentid[i]), self._body(i), m.body(i).name
            start = m.body_jntadr[i]
            kinds = {j: mujoco.mjtJoint(m.jnt_type[j]) for j in range(start, start + m.body_jntnum[i])}
            if mujoco.mjtJoint.mjJNT_FREE in kinds.values():
                continue
            for j, kind in kinds.items():
                if kind not in KINDS:
                    self.left_out.still(m.joint(j).name or name, "a ball joint")
            joints = [j for j, kind in kinds.items() if kind in KINDS]
            for j in joints[:-1]:
                between = f"joint {j}"
                self.bodies[between] = Body(m.joint(j).name or f"{name}_{j - start + 1}")
                yield self._joint(j, on, between)
                on = between
            yield self._joint(joints[-1], on, body) if joints else Joint("", "fixed", on, body)

    def _joint(self, j: int, parent: str, child: str) -> Joint:
        m, d = self.m, self.d
        kind, q, v = KINDS[mujoco.mjtJoint(m.jnt_type[j])], m.jnt_qposadr[j], m.jnt_dofadr[j]

        def there(value: float) -> float:
            return math.degrees(value) if kind == "hinge" else float(value)

        return Joint(
            m.joint(j).name or self.bodies[child].name,
            kind,
            parent,
            child,
            np.array(d.xaxis[j]),
            np.array(d.xanchor[j]),
            there(m.qpos0[q]),
            (there(m.jnt_range[j][0]), there(m.jnt_range[j][1])) if m.jnt_limited[j] else None,
            float(m.jnt_stiffness[j]),
            there(m.qpos_spring[q]),
            float(m.dof_damping[v]),
            float(m.dof_frictionloss[v]),
        )

    def _held(self) -> Iterator[Joint]:
        """What holds two bodies together beside that, and what has joints move together."""
        m = self.m
        for i in map(int, np.flatnonzero(m.eq_active0)):
            kind, ends, name = mujoco.mjtEq(m.eq_type[i]), (int(m.eq_obj1id[i]), int(m.eq_obj2id[i])), m.eq(i).name
            if kind not in HOLD:
                joints = kind == mujoco.mjtEq.mjEQ_JOINT
                self.left_out.alone(name or (m.joint(ends[0]) if joints else m.tendon(ends[0])).name, "equality")
                continue
            if m.eq_objtype[i] == mujoco.mjtObj.mjOBJ_SITE:
                ends = tuple(int(m.site_bodyid[it]) for it in ends)
            if kind == mujoco.mjtEq.mjEQ_CONNECT:
                between = " and ".join(m.body(it).name for it in ends)
                self.left_out.still(name or f"what connects {between}", "a ball joint")
            yield Joint(name, "fixed", self._body(ends[0]), self._body(ends[1]))


def _remove_texture(spec: Any, tex: Any) -> None:
    """Clear material references to `tex` and delete only `tex` from `spec`."""
    name = tex.name
    for material in spec.materials:
        for i in range(len(material.textures)):
            if material.textures[i] == name:
                material.textures[i] = ""
    spec.delete(tex)


def _explicit_rgba_geoms(path: Path) -> tuple[set[str], set[int], int]:
    """Geom names, worldbody traversal indices with explicit `rgba` (direct or via default), and total geom count."""
    named: set[str] = set()
    by_index: set[int] = set()
    class_has_rgba: dict[str, bool] = {}

    def load_root(file: Path, seen: set[Path]) -> ET.Element | None:
        resolved = Path(os.path.normpath(file))
        if resolved in seen or not resolved.is_file():
            return None
        seen.add(resolved)
        try:
            return ET.fromstring(resolved.read_text(errors="replace"))
        except ET.ParseError:
            return None

    def collect_defaults(elem: ET.Element, parent_has: bool, file: Path, seen: set[Path]) -> None:
        for child in elem:
            if child.tag == "include" and (inc := child.get("file")):
                inc_root = load_root(file.parent / inc, seen)
                if inc_root is not None:
                    collect_defaults(inc_root, parent_has, file.parent / inc, seen)
            elif child.tag == "default":
                cls = child.get("class", "")
                own = any(c.tag == "geom" and "rgba" in c.attrib for c in child)
                has = parent_has or own
                class_has_rgba[cls] = class_has_rgba.get(cls, False) or has
                collect_defaults(child, has, file, seen)

    idx = 0

    def walk_worldbody(elem: ET.Element, cur_class: str, file: Path, seen: set[Path]) -> None:
        nonlocal idx
        for child in elem:
            if child.tag == "include" and (inc := child.get("file")):
                inc_root = load_root(file.parent / inc, seen)
                if inc_root is not None:
                    walk_worldbody(inc_root, cur_class, file.parent / inc, seen)
            elif child.tag == "body":
                walk_worldbody(child, child.get("childclass") or cur_class, file, seen)
            elif child.tag == "geom":
                cls = child.get("class") or cur_class
                if "rgba" in child.attrib or class_has_rgba.get(cls, False) or class_has_rgba.get("", False):
                    by_index.add(idx)
                    if gname := child.get("name"):
                        named.add(gname)
                idx += 1

    root = load_root(path, set())
    if root is not None:
        collect_defaults(root, False, path, set())
        walk_seen: set[Path] = {Path(os.path.normpath(path))}
        for child in root:
            if child.tag == "worldbody":
                walk_worldbody(child, "", path, walk_seen)
            elif child.tag == "include" and (inc := child.get("file")):
                inc_root = load_root(path.parent / inc, walk_seen)
                if inc_root is not None:
                    for wb in inc_root.findall("worldbody"):
                        walk_worldbody(wb, "", path.parent / inc, walk_seen)
    return named, by_index, idx
