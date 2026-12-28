"""What a simulator is to the world server: a scene that can be edited, physics that steps it, rendering that draws it.

- `Scene`: what stands in the world, and editing it while paused. The control channel talks to this part only.
- `PhysicsEngine`: a scene that steps, with its robots' frames, joints, commands and lidars.
- `RenderEngine`: draws the scene. It may be another engine than the physics': it then keeps a scene of its own, says so
  (`needs_render_state`), and is brought to the physics' state through `SceneState` before it renders.
- `SimBackend`: both in one engine, which is what MuJoCo, Genesis and Mock are.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from .. import robot_schema
from ..kinematics import FrameState
from .scene import BackendCapabilities, Instance, ObjectJoint, Scene
from .sensor_math import camera_view_spec

__all__ = [
    "GRAVITY",
    "BackendCapabilities",
    "BodyPose",
    "CannotDraw",
    "Instance",
    "ObjectJoint",
    "PhysicsEngine",
    "RenderEngine",
    "RobotState",
    "Scene",
    "SceneState",
    "SensorFrame",
    "SimBackend",
    "ViewFrame",
]

GRAVITY = (0.0, 0.0, -9.81)  # m/s^2, world frame


@dataclass
class BodyPose:
    """World-frame rigid-body pose (position xyz in m, orientation quaternion xyzw)."""

    position: list[float]
    orientation: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 1.0])


@dataclass
class RobotState:
    """One robot in a `SceneState`: where its base, its links and its joints are."""

    ns: str
    root_pose: BodyPose
    linear_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    angular_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    joint_positions: dict[str, float] = field(default_factory=dict)
    joint_velocities: dict[str, float] = field(default_factory=dict)
    link_poses: dict[str, BodyPose] = field(default_factory=dict)


@dataclass
class SceneState:
    """What a renderer with a scene of its own needs of the physics, at one instant.

    `objects`: every object that is no group, those inside groups as "<group>/<name>", and the links a model file has on
    joints of its own as "<object>/<link>". `joints`: where the objects' joints are (rad or m), by object_joints' names.
    `particles` and `deformables` (name -> Nx3 positions) are for materials that are not rigid bodies: an engine that
    simulates them fills these in, and a renderer that can draw them reads them.
    """

    t_ns: int
    objects: dict[str, BodyPose] = field(default_factory=dict)
    robots: dict[str, RobotState] = field(default_factory=dict)
    particles: dict[str, np.ndarray] = field(default_factory=dict)
    deformables: dict[str, np.ndarray] = field(default_factory=dict)
    joints: dict[str, float] = field(default_factory=dict)


@dataclass
class ViewFrame:
    """Rendered RGB image frame (HxWx3 uint8) with simulated timestamp."""

    rgb: np.ndarray
    t_ns: int


@dataclass
class SensorFrame:
    """One image of a robot's camera or depth sensor, rendered at simulated time `t_ns`.

    camera: `data` is HxWx3 uint8 RGB. depth: `data` is HxW float32, metres to the image plane (inf: nothing seen).
    """

    kind: str
    data: np.ndarray
    t_ns: int


class PhysicsEngine(Scene):
    """A scene that steps."""

    gravity: tuple[float, float, float] = GRAVITY

    @abstractmethod
    def startup(self, world_ir: dict[str, Any]) -> None:
        """Build the scene of a checked world (world_schema.world_spec)."""

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        """Replace the whole scene: how an engine is edited whose capabilities say rebuild_on_pause. The others take
        each edit in place."""
        raise ValueError(f"{self.backend_name} is edited in place")

    @abstractmethod
    def step(self, dt: float) -> None:
        """Advance the physics by exactly one step."""

    @abstractmethod
    def reset(self) -> None:
        """Everything back where the world placed it, at rest, with no command held."""

    @abstractmethod
    def shutdown(self) -> None: ...

    @abstractmethod
    def export_state(self, t_ns: int) -> SceneState:
        """The scene now, for a renderer that keeps its own (RenderEngine.needs_render_state)."""

    @abstractmethod
    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> FrameState:
        """Robot `ns`'s frame (None: its base) in the world now: its pose, the velocity of its origin and, when asked,
        that origin's acceleration (without gravity: 0 at rest)."""

    @abstractmethod
    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        """Positions and velocities of robot `ns`'s `joints`, in that order."""

    @abstractmethod
    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        """What robot `ns`'s actuator is told, held until it is told again: base_twist ((vx, vy, vz), (wx, wy, wz)) in
        the base's frame, a joint actuator {joint: value} (the joints not named keep what they were told)."""

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        """Ranges (m; inf: nothing within range_max) along `lidar`'s next scan from robot `ns`'s lidar `name`, or None
        when this engine cannot cast rays. `rng` draws the scan's angular noise."""
        return None


class CannotDraw(Exception):
    """The machine has nothing the engine could draw with (no OpenGL, say): no fault of the world's, which goes on."""


class RenderEngine(ABC):
    """Draws the scene: the views and the robots' cameras. Where the machine cannot, that raises CannotDraw."""

    render_backend_name: str = "unknown"
    needs_render_state: bool = False  # it keeps a scene of its own: apply_state comes before each render

    @abstractmethod
    def apply_state(self, state: SceneState) -> None:
        """Bring the scene it draws to the physics' `state`."""

    @abstractmethod
    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        """One frame of a view (world_schema.view_spec); None: what it follows is not there."""

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        """Robot `ns`'s camera or depth `name` (its robot.yaml `entry`) as it sees the scene now. By default a camera is
        a view along its frame's +x, and there is no depth."""
        if entry["kind"] != "camera":
            return None
        m = robot_schema.camera_model(entry)
        w, h = int(m["width"]), int(m["height"])
        frame = self.render_view(camera_view_spec(ns, entry), w, h, t_ns)
        return None if frame is None else SensorFrame("camera", frame.rgb, t_ns)


class SimBackend(PhysicsEngine, RenderEngine, ABC):
    """One engine that steps the scene and draws it. A picture or a scan is taken in two parts: `freeze`, on the thread
    that steps, and what is drawn and scanned after `thaw`, on the one that draws (core/renderer.py)."""

    render_backend_name = "unknown"
    draws_beside = False  # the second part may be done on another thread, while the physics steps on

    def freeze(self, t_ns: int) -> Any:
        """The scene as it is now, for `thaw`."""
        return self.export_state(t_ns) if self.needs_render_state else None

    def thaw(self, frozen: Any) -> None:
        """What RenderEngine draws and `lidar_ranges` scans from here on is the scene as it was frozen."""
        if frozen is not None:
            self.apply_state(frozen)
