"""No simulator: robots that go where they are told, for tests and for working on the extension."""

from __future__ import annotations

import argparse
from typing import Any

from ...core.backend_server import add_arguments, run_backend
from ...core.server import ServerConfig
from .backend import CAPABILITIES, MockBackend

__all__ = ["CAPABILITIES", "MockBackend", "add_arguments", "run"]


def run(world: dict[str, Any], config: ServerConfig, args: argparse.Namespace) -> None:
    run_backend(MockBackend(), world, config, args)
