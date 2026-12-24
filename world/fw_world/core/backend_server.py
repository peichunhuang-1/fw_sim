"""The world server of a `SimBackend` (Mock, MuJoCo, Genesis): the backend steps and renders on the server's own thread."""

from __future__ import annotations

import argparse
import time
from typing import Any

import numpy as np

from .. import robot_schema, world_schema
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

    def publish_data(self) -> None:
        t0, render0 = time.perf_counter(), self.cost.render
        if self.ros.robots:
            stamp = ros_msgs.make_stamp(self.t_ns)
            self.publish_robots(stamp, self.topics)
            for sample in self.sampler.step(self.k, self.dt, self.t_ns):
                if sample.frame is None:
                    self.publish_scan(sample, stamp)
                else:
                    self._publish_image(sample.sensor, sample.frame.data, stamp)
        else:  # nobody but the views to sample for
            self.sampler.step(self.k, self.dt, self.t_ns, self.views.cameras_shown())
        self.cost.publish += time.perf_counter() - t0 - (self.cost.render - render0)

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
        self.views.set_specs(world["views"])
        self.scene_changed()
        return self.cmd_status(req)

    def close(self) -> None:
        super().close()
        self.backend.shutdown()


def add_arguments(p: argparse.ArgumentParser) -> None:
    p.add_argument("--no-ros", action="store_true", help="run without ROS 2, and so without fw")


def open_ros(args: argparse.Namespace) -> Any:
    """The world's ROS 2 node; without ROS 2 installed it runs as with --no-ros."""
    if not args.no_ros:
        try:
            return RosIO()
        except ImportError as e:
            print(f"[fw_sim] no ROS 2 here ({e}): the world runs without fw", flush=True)
    return NullRosIO()


def run_backend(backend: SimBackend, world: dict[str, Any], config: ServerConfig, args: argparse.Namespace) -> None:
    """Run `world` on `backend` until it ends."""
    ros = open_ros(args)
    backend.startup(world)
    server = BackendServer(backend, world, config, ros)
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
