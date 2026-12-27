"""A URDF as a `Model`: its links with their shapes, and its joints.

It is read here as the format has it (http://wiki.ros.org/urdf/XML). The parsers there are, those of ROS and that of MuJoCo,
refuse all of a file for what Isaac Sim, Genesis or Bullet do without: a mass or an inertia that is not said, a mesh that is
not there, a shape that they do not know. Here that is left out and said, and all else is there.
"""

from __future__ import annotations

import math
import os
import re
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import unquote
from xml.etree import ElementTree
from xml.etree.ElementTree import Element

import numpy as np

from .mesh import Mesh, SourceInfo
from .model import MESH_SUFFIXES, USD_SUFFIXES, Body, Joint, LeftOut, Model, Piece, coloured
from .model import read as read_model
from .solids import Solid

KINDS = {"revolute": "hinge", "continuous": "hinge", "prismatic": "slide", "fixed": "fixed"}
OTHER_KINDS = {"planar": "a joint that lets several things move", "spherical": "a ball joint"}
LOOSE = "floating"  # a joint of this type holds nothing


def read(path: Path) -> Model:
    try:
        return _Robot(path).model()
    except ValueError as e:
        raise ValueError(f"{path}: {e}") from e


class _Robot:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.robot = _parsed(path.read_bytes())
        self.left_out = LeftOut()
        self.meshes: dict[str, Mesh | None] = {}  # by what the file calls them, in metres
        self.files: list[Path] = []  # as Model has them, and these
        self.elsewhere: dict[str, list[Path]] = {}
        said = [(it.get("name"), _color(it)) for it in self.robot.iter("material")]
        self.colors = {name: rgb for name, rgb in reversed(said) if name and rgb is not None}

    def model(self) -> Model:
        links = {it.get("name", ""): it for it in self.robot.findall("link")}
        joints = self.robot.findall("joint")
        for joint in joints:
            if not {_end(joint, "parent"), _end(joint, "child")} <= links.keys():
                raise ValueError(f"the joint {joint.get('name')} is of a link that is not there")
        places = _places(links, joints)
        pieces = [it.moved(places[name]) for name, link in links.items() for it in self._pieces(name, link)]
        return Model(
            pieces,
            SourceInfo("Z", 1.0),  # as all have it
            {name: Body(name, mass=_mass(link)) for name, link in links.items()},
            [self._joint(it, places) for it in joints if it.get("type") != LOOSE],
            self.left_out.lines,
            self.files,
            self.elsewhere,
        )

    # -- shapes --------------------------------------------------------------------------------------------------------

    def _pieces(self, name: str, link: Element) -> Iterator[Piece]:
        """The shapes of a link, in its frame."""
        for tag in ("visual", "collision"):
            seen = tag == "visual"
            for it in link.findall(tag):
                for shape in it.findall("geometry/*"):
                    if found := self._shape(shape):
                        mesh, solid = found
                        if seen and (rgb := self._rgb(it)) is not None:  # for what the mesh itself gives no colour
                            mesh = replace(mesh.painted(rgb), plain=None)
                        yield Piece(mesh, name, seen, None if seen else solid or "pieces").moved(_origin(it))

    def _shape(self, shape: Element) -> tuple[Mesh, Solid | None] | None:
        """A shape in its own frame, and as a simple one if it is that; None: there is nothing of it here."""
        size = {"box": ("size", 3), "sphere": ("radius", 1), "cylinder": ("radius", 1), "capsule": ("radius", 1)}
        if shape.tag == "mesh":
            mesh = self._mesh(shape.get("filename", ""))
            return mesh and (mesh.moved(np.diag([*_numbers(shape, "scale", 3, 1.0), 1.0])), None)
        if shape.tag not in size:
            self.left_out.unread(shape.tag)
            return None
        of = _numbers(shape, *size[shape.tag])
        if shape.tag == "box":
            of = [it / 2 for it in of]
        elif shape.tag != "sphere":
            of += [it / 2 for it in _numbers(shape, "length", 1)]
        solid = Solid(shape.tag, tuple(of))
        verts, faces = solid.triangles()
        return coloured(verts, faces, np.full((len(faces), 3), np.nan)), solid

    def _rgb(self, visual: Element) -> np.ndarray | None:
        """The colour that is said of a shape: of its material, or of the one that has that name."""
        material = visual.find("material")
        if material is None:
            return None
        own = _color(material)
        return self.colors.get(material.get("name", "")) if own is None else own

    # -- mesh files ----------------------------------------------------------------------------------------------------

    def _mesh(self, said: str) -> Mesh | None:
        """What is in a mesh file, in metres, along the axes that it has: whichever of these the file says is up, a URDF
        takes them as they are. None: it is not there, or cannot be read."""
        if said not in self.meshes:
            self.meshes[said] = self._read(said)
        return self.meshes[said]

    def _read(self, said: str) -> Mesh | None:
        file, near = self._found(said)
        if file is None:
            self.left_out.missing(said)
            return None
        files, mesh = [file], None
        try:
            if file.suffix.lower() not in MESH_SUFFIXES + USD_SUFFIXES:
                raise ValueError(f"no kind of mesh that is read ('{file.suffix}')")
            model = read_model(file)
            files += model.files
            mesh = model.mesh.moved(np.diag([*[model.info.meters_per_unit or 1.0] * 3, 1.0]))
        except Exception as e:  # the reader's own, of any package
            self.left_out.say(said, "is", "are", f"left out: {str(e).replace(f'{file}: ', '')}")
        if near:
            self.files += files
        else:
            self.elsewhere[said] = files
        return mesh

    def _found(self, said: str) -> tuple[Path | None, bool]:
        """The file of that name, and whether this one finds it by where it lies to it."""
        here = self.path.parent
        scheme, separator, rest = said.partition("://")
        near = not separator and not os.path.isabs(said)
        if not separator:
            places = [here / said, here / said.replace("\\", "/")]
        elif scheme == "file":
            places = [Path(unquote(rest))]
        else:  # package://<package>/<file>: in a folder of that name, or in the one that this is in, whatever its name
            package, _, within = rest.partition("/")
            above = (here, *here.parents)
            places = [*(it / rest for it in above), *_shared(package, within), *(it / within for it in above)]
        return next((it for it in places if os.path.isfile(os.path.normpath(it))), None), near

    # -- joints --------------------------------------------------------------------------------------------------------

    def _joint(self, joint: Element, places: dict[str, np.ndarray]) -> Joint:
        name, kind = joint.get("name", ""), joint.get("type", "")
        parent, child = _end(joint, "parent"), _end(joint, "child")
        if kind not in KINDS:
            self.left_out.still(name, OTHER_KINDS.get(kind, "a joint of a kind of its own"))
        found = KINDS.get(kind, "fixed")
        if found == "fixed":
            return Joint(name, found, parent, child)
        axis = np.array(_numbers(joint.find("axis"), "xyz", 3, [1.0, 0.0, 0.0]))
        if not (length := np.linalg.norm(axis)):
            self.left_out.still(name, "a joint whose axis is 0 0 0")
            return Joint(name, "fixed", parent, child)
        if joint.find("mimic") is not None:
            self.left_out.alone(name, "mimic")
        there = _origin(joint) @ places[parent]
        dynamics = joint.find("dynamics")
        return Joint(
            name,
            found,
            parent,
            child,
            axis / length @ there[:3, :3],
            there[3, :3],
            range=_range(joint, kind),
            damping=_numbers(dynamics, "damping", 1, 0.0)[0],
            friction=_numbers(dynamics, "friction", 1, 0.0)[0],
        )


