"""Unified CLI entrypoint for fw_world supporting pluggable simulator backends.

Usage:
    FW_SIM_WORLD='<WorldIR JSON>' python3 -m fw_world --backend mock|genesis|mujoco [--no-ros] --port 47811
    FW_SIM_WORLD='<WorldIR JSON>' /isaac-sim/python.sh -m fw_world --backend isaac --port 47811
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from . import protocol
from .core.interfaces import SimBackend

WORLD_ENV = "FW_SIM_WORLD"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="fw_sim world server (pluggable backend)")
    p.add_argument(
        "--backend",
        choices=["isaac", "mock", "genesis", "mujoco"],
        default="isaac",
        help="Simulator backend to run (default: isaac)",
    )
    p.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda", "metal"], help="Genesis device")
    p.add_argument("--renderer", default="rasterizer", choices=["rasterizer", "raytracer"], help="Genesis renderer")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=47811)
    p.add_argument("--view-port", type=int, default=47820)
    p.add_argument("--render-dt", type=float, default=0.0)
    p.add_argument("--rtf", type=float, default=1.0)
    p.add_argument("--paused", action="store_true")
    p.add_argument("--mode", choices=["realtime", "lockstep"], default="realtime")
    p.add_argument("--step-timeout", type=float, default=2.0)
    p.add_argument("--reset-timeout", type=float, default=10.0)
    p.add_argument(
        "--no-ros",
        action="store_true",
        help="Run without rclpy (useful for headless local testing or non-ROS machines)",
    )
    return p.parse_known_args(argv)[0]


def make_backend(args: argparse.Namespace) -> SimBackend:
    if args.backend == "mock":
        from .backends.mock import MockBackend

        return MockBackend()
    if args.backend == "genesis":
        from .backends.genesis import GenesisBackend

        return GenesisBackend(device=args.device, renderer=args.renderer)
    if args.backend == "mujoco":
        from .backends.mujoco import MuJoCoBackend

        return MuJoCoBackend()
    raise ValueError(f"unsupported backend for GenericWorldServer: {args.backend!r}")


def main(argv: list[str] | None = None) -> None:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    args = parse_args(raw_argv)

    if args.backend == "isaac":
        # Strip pluggable-CLI flags before forwarding to Isaac's main.py
        forwarded: list[str] = []
        skip = False
        for tok in raw_argv:
            if skip:
                skip = False
                continue
            if tok in ("--backend", "--device", "--renderer"):
                skip = True
                continue
            if tok.startswith(("--backend=", "--device=", "--renderer=")) or tok == "--no-ros":
                continue
            forwarded.append(tok)
        from .main import main as isaac_main

        isaac_main(forwarded)
        return

    try:
        world_ir = protocol.world_spec(json.loads(os.environ.get(WORLD_ENV, "")))
    except ValueError as e:
        sys.exit(f"{WORLD_ENV} (the world, as JSON): {e}")

    from .core.server import GenericWorldServer

    # Auto-fallback to --no-ros if rclpy is not importable
    use_ros = not args.no_ros
    if use_ros:
        try:
            import rclpy  # noqa: F401  # pyright: ignore[reportMissingImports]
        except ImportError:
            print(f"[fw_sim] rclpy not found; starting {args.backend} backend without ROS 2", flush=True)
            use_ros = False

    backend = make_backend(args)
    server = GenericWorldServer(
        backend,
        world_ir,
        host=args.host,
        port=args.port,
        view_port=args.view_port,
        render_dt=args.render_dt,
        rtf=args.rtf,
        paused=args.paused,
        mode=args.mode,
        step_timeout=args.step_timeout,
        reset_timeout=args.reset_timeout,
        use_ros=use_ros,
    )
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    finally:
        server.close()


if __name__ == "__main__":
    main()
