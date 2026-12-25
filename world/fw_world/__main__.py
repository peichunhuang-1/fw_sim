"""Runs a world:

    FW_SIM_WORLD='<the world, JSON>' python3 -m fw_world --backend mock|mujoco|genesis [--no-ros]
    FW_SIM_WORLD='<the world, JSON>' /isaac-sim/python.sh -m fw_world --backend isaac

FW_SIM_WORLD is what the extension makes of world.yaml (world_schema.world_spec). The extension drives the world over the
control channel (spec/control-protocol-v2.md), fw over ROS 2 (sim-protocol.md).
"""

from __future__ import annotations

import argparse
import faulthandler
import importlib
import signal
import sys

from .backends import BACKENDS
from .core.server import ServerConfig, world_from_env


def main(argv: list[str] | None = None) -> None:
    pick = argparse.ArgumentParser(add_help=False)
    pick.add_argument("--backend", choices=BACKENDS, required=True, help="the simulator that runs the world")
    backend = importlib.import_module(f".backends.{pick.parse_known_args(argv)[0].backend}", __package__)

    p = argparse.ArgumentParser(prog="python3 -m fw_world", description="fw_sim world server", parents=[pick])
    ServerConfig.add_arguments(p)
    backend.add_arguments(p)
    args = p.parse_args(argv)
    try:
        world = world_from_env()
        config = ServerConfig.from_args(args, world["physics_dt"])
    except ValueError as e:
        p.error(str(e))

    if hasattr(signal, "SIGUSR1"):  # kill -USR1: where every thread is, for a world that hangs
        faulthandler.register(signal.SIGUSR1, all_threads=True)
    # docker stop while the world is being made (then: backend_server.serve). The first process of a container has to say
    # that it wants to end
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    backend.run(world, config, args)


if __name__ == "__main__":
    main()
