"""A USD file as a `Model`: its shapes, those in instances too, with the colours of their materials, and what UsdPhysics
says of its colliders, bodies and joints. The bodies and the joints are read by OpenUSD's own parser.
"""

from __future__ import annotations

import math
import os
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
from pxr import Ar, Gf, Sdf, Usd, UsdGeom, UsdPhysics, UsdShade, UsdUtils

from .. import kinematics as km
from .. import rayscene as rs
from ..core.bodies import HERE, Pose
from ..core.usd_shapes import select_physx, triangles
from .copies import laid_out
from .mesh import Mesh, SourceInfo, linear_to_srgb
from .model import USD_SUFFIXES, Body, Joint, LeftOut, Model, Piece, coloured, sampled
from .solids import Solid, box_around, hull, sphere_around

# What the inputs of shaders call the colour of a surface: UsdPreviewSurface, Omniverse's own, MaterialX
BASE_COLORS = ("diffuseColor", "diffuse_color_constant", "base_color", "diffuse_color", "diffuse_reflection_color")
KINDS = {"RevoluteJoint": "hinge", "PrismaticJoint": "slide", "FixedJoint": "fixed"}
OTHER_KINDS = {
    "SphericalJoint": "a ball joint",
    "DistanceJoint": "a rope or a rod",
    "CustomJoint": "a joint of a kind of its own",
}
WAYS = {"Trans": "slide", "Rot": "hinge"}


@contextmanager
def _quietly() -> Iterator[None]:
    """With no word of USD's own on what is wrong in a file: what of it matters to an import is said by that."""
    words = UsdUtils.CoalescingDiagnosticDelegate()
    try:
        yield
    finally:
        words.TakeUncoalescedDiagnostics()


@_quietly()
def read(path: Path) -> Model:
    try:
        stage = Usd.Stage.Open(str(path))
    except Exception as e:  # Tf.ErrorException, whose text goes on for lines
        raise ValueError(f"{path}: not a USD stage") from e
    stage.SetEditTarget(stage.GetSessionLayer())  # what is chosen here is not the file's
    for prim in stage.GetPseudoRoot().GetChildren():
        select_physx(prim)
    file = _Stage(stage)
    layers, others, missing = UsdUtils.ComputeAllDependencies(str(path))
    for name in sorted(os.path.relpath(name, path.parent) if os.path.isabs(name) else name for name in missing):
        if Path(name).suffix.lower() in USD_SUFFIXES:
            file.left_out.missing(name)
    model = file.model()
    model.files = sorted(_on_the_disk(layers, others) - {path})
    return model


@_quietly()
def copy_with_references(path: Path, folder: Path) -> None:
    """Copies a stage into a folder, with all the files that it refers to as far as they are there: in the folder they
    find one another. What is below the stage's own folder stays so, and what is elsewhere gets a folder with a number,
    with what is below it. (UsdUtils.LocalizeAsset does nearly this, but what a copy in such a folder refers to is not
    found.)"""
    layers, files = _refers_to(path)
    to = laid_out(path.parent, (it.parent for it in files))
    for file in files:
        (folder / to[file.parent]).mkdir(parents=True, exist_ok=True)
        shutil.copy2(file, folder / to[file.parent])
    for layer in layers:
        if _package(layer.realPath) == layer.realPath and not layer.GetFileFormat().IsPackage():
            _refer(layer, Path(layer.realPath), folder, to)
    if _refers_to(folder / path.name)[1] != {folder / to[it.parent] / it.name for it in files}:
        raise ValueError(f"{path}: what it refers to could not be copied")


def _package(file: str) -> str:
    """The file on the disk that one is in, such as a .usdz, or it is itself."""
    return Ar.SplitPackageRelativePathOuter(file)[0]


def _refers_to(stage: Path) -> tuple[list[Sdf.Layer], set[Path]]:
    """The layers that a stage is made of, and all files that it needs, itself too, as far as they are there."""
    layers, others, _ = UsdUtils.ComputeAllDependencies(str(stage))
    return layers, _on_the_disk(layers, others)


def _on_the_disk(layers: list[Sdf.Layer], others: list[str]) -> set[Path]:
    return {Path(_package(it)) for it in (*(layer.realPath for layer in layers), *others)}


