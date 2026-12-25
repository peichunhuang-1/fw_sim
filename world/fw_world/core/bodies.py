"""What of world.yaml's objects moves as one, and how: the tree of bodies and joints that every simulator builds.

An object is fixed to the world, free (`static: false`) or on a joint (`joint`). A group that is free or on a joint is
one body with all that is in it; what has a joint in there hangs on that body. What has a joint anywhere else hangs on
the fixed things of its group. The parts of such a group, a mechanism, do not collide with one another: a door leaf in
its frame and a drawer in its cupboard touch all the time, and it is the joint's range that stops them.
"""

from __future__ import annotations

import copy
import math
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from .. import kinematics as km

Pose = tuple[np.ndarray, np.ndarray]  # position, quaternion xyzw
HERE: Pose = (np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0]))
DAMPING = 1.0  # of a joint whose spec gives none: N m s/rad or N s/m


def object_quat(spec: Mapping[str, Any]) -> np.ndarray:
    """An object's rotation (xyzw), from its `rotation` (degrees about x, then y, then z) or its `yaw`."""
    rotation = spec.get("rotation")
    rx, ry, rz = rotation if rotation is not None else (0.0, 0.0, spec.get("yaw") or 0.0)
    x, y, z = np.eye(3)
    return km.quat_mul(about(z, math.radians(rz)), km.quat_mul(about(y, math.radians(ry)), about(x, math.radians(rx))))


def about(axis: np.ndarray, angle: float) -> np.ndarray:
    """The rotation (xyzw) by `angle` (rad) about a unit axis."""
    return np.array([*(math.sin(angle / 2.0) * np.asarray(axis, dtype=float)), math.cos(angle / 2.0)])


OBJECT_COLOR = (0.30, 0.62, 0.82)  # of an object whose spec gives none


def rgba_from_spec(spec: dict[str, Any]) -> list[float]:
    """An object's [r, g, b, a], each 0 to 1."""
    r, g, b, *a = spec.get("color") or OBJECT_COLOR
    return [float(r), float(g), float(b), float(a[0]) if a else 1.0]


@dataclass
class Joint:
    """A hinge (rad) or a slide (m) along `axis` through `at`, both in the frame of the body it moves."""

    kind: str
    axis: np.ndarray
    at: np.ndarray
    range: tuple[float, float] | None
    start: float
    damping: float = DAMPING
    friction: float = 0.0  # N m or N
    stiffness: float = 0.0  # N m/rad or N/m: a spring, which pulls it to `rest`
    rest: float = 0.0

    @classmethod
    def read(cls, spec: dict[str, Any], scale: np.ndarray) -> Joint:
        """Of a checked `joint` (world_schema.joint_spec)."""
        unit = math.radians(1.0) if spec["type"] == "hinge" else 1.0
        axis = np.asarray(spec.get("axis", (0.0, 0.0, 1.0)), dtype=float)
        limits = (spec["range"][0] * unit, spec["range"][1] * unit) if "range" in spec else None
        nearest = min(max(0.0, limits[0]), limits[1]) if limits else 0.0
        return cls(
            kind=spec["type"],
            axis=axis / np.linalg.norm(axis),
            at=np.asarray(spec.get("at", (0.0, 0.0, 0.0)), dtype=float) * scale,
            range=limits,
            start=spec["start"] * unit if "start" in spec else nearest,
            damping=spec.get("damping", DAMPING),
            friction=spec.get("friction", 0.0),
            stiffness=spec.get("stiffness", 0.0),
            rest=spec["rest"] * unit if "rest" in spec else nearest,
        )

    def motion(self, value: float) -> Pose:
        """Where the body is at `value`, in its own frame at 0."""
        if self.kind == "slide":
            return self.axis * value, HERE[1]
        q = about(self.axis, value)
        return self.at - km.rotate(q, self.at), q


@dataclass
class Part:
    """An object that is no group: its spec, with its whole scale, and where it is `on` its body."""

    name: str
    on: Pose
    spec: dict[str, Any]


