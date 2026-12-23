"""Genesis."""

from __future__ import annotations

import argparse
from typing import Any

from ...core import backend_server
from ...core.server import ServerConfig
from .backend import CAPABILITIES, GenesisBackend

__all__ = ["CAPABILITIES", "GenesisBackend", "add_arguments", "run"]


def add_arguments(p: argparse.ArgumentParser) -> None:
    backend_server.add_arguments(p)
    p.add_argument(
        "--device",
        choices=["auto", "cpu", "cuda", "metal"],
        default="auto",
        help="where it computes (default: the CPU, faster than a GPU for one world)",
    )
    p.add_argument("--renderer", choices=["rasterizer", "raytracer"], default="rasterizer")


def run(world: dict[str, Any], config: ServerConfig, args: argparse.Namespace) -> None:
    backend_server.run_backend(GenesisBackend(device=args.device, renderer=args.renderer), world, config, args)
