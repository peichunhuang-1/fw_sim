"""World templates (templates/<name>/world.yaml, with their asset libraries): `fw-sim world new`, and the
extension's fw sim: Create World offers the same."""

from __future__ import annotations

import re
import shutil
from pathlib import Path
from typing import Any

TEMPLATES = Path(__file__).resolve().parent / "templates"


def names() -> list[str]:
    return sorted(p.name for p in TEMPLATES.iterdir() if (p / "world.yaml").exists())


def describe(name: str) -> str:
    """The template's description: its world.yaml's first comment paragraph after the standard header."""
    lines = (TEMPLATES / name / "world.yaml").read_text().splitlines()
    para, started = [], False
    for line in lines:
        if not line.startswith("#"):
            break
        text = line.lstrip("# ").rstrip()
        if not text:
            started = True
            continue
        if started:
            para.append(text)
    return " ".join(para)


def new_world(folder: str | Path, *, template: str = "empty", name: str | None = None) -> dict[str, Any]:
    if template not in names():
        raise ValueError(f"no template {template!r}: {', '.join(names())}")
    dest = Path(folder).resolve()
    if (dest / "world.yaml").exists():
        raise FileExistsError(f"{dest / 'world.yaml'} exists")
    dest.mkdir(parents=True, exist_ok=True)
    src = TEMPLATES / template
    for item in src.iterdir():
        target = dest / item.name
        if item.is_dir():
            shutil.copytree(item, target, dirs_exist_ok=True)
        else:
            shutil.copy2(item, target)
    world = dest / "world.yaml"
    wname = re.sub(r"[^A-Za-z0-9_ -]", "", name or dest.name) or template
    text = re.sub(r"^name: .*$", f"name: {wname}", world.read_text(), count=1, flags=re.MULTILINE)
    world.write_text(text)
    return {
        "world": str(world),
        "template": template,
        "libraries": sorted(p.name for p in (dest / "libraries").iterdir()) if (dest / "libraries").exists() else [],
        "next": f"fw-sim world check {world}  then  fw-sim world render {world}",
    }