def _refer(layer: Sdf.Layer, file: Path, folder: Path, to: dict[Path, Path]) -> None:
    """Has the copy of a layer refer to the copies of what that refers to. `to`: where the files of each folder are."""
    copy = folder / to[file.parent] / file.name

    def there(said: str) -> str:
        found = layer.ComputeAbsolutePath(said) if said else ""
        found = str(Ar.GetResolver().Resolve(found)) or found
        outer = Path(_package(found))
        if outer.parent not in to:
            return said  # a file that is not there, or none
        new = os.path.relpath(folder / to[outer.parent] / outer.name, copy.parent) + found[len(str(outer)) :]
        if os.path.normpath(said) == new:
            return said  # as it was: then the file is not written anew
        return new if new.startswith("..") else f"./{new}"

    out = Sdf.Layer.FindOrOpen(str(copy))
    UsdUtils.ModifyAssetPaths(out, there)
    out.Save()


def _is(prim: Usd.Prim, schema: Any) -> bool:
    return prim.IsA(schema)


def _has(prim: Usd.Prim, api: Any) -> bool:
    return prim.HasAPI(api)


def _quat(turn: Any) -> np.ndarray:
    """A turn of USD's as xyzw."""
    q = np.array([*turn.GetImaginary(), turn.GetReal()], dtype=float)
    return q / np.linalg.norm(q)


def _upwards(prim: Usd.Prim) -> Iterator[Usd.Prim]:
    """A prim, and all that it is in."""
    while prim and not prim.IsPseudoRoot():
        yield prim
        prim = prim.GetParent()


