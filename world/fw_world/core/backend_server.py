"""The world server of a `SimBackend` (Mock, MuJoCo, Genesis)."""

from __future__ import annotations

import argparse
import contextlib
import signal
import time
from typing import Any

import numpy as np

from .. import protocol, robot_schema, world_schema
from ..ros_io import NullRosIO, RosIO
from . import ros_msgs
from .http_views import HttpViews
from .interfaces import SimBackend
from .renderer import Renderer
from .sensor_math import camera_k
from .sensor_sampler import PerceptionSensor, SensorSampler
from .server import ServerConfig, WorldServer


class BackendServer(WorldServer):
    views: HttpViews

    def __init__(self, backend: SimBackend, world: dict[str, Any], config: ServerConfig, ros: Any) -> None:
        """`backend` was started with `world`."""
        super().__init__(backend, world, config, ros)
        self.backend = backend
        self.renderer = Renderer(backend, self.cost)
        self.sampler = SensorSampler(backend, self.renderer, self.cost)
        self.views = HttpViews(self, config.view_port, world["views"])
        self.rebind()

    def about(self) -> str:
        return self.backend.backend_name

    def rebind(self) -> None:
        self.sync_topics()
        self.sampler.rebuild()
        self.render_grid = self.sampler.grid(self.dt)

    def look(self) -> None:
        # Without ROS 2 there are only the views to sample for
        due = self.sampler.due(self.k, self.dt, None if self.ros.robots else self.views.cameras_shown())
        if due:
            t_ns = self.t_ns
            self.renderer.do(t_ns, lambda: self._sample(due, t_ns))

    def _sample(self, due: list[PerceptionSensor], t_ns: int) -> None:
        """What the cameras, depths and lidars `due` see: published, and shown in the views open on them."""
        stamp = ros_msgs.make_stamp(t_ns) if self.ros.robots else None  # a class of ROS 2's
        for sample in self.sampler.sample(due, t_ns):
            t0 = time.perf_counter()
            if self.ros.robots and sample.frame is None:
                self.publish_scan(sample, stamp)
            elif self.ros.robots and sample.frame is not None:
                self._publish_image(sample.sensor, sample.frame.data, stamp)
            self.cost.record_publish(time.perf_counter() - t0)
            if sample.frame is not None:
                self.views.taken(sample.sensor, sample.frame)

    def settle(self) -> None:
        self.renderer.wait()

    def _publish_image(self, s: PerceptionSensor, image: np.ndarray, stamp: Any) -> None:
        h, w = image.shape[:2]
        image, encoding = (image[:, :, :3], "rgb8") if s.kind == "camera" else (image, "32FC1")
        data = np.ascontiguousarray(image)
        model, d = robot_schema.camera_distortion(s.entry)
        self.topics[s.ns].pubs.send_image(
            s.name,
            ros_msgs.camera_info_msg(stamp, s.frame_id, w, h, camera_k(s.entry), distortion_model=model, d=d),
            ros_msgs.image_msg(stamp, s.frame_id, w, h, encoding, data.strides[0], data),
        )

    def reset_scene(self) -> None:
        super().reset_scene()
        self.sampler.reset()

    def cmd_reload_world(self, req: dict[str, Any]) -> dict[str, Any]:
        """The whole scene anew, for a backend that cannot edit it in place."""
        world = world_schema.world_spec(self.need(req, "world"))
        self.backend.reload_world(world)
        self.built = {k: world[k] for k in self.built}
        self.views.set_specs(world["views"])
        self.scene_changed()
        return self.cmd_status(req)

    def close(self) -> None:
        try:
            super().close()
        finally:
            self.renderer.close()


def add_arguments(p: argparse.ArgumentParser) -> None:
    p.add_argument("--no-ros", action="store_true", help="run without ROS 2, and so without fw")


def open_ros(args: argparse.Namespace) -> Any:
    """The world's ROS 2 node; without ROS 2 installed it runs as with --no-ros."""
    if not args.no_ros:
        try:
            return RosIO()
        except ImportError as e:
            print(f"[fw_sim] no ROS 2 here ({e}): the world runs without fw", flush=True)
        except protocol.DistroError as e:  # fw would refuse it, or not see it at all (sim-protocol.md)
            raise SystemExit(f"[fw_sim] {e}") from e
    return NullRosIO()


def serve(server: WorldServer) -> None:
    """Run `server` until it is told to quit, on the control channel or by a SIGTERM (docker stop), and close it."""
    signal.signal(signal.SIGTERM, lambda *_: setattr(server, "quit", True))
    try:
        server.run()
    finally:
        server.close()


def run_backend(backend: SimBackend, world: dict[str, Any], config: ServerConfig, args: argparse.Namespace) -> None:
    """Run `world` on `backend` until it ends."""
    ros = open_ros(args)
    started = False
    served = False
    try:
        with contextlib.suppress(KeyboardInterrupt):
            backend.startup(world)
            started = True
            server = BackendServer(backend, world, config, ros)
            served = True
            serve(server)
    finally:
        if not served:
            if started:
                with contextlib.suppress(Exception):
                    backend.shutdown()
            with contextlib.suppress(Exception):
                ros.close()