def _parsed(text: bytes) -> Element:
    # some have a comment with a -- in it, or before the <?xml of the first line, which XML does not allow
    text = re.sub(rb"<!--.*?-->", b"", text, flags=re.DOTALL).strip()
    if b"<xacro:" in text:
        raise ValueError("this is a xacro: a URDF is what the program xacro makes of it")
    try:
        return ElementTree.fromstring(text)
    except ElementTree.ParseError as e:
        raise ValueError(f"this is no XML: {e}") from e


def _numbers(element: Element | None, name: str, n: int, usual: Any = None, endless: bool = False) -> list[float]:
    """The first numbers of an attribute. `usual`: what they are where nothing is said, one for all or a list. `endless`:
    one may be inf."""
    said = None if element is None else element.get(name)
    if said is None and usual is not None:
        return list(usual) if isinstance(usual, list) else [usual] * n
    try:
        found = [float(it) for it in (said or "").split()[:n]]
    except ValueError:
        found = []
    if len(found) < n or not all(math.isfinite(it) or (endless and math.isinf(it)) for it in found):
        tag = "" if element is None else element.tag
        raise ValueError(f"<{tag}> has {name}={said!r}, which is to be {n} number{'s' if n > 1 else ''}")
    return found


def _color(material: Element) -> np.ndarray | None:
    color = material.find("color")
    return None if color is None else np.clip(_numbers(color, "rgba", 3), 0.0, 1.0)