class _Stage:
    def __init__(self, stage: Usd.Stage) -> None:
        self.stage = stage
        self.root = stage.GetDefaultPrim() or stage.GetPseudoRoot()  # what a reference to the file brings
        self.time = Usd.TimeCode.EarliestTime()  # of one that moves by itself its first picture
        self.cache = UsdGeom.XformCache(self.time)
        self.colors: dict[
            str, np.ndarray | None
        ] = {}  # of the materials, by their paths (constant RGB or HxWxC pixels)
        self._textures: dict[str, np.ndarray | None] = {}  # loaded sRGB pixel arrays by material path
        self.colliders: dict[str, list[Piece]] = {}  # in the world, by the path of the prim that says that they are
        self.left_out = LeftOut()
        self.physics = self._parsed()
        found = self.physics.get("RigidBody", [])
        self.places = {str(d.primPath): (np.array(d.position, dtype=float), _quat(d.rotation)) for d in found}
        self.bodies = {str(d.primPath): d for d in found if d.rigidBodyEnabled and self._is_of_it(d)}

    def _parsed(self) -> dict[str, list[Any]]:
        """What OpenUSD's parser finds, by the kind of it."""
        names = ("UsdPhysicsLoadStageFromPrimRange", "LoadUsdPhysicsFromRange")  # since USD 26.5, and before
        parse: Any = next((getattr(UsdPhysics, name) for name in names if hasattr(UsdPhysics, name)), None)
        if parse is None:
            raise RuntimeError("this usd-core cannot read what moves in a file: pip install 'usd-core>=25.5'")
        return {kind.name: list(descriptions) for kind, (_, descriptions) in parse(self.stage, ["/"]).items()}

    def _is_of_it(self, d: Any) -> bool:
        return d.primPath.HasPrefix(self.root.GetPath())

    def model(self) -> Model:
        info = SourceInfo(str(UsdGeom.GetStageUpAxis(self.stage)), float(UsdGeom.GetStageMetersPerUnit(self.stage)))
        pieces = list(self._pieces())
        masses = self._masses()
        bodies = {
            path: Body(path.rsplit("/", 1)[-1], still=bool(d.kinematicBody), mass=masses.get(path))
            for path, d in self.bodies.items()
        }
        joints = list(self._joints())
        self._say_what_is_outside()
        return Model(pieces, info, bodies, joints, self.left_out.lines)

    def _say_what_is_outside(self) -> None:
        its = f"what the file says is its model ({self.root.GetName()})"
        for at in _upwards(self.root):
            for other in at.GetParent().GetChildren():
                if other != at and any(map(self._is_seen, Usd.PrimRange(other, Usd.TraverseInstanceProxies()))):
                    self.left_out.say(other.GetName(), "is", "are", f"outside of {its}, and left out")

    # -- shapes --------------------------------------------------------------------------------------------------------

    def _place(self, prim: Usd.Prim) -> np.ndarray:
        return np.array(self.cache.GetLocalToWorldTransform(prim), dtype=float)

    def _pieces(self) -> Iterator[Piece]:
        prims = iter(Usd.PrimRange(self.root, Usd.TraverseInstanceProxies()))
        for prim in prims:
            if _is(prim, UsdGeom.PointInstancer):
                yield from self._repeated(prim)
                prims.PruneChildren()  # what it repeats is not there itself
            elif _is(prim, UsdGeom.Gprim) and (piece := self._piece(prim)):
                yield piece.moved(self._place(prim))

    def _repeated(self, prim: Usd.Prim) -> Iterator[Piece]:
        """The shapes that a PointInstancer has at many points."""
        instancer = UsdGeom.PointInstancer(prim)
        everywhere = UsdGeom.PointInstancer.IgnoreMask  # pyright: ignore[reportAttributeAccessIssue]
        root = UsdGeom.PointInstancer.IncludeProtoXform  # pyright: ignore[reportAttributeAccessIssue]
        points = instancer.ComputeInstanceTransformsAtTime(self.time, self.time, root, everywhere) or []
        shown = instancer.ComputeMaskAtTime(self.time) or [True] * len(points)
        which = instancer.GetProtoIndicesAttr().Get(self.time) or []
        there = Usd.TraverseInstanceProxies(Usd.PrimIsActive & Usd.PrimIsLoaded)  # it may be under a mere `over`
        shapes: list[list[Piece]] = []
        for path in instancer.GetPrototypesRel().GetForwardedTargets():
            one = self.stage.GetPrimAtPath(path)
            back = np.linalg.inv(self._place(one))
            gprims = [it for it in Usd.PrimRange(one, there) if _is(it, UsdGeom.Gprim)]
            shapes.append([piece.moved(self._place(it) @ back) for it in gprims if (piece := self._piece(it))])
        for index, point, is_shown in zip(which, points, shown):
            if is_shown:
                place = np.array(point, dtype=float) @ self._place(prim)
                yield from (piece.moved(place) for piece in shapes[index])

    def _is_seen(self, prim: Usd.Prim) -> bool:
        """It is a shape, and one of what is to be seen."""
        if not _is(prim, UsdGeom.Gprim):
            return False
        shape = UsdGeom.Imageable(prim)
        return shape.ComputeVisibility(self.time) != "invisible" and shape.ComputePurpose() in ("default", "render")

    def _piece(self, prim: Usd.Prim) -> Piece | None:
        """A shape in its own frame."""
        mesh = self._mesh(prim)
        if mesh is None or not len(mesh.faces):
            return None
        piece = Piece(mesh, self._body(prim), self._is_seen(prim))
        says = self._collider(prim, piece.body)
        if says and (collides := self._collides(prim, says, mesh)):
            piece = replace(piece, collides=collides)
            self.colliders.setdefault(str(says.GetPath()), []).append(piece.moved(self._place(prim)))
        return piece

    def _body(self, prim: Usd.Prim) -> str:
        """The body that a prim is of."""
        return next((path for it in _upwards(prim) if (path := str(it.GetPath())) in self.bodies), "")

    def _collider(self, prim: Usd.Prim, body: str) -> Usd.Prim | None:
        """The prim that says that a shape collides: it, or what it is in, as far as its body."""
        for it in _upwards(prim):
            if _has(it, UsdPhysics.CollisionAPI):
                return it if UsdPhysics.CollisionAPI(it).GetCollisionEnabledAttr().Get() else None
            if str(it.GetPath()) == body:
                break
        return None

    def _mesh(self, prim: Usd.Prim) -> Mesh | None:
        kind = prim.GetTypeName()
        corners = of = None
        if kind == "Mesh":
            shape = UsdGeom.Mesh(prim)
            points, counts, indices = (
                attribute.Get(self.time)
                for attribute in (
                    shape.GetPointsAttr(),
                    shape.GetFaceVertexCountsAttr(),
                    shape.GetFaceVertexIndicesAttr(),
                )
            )
            if not (points and counts and indices):
                return None
            corners, of = rs.fans(counts)
            verts, faces = np.asarray(points, dtype=float), np.asarray(indices, dtype=np.int64)[corners]
            if shape.GetOrientationAttr().Get(self.time) == "leftHanded":
                faces = faces[:, ::-1]
        elif kind == "Plane":
            shape = UsdGeom.Plane(prim)
            axis = str(shape.GetAxisAttr().Get(self.time))
            sides = shape.GetWidthAttr().Get(self.time) / 2, shape.GetLengthAttr().Get(self.time) / 2
            verts, faces = rs.plane("Z", 1.0)
            verts = rs.along(verts * [*(sides if axis == "Z" else sides[::-1]), 0.0], axis)
        elif (found := triangles(prim, self.time)) is not None:
            verts, faces = found
        else:
            self.left_out.unread(str(kind))
            return None
        return coloured(verts, faces, self._colors(prim, verts, faces, corners, of))

    def _uvs(self, prim: Usd.Prim, faces: np.ndarray, corners: np.ndarray | None) -> np.ndarray | None:
        """Per-triangle UV coordinates (n, 3, 2) with (0, 0) at upper-left for `sampled()`, or None."""
        api = UsdGeom.PrimvarsAPI(prim)
        pv = next((p for name in ("st", "UVMap", "uv") if (p := api.FindPrimvarWithInheritance(name))), None)
        if pv is None:
            return None
        vals = np.asarray((pv.ComputeFlattened(self.time) if pv else None) or [], dtype=float).reshape(-1, 2)
        if not len(vals):
            return None
        how = str(pv.GetInterpolation())
        by = {"vertex": faces, "varying": faces, "faceVarying": corners}.get(how)
        if by is None or not len(by) or len(vals) <= int(by.max()):
            return None
        uv = vals[by].copy()
        uv[..., 1] = 1.0 - uv[..., 1]  # USD UV origin is bottom-left; sampled() expects upper-left
        return uv

    def _apply_material(
        self,
        bound_prim: Usd.Prim,
        mesh_prim: Usd.Prim,
        triangles_xyz: np.ndarray,
        uv: np.ndarray | None,
    ) -> np.ndarray | None:
        """Per-triangle sRGB colours (n, 3) or single RGB (3,) from bound material (constant or UsdUVTexture)."""
        tex = self._texture(bound_prim)
        if tex is not None:
            if uv is not None and len(uv) == len(triangles_xyz):
                return sampled(tex, uv, triangles_xyz) / 255.0
            return tex[..., :3].mean(axis=(0, 1)) / 255.0
        return self._material(bound_prim)

    def _colors(
        self,
        prim: Usd.Prim,
        verts: np.ndarray,
        faces: np.ndarray,
        corners: np.ndarray | None,
        of: np.ndarray | None,
    ) -> np.ndarray:
        """The sRGB colour of each triangle, nan where the file gives none: that of the material of the polygon it is
        of, else of the shape, else displayColor. `corners`: where those of each are in the mesh's list of all."""
        rgb = np.full((len(faces), 3), np.nan)
        shown = UsdGeom.PrimvarsAPI(prim).FindPrimvarWithInheritance("displayColor")
        values = np.asarray((shown.ComputeFlattened(self.time) if shown else None) or [], dtype=float).reshape(-1, 3)
        how = shown.GetInterpolation() if shown else None
        by = {"uniform": of, "vertex": faces, "varying": faces, "faceVarying": corners}.get(str(how))
        if by is None or not len(by):
            if len(values):
                rgb[:] = linear_to_srgb(values[0])
        elif len(values) > by.max():
            rgb = linear_to_srgb(values[by].reshape(len(faces), -1, 3).mean(axis=1))
        tris = verts[faces]
        uv = self._uvs(prim, faces, corners)
        whole = self._apply_material(prim, prim, tris, uv)
        if whole is not None:
            rgb[:] = whole
        for part in UsdGeom.Subset.GetAllGeomSubsets(UsdGeom.Imageable(prim)) if of is not None else []:
            mask = np.isin(of, np.asarray(part.GetIndicesAttr().Get(self.time) or [], dtype=np.int64))
            if not mask.any():
                continue
            own = self._apply_material(part.GetPrim(), prim, tris[mask], uv[mask] if uv is not None else None)
            if own is not None:
                rgb[mask] = own
        return rgb

    def _material(self, prim: Usd.Prim) -> np.ndarray | None:
        """The colour of the material that a prim is bound to; None: it has none, or none that is one colour."""
        material, _ = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()
        if not material:
            return None
        path = str(material.GetPath())
        if path not in self.colors:
            self.colors[path] = self._base_color(material)
        return self.colors[path]

    def _texture(self, prim: Usd.Prim) -> np.ndarray | None:
        """Loaded sRGB pixel array (H, W, C) for a material's connected diffuse texture, or None."""
        material, _ = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()
        if not material:
            return None
        path = str(material.GetPath())
        if path not in self._textures:
            self._textures[path] = self._base_texture(material)
        return self._textures[path]

    def _base_texture(self, material: UsdShade.Material) -> np.ndarray | None:
        from PIL import Image

        shaders = [
            UsdShade.Shader(prim)
            for prim in Usd.PrimRange(material.GetPrim(), Usd.TraverseInstanceProxies())
            if _is(prim, UsdShade.Shader)
        ]
        for name in BASE_COLORS:
            for shader in shaders:
                found = shader.GetInput(name)
                if not found or not found.HasConnectedSource():
                    continue
                src_info = UsdShade.ConnectableAPI.GetConnectedSource(found)
                if not src_info:
                    continue
                tex_prim = src_info[0].GetPrim()
                if not _is(tex_prim, UsdShade.Shader):
                    continue
                tex_shader = UsdShade.Shader(tex_prim)
                file_inp = next(
                    (inp for key in ("file", "diffuse_texture", "texture") if (inp := tex_shader.GetInput(key))),
                    None,
                )
                asset_val = file_inp.Get(self.time) if file_inp else None
                if not asset_val or not isinstance(asset_val, Sdf.AssetPath):
                    continue
                resolved = asset_val.resolvedPath or str(Ar.GetResolver().Resolve(asset_val.path))
                if not resolved or not os.path.isfile(resolved):
                    self.left_out.missing(asset_val.path or resolved or tex_prim.GetName())
                    return None
                try:
                    with Image.open(resolved) as img:
                        return np.asarray(img.convert("RGBA"), dtype=np.uint8)
                except Exception:
                    self.left_out.say(asset_val.path or resolved, "could", "could", "not be read as a texture")
                    return None
        return None

    def _base_color(self, material: UsdShade.Material) -> np.ndarray | None:
        shaders = [
            UsdShade.Shader(prim)
            for prim in Usd.PrimRange(material.GetPrim(), Usd.TraverseInstanceProxies())
            if _is(prim, UsdShade.Shader)
        ]
        for name in BASE_COLORS:
            for shader in shaders:
                found = shader.GetInput(name)
                for source in (*found.GetValueProducingAttributes(), found.GetAttr()) if found else ():
                    value = source.Get(self.time)  # nothing: of a picture
                    if value is not None:
                        return linear_to_srgb(np.asarray(value, dtype=float)[:3])
        return None

    # -- what collides, and what it weighs -----------------------------------------------------------------------------

    def _collides(self, prim: Usd.Prim, says: Usd.Prim, mesh: Mesh) -> Solid | str | None:
        """How a shape collides, in its own frame (Piece.collides), as the prim `says` has it."""
        kind = prim.GetTypeName()
        place = np.eye(4)
        if kind == "Mesh":
            how = "none"
            if _has(says, UsdPhysics.MeshCollisionAPI):
                how = UsdPhysics.MeshCollisionAPI(says).GetApproximationAttr().Get()
            if how not in ("boundingCube", "boundingSphere"):
                return "hull" if how == "convexHull" else "pieces"
            # as large as it is where the file has it, where it is to be a box, or round
            scale = np.linalg.norm(self._place(prim)[:3, :3], axis=1)
            scale = np.where(scale > 0, scale, 1.0)
            fitted = box_around if how == "boundingCube" else sphere_around
            return fitted(mesh.verts * scale).moved(np.diag([*1 / scale, 1.0]))
        if kind == "Plane":
            self.left_out.say(prim.GetName(), "is", "are", "a ground without an end: it does not collide")
            return None

        def number(name: str) -> float:
            return float(prim.GetAttribute(name).Get(self.time))

        if kind == "Cube":
            return Solid("box", (number("size") / 2,) * 3)
        if kind == "Sphere":
            return Solid("sphere", (number("radius"),))
        if kind in ("Cylinder", "Capsule"):
            place[:3, :3] = rs.along(np.eye(3), str(prim.GetAttribute("axis").Get(self.time)))
            return Solid(str(kind).lower(), (number("radius"), number("height") / 2), place)
        return "hull"

    def _masses(self) -> dict[str, float]:
        """What the bodies weigh (kg), when the file says so of any of them: of it, of its colliders, or how heavy what they
        are made of is. Of the others it is then what they hold."""
        says = []
        for path in (*self.bodies, *(path for path, pieces in self.colliders.items() if pieces[0].body)):
            prim = self.stage.GetPrimAtPath(path)
            made_of, _ = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial("physics")
            says += [UsdPhysics.MassAPI(prim), *([UsdPhysics.MassAPI(made_of.GetPrim())] if made_of else [])]
        if not any(it.GetMassAttr().Get() or it.GetDensityAttr().Get() for it in says):
            return {}
        unit = float(UsdPhysics.GetStageKilogramsPerUnit(self.stage))
        return {body: self._weighed(body)[0] * unit for body in self.bodies}

    def _weighed(self, body: str) -> tuple[float, np.ndarray, np.ndarray]:
        """A body's mass, its centre and its inertia about that, in the file's units and in the body's frame."""
        import trimesh  # pyright: ignore[reportMissingImports]

        place = np.array(self._matrix(body).GetInverse(), dtype=float)

        def shape(prim: Usd.Prim) -> Any:
            out = UsdPhysics.RigidBodyAPI.MassInformation()  # pyright: ignore[reportAttributeAccessIssue]
            out.volume, out.inertia, out.centerOfMass = 0.0, Gf.Matrix3f(0), Gf.Vec3f(0)
            out.localPos, out.localRot = Gf.Vec3f(0), Gf.Quatf(1)
            filled = [_filled(it.moved(place)) for it in self.colliders.get(str(prim.GetPath()), [])]
            if filled:
                corners = [verts[faces] for verts, faces in (it.triangles() for it in filled)]
                of = trimesh.triangles.mass_properties(np.concatenate(corners))
                out.volume, out.centerOfMass = sum(it.volume for it in filled), Gf.Vec3f(*map(float, of.center_mass))
                out.inertia = Gf.Matrix3f(*map(float, np.ravel(of.inertia) * out.volume / of.volume))
            return out

        rigid: Any = UsdPhysics.RigidBodyAPI(self.stage.GetPrimAtPath(body))
        mass, inertia, middle, axes = rigid.ComputeMassProperties(shape)
        turn = np.array(Gf.Matrix3d(Gf.Quatd(axes)), dtype=float)
        return float(mass), np.array(middle, dtype=float), turn.T @ np.diag(inertia) @ turn

    def _matrix(self, body: str) -> Gf.Matrix4d:
        """From a body's frame, without its scale, to the world."""
        return self.cache.GetLocalToWorldTransform(self.stage.GetPrimAtPath(body)).RemoveScaleShear()

    # -- joints --------------------------------------------------------------------------------------------------------

    def _joints(self) -> Iterator[Joint]:
        for kind, found in self.physics.items():
            if kind.endswith("Joint"):
                there = (d for d in found if d.jointEnabled and self._is_of_it(d) and not _holds_nothing(kind, d))
                yield from (self._joint(kind, d) for d in there)
        for prim in Usd.PrimRange(self.root, Usd.TraverseInstanceProxies()):
            kind = str(prim.GetTypeName())
            others = [] if _is(prim, UsdPhysics.Joint) or not kind.endswith("Joint") else [kind]  # PhysX's own: gears
            others += [it for it in prim.GetPrimTypeInfo().GetAppliedAPISchemas() if "MimicJoint" in it]
            if others:
                self.left_out.alone(prim.GetName(), others[0].split(":")[0])

    def _joint(self, kind: str, d: Any) -> Joint:
        name = str(d.primPath).rsplit("/", 1)[-1]
        parent, child = (str(body) if str(body) in self.bodies else "" for body in (d.body0, d.body1))
        found, axis, limit, drive = self._way(name, kind, d)
        if found != "fixed" and not (parent or child):
            self.left_out.say(name, "joins", "join", "no bodies: nothing moves on it")
        if found == "fixed" or not (parent or child) or (limit and limit.lower >= limit.upper):
            return Joint(name, "fixed", parent, child)
        on = self._side(d.body0, d.localPose0Position, d.localPose0Orientation)
        at, turn = self._side(d.body1, d.localPose1Position, d.localPose1Orientation)
        along = np.eye(3)["XYZ".index(axis)]
        moved, turned = km.relative(*on, at, turn)
        drawn = float(moved @ along)
        if found == "hinge":
            drawn = math.degrees(math.remainder(2 * math.atan2(float(turned[:3] @ along), float(turned[3])), math.tau))
        span = (float(limit.lower), float(limit.upper)) if limit else None
        joint = Joint(name, found, parent, child, km.rotate(turn, along), at, drawn, span)
        if drive:
            self._drive(joint, drive)
        return joint

    def _way(self, name: str, kind: str, d: Any) -> tuple[str, str, Any, Any]:
        """What a joint lets move, as a hinge, a slide or nothing (fixed); its axis, its limit and its drive, if any."""
        if kind in KINDS:
            found, axis, limit, drive = KINDS[kind], "X", None, None
            if found != "fixed":
                axis, limit, drive = d.axis.name, d.limit, d.drive
        elif kind == "D6Joint" and len(free := _free(d)) < 2:  # it says for each axis whether that lets something move
            if not free:
                return "fixed", "X", None, None
            [way] = free
            limits, drives = ({it.first.name: it.second for it in some} for some in (d.jointLimits, d.jointDrives))
            found, axis, limit, drive = WAYS[way[:-1]], way[-1], limits.get(way), drives.get(way)
        else:
            self.left_out.still(name, OTHER_KINDS.get(kind, "a joint that lets several things move"))
            return "fixed", "X", None, None
        return found, axis, limit if limit and limit.enabled else None, drive if drive and drive.enabled else None

    def _side(self, body: Any, position: Any, turn: Any) -> Pose:
        """Where a joint is on one of its two sides, in the world: `body` "" is that itself."""
        return km.compose(*self.places.get(str(body), HERE), np.array(position, dtype=float), _quat(turn))

    def _drive(self, joint: Joint, drive: Any) -> None:
        """What a drive does to a joint, as a spring and damping."""
        if not drive.forceLimit > 0 or not (drive.stiffness or drive.damping):
            return
        unit = float(UsdPhysics.GetStageKilogramsPerUnit(self.stage))
        if joint.kind == "hinge":  # USD has it per degree
            unit *= math.degrees(1.0) * float(UsdGeom.GetStageMetersPerUnit(self.stage)) ** 2
        if drive.acceleration:
            unit *= self._load(joint)
        joint.stiffness, joint.damping = float(drive.stiffness) * unit, float(drive.damping) * unit
        joint.rest = float(drive.targetPosition)
        if drive.targetVelocity and drive.damping:
            self.left_out.say(joint.name, "has", "have", "a motor that keeps it going: here nothing drives it")

    def _load(self, joint: Joint) -> float:
        """What a joint moves: the mass of its body, or the inertia of that about the axis, in the file's units."""
        mass, middle, inertia = self._weighed(joint.child or joint.parent)
        if joint.kind == "slide":
            return mass
        back = np.array(self._matrix(joint.child or joint.parent).GetInverse(), dtype=float)
        axis = joint.axis @ back[:3, :3]
        arm = np.cross(middle - rs.transform(joint.at[None], back)[0], axis)
        return float(axis @ inertia @ axis + mass * arm @ arm)


def _filled(piece: Piece) -> Solid:
    """What a collider holds, by which it weighs: a simple shape, or as much as the hull of its mesh."""
    return piece.collides.settled() if isinstance(piece.collides, Solid) else hull(piece.mesh.verts)


def _holds_nothing(kind: str, d: Any) -> bool:
    return kind == "D6Joint" and len(_free(d)) == 6 and not any(it.second.enabled for it in d.jointDrives)


def _free(d: Any) -> list[str]:
    """The ways in which a joint that says it for each axis lets something move."""
    locked = {it.first.name for it in d.jointLimits if it.second.enabled and it.second.lower >= it.second.upper}
    return [way for way in (f"{what}{axis}" for what in WAYS for axis in "XYZ") if way not in locked]
