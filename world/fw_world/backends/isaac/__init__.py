"""Isaac Sim 6.1, headless, in an app of its own (world/fw_sim.kit). Only `CAPABILITIES` is here without Isaac: its
modules can be imported once the app runs, which `run` starts."""

from __future__ import annotations

import argparse
import sys
import traceback
from pathlib import Path
from typing import Any

from ...core import backend_server
from ...core.scene import BackendCapabilities
from ...core.server import ServerConfig

CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="in_place",
    views_stream=("rtsp_h264",),
    model_formats=(".urdf", ".usd", ".usda", ".usdc"),
    sensors=("imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps"),
    particles=False,
    asset_model_key="isaac",
    mesh_formats=(".usd", ".usda", ".usdc", ".glb", ".gltf", ".obj", ".stl"),
    keeps_colors="yes (UsdPreviewSurface)",
    keeps_textures="USD: yes; glTF/OBJ through omni.kit.asset_converter (cached, metres, Z up)",
    collision_approx="its own colliders (imported assets have them); a model without any: PhysX convex decomposition / "
    "convex hull / box of its meshes (asset.yaml collision)",
)

KIT_APP = Path(__file__).resolve().parents[3] / "fw_sim.kit"


def add_arguments(p: argparse.ArgumentParser) -> None:
    backend_server.add_arguments(p)
    p.add_argument(
        "--physics-device",
        choices=["cpu", "gpu"],
        default="cpu",
        help="cpu (default): the whole PhysX scene on the CPU (one robot steps ~12x faster, 16 ~2x); gpu: GPU dynamics "
        "and broadphase, for many robots (tests/bench_physics.sh). There, adding a robot puts all back where it was placed",
    )
    p.add_argument(
        "--cpu-threads",
        type=int,
        default=1,
        help="Kit's worker threads (carb.tasking, TBB; default 1). Idle ones spin between steps (~0.6 of a core each) "
        "and the world needs none: PhysX runs on the stepping thread (fw_sim.kit). With a cold shader cache the first "
        "start compiles on them for minutes: give that start more",
    )
    p.add_argument(
        "--experience",
        default=str(KIT_APP),
        help="the Kit app file (default: %(default)s, only what the world needs); '' for Isaac's own, which loads the "
        "whole editor",
    )
    p.add_argument(
        "--kit-arg",
        action="append",
        default=[],
        metavar="--/SETTING=VALUE",
        help="a Kit setting for SimulationApp, e.g. --kit-arg=--/plugins/carb.tasking.plugin/threadCount=4",
    )


def run(world: dict[str, Any], config: ServerConfig, args: argparse.Namespace) -> None:
    from isaacsim import SimulationApp  # pyright: ignore[reportMissingImports]

    options = {
        "headless": True,
        "disable_viewport_updates": True,  # the editor's: a 1280x720 picture nobody sees, at every render
        "limit_cpu_threads": args.cpu_threads,
        "extra_args": args.kit_arg,
    }
    app = SimulationApp(options, experience=args.experience) if args.experience else SimulationApp(options)
    try:
        from isaacsim.core.utils.extensions import enable_extension  # pyright: ignore[reportMissingImports]

        enable_extension("isaacsim.ros2.core")  # it brings rclpy
        app.update()

        from .physics import IsaacPhysics
        from .server import IsaacServer

        physics = IsaacPhysics(args.physics_device)
        physics.startup(world)
        backend_server.serve(IsaacServer(physics, world, config, backend_server.open_ros(args), app))
    except (KeyboardInterrupt, SystemExit):
        pass
    except BaseException:
        traceback.print_exc()  # now: app.close() ends the process
        sys.stdout.flush()
        sys.stderr.flush()
        raise
    finally:
        app.close()