def _mass(link: Element) -> float | None:
    mass = _numbers(link.find("inertial/mass"), "value", 1, 0.0)[0]
    return mass if mass > 0 else None


def _end(joint: Element, which: str) -> str:
    """The link that a joint has as its parent, or as its child."""
    end = joint.find(which)
    return "" if end is None else end.get("link", "")


def _origin(element: Element) -> np.ndarray:
    """Where the frame of something is in the one that it is said in, as rayscene.transform takes it."""
    from scipy.spatial.transform import Rotation  # pyright: ignore[reportMissingImports]

    origin = element.find("origin")
    m = np.eye(4)
    if origin is not None:
        quat = origin.get("quat_xyzw") and _numbers(origin, "quat_xyzw", 4)
        turn = Rotation.from_quat(quat) if quat else Rotation.from_euler("xyz", _numbers(origin, "rpy", 3, 0.0))
        m[:3, :3], m[3, :3] = turn.as_matrix().T, _numbers(origin, "xyz", 3, 0.0)
    return m


def _places(links: dict[str, Element], joints: list[Element]) -> dict[str, np.ndarray]:
    """Where each link is with every joint at 0, from what hangs on none."""
    on = {_end(it, "child"): it for it in reversed(joints)}  # the first of those that a link hangs on
    places: dict[str, np.ndarray] = {}
    for link in links:
        at, way = link, []
        while at in on and at not in places and at not in way:
            way.append(at)
            at = _end(on[at], "parent")
        places.setdefault(at, np.eye(4))
        for it in reversed(way):
            if it != at:  # they go round, and that one stays where it is
                places[it] = _origin(on[it]) @ places[_end(on[it], "parent")]
    return places


def _range(joint: Element, kind: str) -> tuple[float, float] | None:
    """How far a joint goes, in degrees or metres; None: as far as it likes. An end that is not said is 0."""
    limit = joint.find("limit")
    if kind == "continuous" or limit is None or {"lower", "upper"}.isdisjoint(limit.keys()):
        return None
    low, high = (_numbers(limit, end, 1, 0.0, endless=True)[0] for end in ("lower", "upper"))
    if low > high:  # as Bullet has it of a joint without an end
        return None
    return (math.degrees(low), math.degrees(high)) if kind == "revolute" else (low, high)


def _shared(package: str, within: str) -> Iterator[Path]:
    """Where a file of a package may be in the ROS environment that this runs in."""
    for variable, share in (("ROS_PACKAGE_PATH", ""), ("AMENT_PREFIX_PATH", "share")):
        for folder in filter(None, os.environ.get(variable, "").split(os.pathsep)):
            yield Path(folder) / share / package / within
