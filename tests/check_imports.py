#!/usr/bin/env python3
"""Imports every module of world/fw_world, on the Python this runs on.

  tests/check_imports.py

A module whose optional dependency is not installed (mujoco, genesis, warp, an Isaac module...) is skipped: what a
module itself does at import, on this Python, is what is checked. The unit tests skip what their extras lack, so an
error at import (a `X | Y` between classes on 3.9, requires-python >= 3.9) hid behind a skip until it was imported.
"""

import importlib
import pkgutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "world"
sys.path.insert(0, str(ROOT))


def main():
    ours = {"fw_world"}
    imported, skipped, failed = [], [], []
    for mod in pkgutil.walk_packages([str(ROOT / "fw_world")], prefix="fw_world."):
        if mod.name.endswith(".__main__"):  # runs the world: python -m fw_world
            continue
        try:
            importlib.import_module(mod.name)
            imported.append(mod.name)
        except ModuleNotFoundError as e:
            top = (e.name or "").split(".")[0]
            if top in ours:
                failed.append(f"{mod.name}: {e!r}")
            else:
                skipped.append(f"{mod.name} ({top})")
        except SystemExit as e:
            skipped.append(f"{mod.name} (exits at import: {e.code})")
        except Exception as e:  # noqa: BLE001 - any error at import is what this looks for
            failed.append(f"{mod.name}: {type(e).__name__}: {e}")
    for f in failed:
        print(f"FAIL {f}")
    print(
        f"{'FAIL' if failed else 'ok'}: Python {sys.version.split()[0]}: {len(imported)} module(s) imported, "
        f"{len(skipped)} without their optional dependency ({', '.join(sorted(skipped)) or 'none'})"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