@dataclass
class Body:
    """`name`: that of the object that moves. The fixed things of a mechanism are one body, named by their group (or by
    the one object on a joint) and a slash."""

    name: str
    home: Pose  # in the world, with every joint at 0
    free: bool = False
    joint: Joint | None = None
    parent: Body | None = None  # what it is jointed to
    mass: float | None = None  # of a group: all its parts together
    parts: list[Part] = field(default_factory=list)
    children: list[Body] = field(default_factory=list)

    @property
    def alone(self) -> bool:
        """One object and no joint of world.yaml's: no mechanism."""
        return not self.children and len(self.parts) == 1 and self.parts[0].name == self.name

    @property
    def moves(self) -> bool:
        return self.free or self.joint is not None

    def on_parent(self) -> Pose:
        """Its pose at 0 on its parent; a root's in the world."""
        return km.relative(*self.parent.home, *self.home) if self.parent else self.home

    def tree(self) -> Iterator[Body]:
        """It and all that hangs on it, parents first."""
        yield self
        for child in self.children:
            yield from child.tree()


def assemble(objects: dict[str, dict[str, Any]]) -> list[Body]:
    """The bodies that hang on no other, of checked objects (world_schema.object_spec)."""
    roots: list[Body] = []

    def fixed(name: str, home: Pose) -> Body:
        roots.append(Body(name, home))
        return roots[-1]

    def walk(name: str, spec: dict[str, Any], frame: Pose, scale: np.ndarray, body: Body | None) -> None:
        """`body`: what the object is part of or hangs on; None: the world."""
        home = km.compose(*frame, np.asarray(spec["position"], dtype=float) * scale, object_quat(spec))
        size = scale * np.asarray(spec.get("scale") or (1.0, 1.0, 1.0), dtype=float)
        group = spec.get("group")
        loose = spec.get("static") is False and not (body and body.moves)
        if "joint" in spec:
            parent = body or fixed(f"{name}/", home)
            body = Body(name, home, joint=Joint.read(spec["joint"], size), parent=parent)
            parent.children.append(body)
        elif loose:
            body = Body(name, home, free=True)
            roots.append(body)
        elif group is not None and body is None and any("joint" in child for child in group.values()):
            body = fixed(f"{name}/", home)
        elif group is None and body is None:
            body = fixed(name, home)
        if group is not None:
            if body is not None and body.name == name:
                body.mass = spec.get("mass")
            for child, inner in group.items():
                walk(f"{name}/{child}", inner, home, size, body)
            return
        assert body is not None
        leaf = {k: copy.deepcopy(v) for k, v in spec.items() if k not in ("joint", "static")}
        leaf["static"] = not body.moves
        if size.tolist() != [1.0, 1.0, 1.0]:
            leaf["scale"] = size.tolist()
        body.parts.append(Part(name, HERE if home is body.home else km.relative(*body.home, *home), leaf))

    for name, spec in objects.items():
        walk(name, spec, HERE, np.ones(3), None)
    return roots


def joints(roots: list[Body]) -> dict[str, Joint]:
    """The joints, by the name of what is on them."""
    return {b.name: b.joint for root in roots for b in root.tree() if b.joint is not None}


def poses(roots: list[Body], at: Mapping[str, float] | None = None) -> dict[str, Pose]:
    """Where each body is in the world with the joints `at` these values; those not named are at their start."""
    out: dict[str, Pose] = {}
    for root in roots:
        for body in root.tree():
            p, q = body.on_parent()
            if body.joint is not None:
                p, q = km.compose(p, q, *body.joint.motion((at or {}).get(body.name, body.joint.start)))
            out[body.name] = km.compose(*out[body.parent.name], p, q) if body.parent else (p, q)
    return out


def placed(body: Pose, on: Pose) -> Pose:
    """Where in the world is what is `on` a body that is there. Most objects are their whole body."""
    return body if on is HERE else km.compose(*body, *on)


def placed_parts(roots: list[Body], at: Mapping[str, float] | None = None) -> dict[str, Pose]:
    """Where each object that is no group is then."""
    where = poses(roots, at)
    return {
        part.name: placed(where[body.name], part.on) for root in roots for body in root.tree() for part in body.parts
    }


def flatten_objects(objects: dict[str, dict[str, Any]]) -> list[tuple[str, dict[str, Any]]]:
    """Every object that is not a group, those inside groups as "<group>/<name>", placed in the world with every joint
    at its start: its `position`, its `quat` (xyzw), its `scale`, and whether it is `static`."""
    roots = assemble(objects)
    where = placed_parts(roots)
    return [
        (part.name, {**part.spec, "position": where[part.name][0].tolist(), "quat": where[part.name][1].tolist()})
        for root in roots
        for body in root.tree()
        for part in body.parts
    ]
