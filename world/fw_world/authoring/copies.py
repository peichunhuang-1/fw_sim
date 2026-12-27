"""A copy of a model file with the files that it was read from, in a folder where they find one another."""

from __future__ import annotations

import itertools
import os
import re
import shutil
from collections.abc import Iterable, Sequence
from pathlib import Path
from xml.sax.saxutils import escape

from .model import USD_SUFFIXES, XML_SUFFIXES, Model

# What a model is made of. Another file that one names is none of it, and is not taken along into a library
_PICTURES = (".png", ".jpg", ".jpeg", ".webp", ".ktx", ".ktx2", ".dds", ".tga", ".bmp", ".gif", ".tif", ".tiff")
_SHAPES = (".glb", ".gltf", ".obj", ".stl", ".ply", ".dae", ".msh", ".skn", ".hf", ".mtl", ".bin")
OF_A_MODEL = _PICTURES + _SHAPES + USD_SUFFIXES + XML_SUFFIXES


def copy(path: Path, model: Model, folder: Path) -> Path:
    """Copies a file, of which that is what was read, into a folder, and all that it was read from; returns the copy. They
    lie to one another as they did; what the file does not find by that gets a folder with a number, and is named anew in
    the copy."""
    if path.suffix.lower() in USD_SUFFIXES:
        from .usd_model import copy_with_references

        folder.mkdir(parents=True, exist_ok=True)
        copy_with_references(path, folder)
        return folder / path.name
    groups = [[path, *model.files], *model.elsewhere.values()]
    above = [_common(some) for some in groups]
    to = laid_out(above[0], above[1:])
    there = [[folder / to[top] / _direct(it).relative_to(top) for it in some] for top, some in zip(above, groups)]
    for old, new in zip(itertools.chain(*groups), itertools.chain(*there)):
        if old == path or old.suffix.lower() in OF_A_MODEL:
            new.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(_direct(old), new)
    out = there[0][0]
    if model.elsewhere:
        names = {said: os.path.relpath(some[0], out.parent) for said, some in zip(model.elsewhere, there[1:])}
        out.write_bytes(_renamed(out.read_bytes(), names))
    return out


def laid_out(home: Path, others: Iterable[Path]) -> dict[Path, Path]:
    """Where each folder is in a copy whose own is `home`: below another as it was, or else in one with a number."""
    numbers = (Path(str(n)) for n in itertools.count() if not (home / str(n)).exists())
    to = {home: Path()}
    for old in sorted({*others} - {home}):
        above = next((it for it in old.parents if it in to), None)
        to[old] = to[above] / old.relative_to(above) if above else next(numbers)
    return to


def _common(files: Sequence[Path]) -> Path:
    """The folder that all of them are in, and all folders that the ways to them go through."""
    up = [Path(*it.parts[:i]) for it in files for i, name in enumerate(it.parts, 1) if name == ".."]
    return Path(os.path.commonpath([_direct(it) for it in (*up, *(it.parent for it in files))]))


def _direct(way: Path) -> Path:
    """The path of what a way leads to, without any .. in it."""
    return Path(os.path.normpath(way))


def _renamed(text: bytes, to: dict[str, str]) -> bytes:
    """An XML file with other names for some files, each the value of an attribute."""

    def new(found: re.Match[bytes]) -> bytes:
        start, quote, said = found.groups()
        return start + quote + names.get(said, said) + quote

    names = {escape(old).encode(): escape(name).encode() for old, name in to.items()}
    return re.sub(rb"(=\s*)([\"'])(.*?)\2", new, text, flags=re.DOTALL)
