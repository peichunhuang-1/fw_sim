"""The shapes in a USD file as triangles, for what looks at the shapes itself: the lidars of the world on Isaac Sim, and
the import of a model. Only `pxr`."""

from __future__ import annotations

import numpy as np
from pxr import Usd

from .. import rayscene as rs


def triangles(prim: Usd.Prim, time: Usd.TimeCode | None = None) -> tuple[np.ndarray, np.ndarray] | None:
    """A shape as rayscene's (vertices, triangles) in its own frame; None: a type that has none here."""
    at = Usd.TimeCode.Default() if time is None else time

    def number(name: str) -> float:
        return float(prim.GetAttribute(name).Get(at))

    def axis() -> str:
        return str(prim.GetAttribute("axis").Get(at))

    kind = prim.GetTypeName()
    if kind == "Cube":
        return rs.box((number("size") / 2.0,) * 3)
    if kind == "Sphere":
        return rs.sphere(number("radius"))
    if kind == "Capsule":
        return rs.capsule(number("radius"), number("height"), axis())
    if kind == "Cylinder":
        return rs.cylinder(number("radius"), number("height"), axis())
    if kind == "Cone":
        return rs.cone(number("radius"), number("height"), axis())
    if kind == "Plane":
        return rs.plane(axis())
    if kind == "Mesh":
        points, counts, indices = (
            prim.GetAttribute(name).Get(at) for name in ("points", "faceVertexCounts", "faceVertexIndices")
        )
        if points and counts and indices:
            return rs.mesh(points, counts, indices)
    return None


def select_physx(prim: Usd.Prim) -> None:
    """Of a model that Isaac imported from a URDF, which has a variant for each physics engine."""
    variants = prim.GetVariantSets()
    if "Physics" in variants.GetNames() and "physx" in variants.GetVariantSet("Physics").GetVariantNames():
        variants.GetVariantSet("Physics").SetVariantSelection("physx")
