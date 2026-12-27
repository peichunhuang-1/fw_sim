"""The world server of Isaac Sim. It renders for all the cameras and views at once, on the GPU behind the stepping
thread, and a camera's picture is published a render later than it is of."""

from __future__ import annotations

import collections
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

from isaacsim.core.simulation_manager import SimulationManager  # pyright: ignore[reportMissingImports]

from ...core import ros_msgs
from ...core.sensor_sampler import SensorSampler
from ...core.server import ServerConfig, WorldServer
from .cameras import Camera, Cameras
from .physics import IsaacPhysics
from .views import RtspViews


class IsaacServer(WorldServer):
    scene: IsaacPhysics
    views: RtspViews

    def __init__(self, physics: IsaacPhysics, world: dict[str, Any], config: ServerConfig, ros: Any, app: Any) -> None:
        """`app`: the SimulationApp all of it runs in."""
        super().__init__(physics, world, config, ros)
        self.app = app
        physics.steps_on = lambda: self.mode == "realtime" and not self.reset_wait.pending
        self.render_every = round(config.render_dt / self.dt)  # steps; 0: only when a camera or a view needs it
        self.sampler = SensorSampler(physics, None, self.cost)
        self.cameras = Cameras(physics, self.sampler)
        self.views = RtspViews(self, config.view_port, world["views"])
        self._renders: collections.deque[tuple[float, int]] = collections.deque(maxlen=64)  # (Isaac's time s, t_ns)
        self._sender = ThreadPoolExecutor(1, "fw_sim send")
        self._sending: Future[None] | None = None  # the last pictures
        self._early: list[Camera] = []  # taken at a view's render: lockstep sends them where it would without the view
        self.rebind()

    def about(self) -> str:
        render = f"every {self.render_every} steps" if self.render_every else "on demand"
        return f"{self.scene.about()}, render {render}, rtf {self.cfg.rtf or 'max'}"

    def running(self) -> bool:
        return self.app.is_running() and super().running()

    def rebind(self) -> None:
        self.settle()
        self.sampler.rebuild()
        self.cameras.rebuild()
        self._early = [c for c in self._early if c in self.cameras.by_sensor.values()]
        self.render_grid = self.sampler.grid(self.dt)
        self.sync_topics()
        for ns, inst in sorted(self.scene.instances.items()):
            built = ", ".join(f"{what} {getattr(inst, what) or 'none'}" for what in ("sensors", "actuators", "truth"))
            self.log(f"{ns}: built {built}")

    def reset_scene(self) -> None:
        super().reset_scene()
        self.sampler.reset()
        self.cameras.reset()
        self._renders.clear()
        self._early = []
        self.rebind()

    # -- a step ------------------------------------------------------------------------------------
    def step_physics(self) -> None:
        waited = bool(self.scene.incomplete)
        super().step_physics()
        if waited and not self.scene.incomplete:  # a robot placed while the physics ran is there in full now
            self.rebind()
            self.publish_world()

    def render(self) -> None:
        self.views.before_render()
        t0 = time.perf_counter()
        self.scene.render()
        self.cost.render += time.perf_counter() - t0
        self.cost.renders += 1
        self._renders.append((SimulationManager.get_simulation_time(), self.t_ns))
        self.views.on_render()

    def _time_of(self, seconds: float | None) -> int | None:
        """The simulated time (ns) of the render that Isaac says was at `seconds`."""
        if seconds is not None:
            for at, t_ns in reversed(self._renders):
                if abs(at - seconds) < self.dt / 4:
                    return t_ns
        return None

    def readable(self) -> list[str]:
        return [ns for ns in self.topics if self.scene.robots[ns].view is not None]

    def look(self) -> None:
        """The scans first: on the GPU they would wait for the picture."""
        k, dt, t0 = self.k, self.dt, time.perf_counter()
        if self.ros.robots:
            stamp = ros_msgs.make_stamp(self.t_ns)
            lidars = [key for key, s in self.sampler.sensors.items() if s.kind == "lidar"]
            for sample in self.sampler.sample(self.sampler.due(k, dt, lidars), self.t_ns):
                self.publish_scan(sample, stamp)
        self.cost.publish += time.perf_counter() - t0
        own = self.cameras.due(k, dt) or bool(self.render_every and k % self.render_every == 0)
        if not own and not self.views.due(k, time.monotonic()):
            return
        self.render()
        self.settle()  # the last ones are out of the buffers that the next go to
        t0 = time.perf_counter()
        taken = self._early + self.cameras.take(self._time_of, dt)
        self._early = []
        if self.mode == "lockstep" and not own:
            taken, self._early = [], taken
        if taken and self.ros.robots:
            self._sending = self._sender.submit(self._send, taken)
        self.cost.publish += time.perf_counter() - t0

    def _send(self, taken: list[Camera]) -> None:
        """Beside the steps: wait for the pictures to come from the GPU, and publish them."""
        self.cameras.wait()
        for camera in taken:
            if camera.shot is not None:
                s = camera.sensor
                self.topics[s.ns].pubs.send_image(s.name, *camera.messages(ros_msgs.make_stamp(camera.shot)))

    def settle(self) -> None:
        sending, self._sending = self._sending, None
        if sending is not None:
            sending.result()

    # -- the control channel -----------------------------------------------------------------------
    def cmd_remove_instance(self, req: dict[str, Any]) -> dict[str, Any]:
        self.cameras.close(self.scene.instance(self.need(req, "ns")).ns)  # before the prims they are on go
        return super().cmd_remove_instance(req)

    def cmd_pose(self, req: dict[str, Any]) -> dict[str, Any]:
        """Also where the stage has any prim, by its `path`."""
        return self.scene.prim_pose(req["path"]) if req.get("path") else super().cmd_pose(req)

    def cmd_inspect(self, req: dict[str, Any]) -> dict[str, Any]:
        return self.scene.inspect(self.need(req, "ns"))

    def close(self) -> None:
        try:
            super().close()
        finally:
            try:
                self.cameras.close()
            finally:
                try:
                    self._sender.shutdown()
                finally:
                    self.scene.shutdown()
