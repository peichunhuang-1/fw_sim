"""A mesh file as a `Model`, read by trimesh: its shapes, with the colours of their materials, textures, faces or corners."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import unquote
from xml.etree import ElementTree

import numpy as np
import trimesh  # pyright: ignore[reportMissingImports]
from trimesh.resolvers import FilePathResolver  # pyright: ignore[reportMissingImports]
from trimesh.visual.color import ColorVisuals  # pyright: ignore[reportMissingImports]
from trimesh.visual.material import SimpleMaterial, empty_material  # pyright: ignore[reportMissingImports]

from .mesh import SourceInfo, linear_to_srgb
from .model import Model, Piece, coloured, sampled

GLTF = (".glb", ".gltf")


def read(path: Path) -> Model:
    if path.suffix.lower() == ".dae":
        try:
            import collada  # noqa: F401  # pyright: ignore[reportMissingImports]
        except ImportError:
            raise ValueError(
                f"{path}: pycollada, which reads a .dae, is not installed (pip install pycollada)"
            ) from None
    files = _Files(path)
    # always a scene: a mesh is one with a single node; a point cloud or a 2-D path (trimesh.load gives those as they
    # are, with no graph) is one with no triangles, as model.read then says
    scene = trimesh.load_scene(str(path), resolver=files)
    linear = path.suffix.lower() in GLTF
    pieces = []
    for node in scene.graph.nodes_geometry:
        place, name = scene.graph[node]
        shape = scene.geometry[name]
        if isinstance(shape, trimesh.Trimesh) and len(shape.faces):
            mesh = coloured(np.asarray(shape.vertices), np.asarray(shape.faces), _colors(shape, linear))
            pieces.append(Piece(mesh.moved(np.asarray(place).T)))
    return Model(pieces, _says_of_itself(path), files=files.found)


class _Files(FilePathResolver):
    """Finds the files that a mesh refers to, wherever they lie to it, and keeps a list of them."""

    def __init__(self, path: Path) -> None:
        super().__init__(str(path))
        self.found: list[Path] = []

    def get(self, name: str) -> bytes:
        said = name.strip()
        beside = re.split(r"[\\/]", said)[-1]  # of a path of another computer
        for it in (said, unquote(said), said.replace("\\", "/"), beside):
            path = os.path.normpath(os.path.join(self.parent, it))
            if os.path.isfile(path):
                if not os.path.isabs(it):
                    self.found.append(Path(self.parent, it))
                return Path(path).read_bytes()
        raise FileNotFoundError(name)


def _says_of_itself(path: Path) -> SourceInfo:
    """What a file says of its axes and its unit. An OBJ, an STL or a PLY says nothing."""
    suffix = path.suffix.lower()
    if suffix in GLTF:
        return SourceInfo("Y", 1.0)  # as all have it
    if suffix != ".dae":
        return SourceInfo()
    up, unit = "Y_UP", 1.0  # where it says nothing
    with path.open("rb") as file:
        for _, element in ElementTree.iterparse(file):
            tag = element.tag.rsplit("}", 1)[-1]
            if tag == "up_axis":
                up = (element.text or "").strip()
            elif tag == "unit":
                unit = float(element.get("meter", unit))
            elif tag == "asset":
                break  # that of the file: it is the first, and others are of what is in it
    return SourceInfo({"Y_UP": "Y", "Z_UP": "Z"}.get(up), unit)


def _colors(mesh: Any, linear: bool) -> np.ndarray:
    """sRGB face colours in [0, 1]: what a texture has on each face (times its base colour), or the material or
    vertex/face colours; nan when there is none. `linear`: the file has all but its pictures so, as glTF does."""
    look = mesh.visual
    n = len(mesh.faces)
    if isinstance(look, ColorVisuals):
        if look.kind is None:
            return np.full((n, 3), np.nan)
        rgb = np.asarray(look.face_colors[:, :3], dtype=float) / 255.0
        return linear_to_srgb(rgb) if linear else rgb
    material = getattr(look, "material", None)
    if material is None or hash(material) == hash(empty_material()):  # what it gives one that has none
        return np.full((n, 3), np.nan)
    picture = getattr(material, "baseColorTexture", None) or getattr(material, "image", None)
    if isinstance(material, SimpleMaterial):
        base = material.diffuse if "kd" in material.kwargs else None  # else that is not the file's
        if base is None and picture is None:
            return np.full((n, 3), np.nan)
    else:
        base = getattr(material, "baseColorFactor", None)
    base = np.asarray([255] * 4 if base is None else base, dtype=float)
    base = base / 255.0 if base.max() > 1.0 else base
    base = (linear_to_srgb(base) if linear else base)[:3]
    if picture is None or look.uv is None or len(look.uv) != len(mesh.vertices):
        return np.tile(base, (n, 1))
    uv = look.uv[mesh.faces] * [1, -1] + [0, 1]  # from the lower left corner to from the upper
    return base * sampled(np.asarray(picture.convert("RGBA")), uv, mesh.vertices[mesh.faces]) / 255.0
