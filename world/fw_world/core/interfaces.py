"""Core backend interfaces separating Physics (dynamics/particles) from Rendering.

Following the architectural split validated across Omniverse/Fabric/Hydra, Newton, Genesis, and MetaSim:
- `PhysicsEngine` owns state evolution (`step`, `reset`, actuators, proprioceptive state, `export_state`).
- `RenderEngine` is a read-only consumer of `SceneState` (`apply_state`, camera/view/lidar rendering).
- `SimBackend` combines both for single-engine runs (zero-copy when physics and rendering share one engine),
  while keeping the boundary clean for future cross-engine Hybrid mode (e.g. MuJoCo physics + Isaac/Genesis render).
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

TopologyEditMode = Literal["in_place", "rebuild_on_pause", "restart_required"]
StreamTransport = Literal["rtsp_h264", "h264_http", "mjpeg_http"]


@dataclass(frozen=True)
class BackendCapabilities:
    """Feature matrix advertised to the extension via Control Protocol v2."""

    lockstep: bool = True
    hot_edit_pose: bool = True
    hot_edit_topology: TopologyEditMode = "in_place"
    views_stream: tuple[StreamTransport, ...] = ("mjpeg_http",)
    model_formats: tuple[str, ...] = (".urdf",)
    sensors: tuple[str, ...] = ("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar")
    particles: bool = False
    # what becomes of an asset's model (fw-sim spec backends; spec/backends.md): the asset.yaml model key it loads,
    # the mesh files it reads, whether colours and textures survive, how it makes collision shapes
    asset_model_key: str = "default"
    mesh_formats: tuple[str, ...] = ()
    keeps_colors: str = "yes"
    keeps_textures: str = "no"
    collision_approx: str = ""

    def assets_dict(self) -> dict[str, Any]:
        return {
            "asset_model_key": self.asset_model_key,
            "model_formats": list(self.model_formats),
            "mesh_formats": list(self.mesh_formats),
            "keeps_colors": self.keeps_colors,
            "keeps_textures": self.keeps_textures,
            "collision_approx": self.collision_approx,
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "lockstep": self.lockstep,
            "hot_edit_pose": self.hot_edit_pose,
            "hot_edit_topology": self.hot_edit_topology,
            "views_stream": list(self.views_stream),
            "model_formats": list(self.model_formats),
            "sensors": list(self.sensors),
            "particles": self.particles,
        }


@dataclass
class BodyPose:
    """World-frame rigid-body pose (position xyz in m, orientation quaternion xyzw)."""

    position: list[float]
    orientation: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 1.0])


@dataclass
class RobotState:
    """Kinematic/dynamic snapshot of one robot instance."""

    ns: str
    root_pose: BodyPose
    linear_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    angular_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    joint_positions: dict[str, float] = field(default_factory=dict)
    joint_velocities: dict[str, float] = field(default_factory=dict)
    link_poses: dict[str, BodyPose] = field(default_factory=dict)


@dataclass
class SceneState:
    """Standardized state bus snapshot transferred from PhysicsEngine to RenderEngine.

    Optional `particles` and `deformables` buffers reserve zero-refactor hooks for future
    multi-physics solvers (Genesis MPM/SPH/FEM, Newton Implicit MPM).
    """

    t_ns: int
    objects: dict[str, BodyPose] = field(default_factory=dict)
    robots: dict[str, RobotState] = field(default_factory=dict)
    particles: dict[str, np.ndarray] = field(default_factory=dict)
    deformables: dict[str, np.ndarray] = field(default_factory=dict)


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


class PhysicsEngine(ABC):
    """Abstract physics engine interface (rigid bodies, articulations, and optional particles)."""

    backend_name: str = "unknown"

    @abstractmethod
    def capabilities(self) -> BackendCapabilities:
        """Return this engine's Control Protocol v2 capability matrix."""

    @abstractmethod
    def startup(self, world_ir: dict[str, Any]) -> None:
        """Build the initial physics scene from a validated WorldIR dict."""

    @abstractmethod
    def step(self, dt: float) -> None:
        """Advance physics by exactly one step of `dt` seconds."""

    @abstractmethod
    def reset(self) -> None:
        """Restore all bodies/robots to their initial poses and clear held velocities/commands."""

    @abstractmethod
    def shutdown(self) -> None:
        """Release all backend resources cleanly."""

    @abstractmethod
    def export_state(self, t_ns: int) -> SceneState:
        """Export current object/robot poses (and optional particle buffers) for rendering or co-sim."""

    @abstractmethod
    def objects_spec(self) -> dict[str, Any]:
        """Return currently placed static/dynamic objects in world.yaml format."""

    @abstractmethod
    def instances_describe(self) -> list[dict[str, Any]]:
        """Return protocol.describe_instance() dicts for /fw_sim/world."""

    @abstractmethod
    def instances_summary(self) -> list[dict[str, Any]]:
        """Return extension-facing instance summary dicts."""

    @abstractmethod
    def namespaces(self) -> set[str]:
        """Return active robot instance namespaces."""

    @abstractmethod
    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        """Add or replace a scene object while paused."""

    @abstractmethod
    def update_object_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        """Fast pose-only update of an existing scene object while paused."""

    @abstractmethod
    def remove_object(self, name: str) -> None:
        """Remove a scene object while paused."""

    @abstractmethod
    def add_instance(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: list[float] | None = None,
        yaw: float = 0.0,
    ) -> dict[str, Any]:
        """Place a robot instance from its robot.yaml while paused; return its summary."""

    @abstractmethod
    def remove_instance(self, ns: str) -> None:
        """Remove a robot instance while paused."""

    @abstractmethod
    def reload_world(self, world_ir: dict[str, Any]) -> None:
        """Rebuild the scene from a full WorldIR while paused (required by rebuild_on_pause engines)."""

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        """Optional direct actuator injection (used by tests and non-ROS integrations)."""
        raise NotImplementedError(f"{self.backend_name} does not support direct set_command()")

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        """Return (position, quat_xyzw) of a robot link in world coordinates, or None."""
        return None

    def sensor_entries(self, ns: str) -> dict[str, dict[str, Any]]:
        """robot.yaml's sensor entries (name -> entry) of instance `ns`, or {} when it is not placed."""
        return {}

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: Any = None) -> np.ndarray | None:
        """Ranges (m; inf: nothing within range_max) along `lidar`'s current scan rays (its frame) from robot
        `ns`'s lidar `name` at the current physics state, or None when this engine cannot cast them."""
        return None


class RenderEngine(ABC):
    """Abstract rendering interface consuming `SceneState` (cameras, spectator views)."""

    render_backend_name: str = "unknown"
    needs_render_state: bool = False

    @abstractmethod
    def apply_state(self, state: SceneState) -> None:
        """Synchronize visual scene transforms from a PhysicsEngine `SceneState` snapshot."""

    @abstractmethod
    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        """Render one RGB frame (HxWx3 uint8) for a spectator view or robot camera."""

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        """Render robot `ns`'s camera or depth `name` (its robot.yaml `entry`) as it sees the scene now.

        Default: a camera through `render_view` along its frame's +x; depth is not supported (None)."""
        from .. import protocol
        from .sensor_math import camera_view_spec

        if entry["kind"] != "camera":
            return None
        m = protocol.camera_model(entry)
        w, h = int(m["width"]), int(m["height"])
        frame = self.render_view(camera_view_spec(ns, entry), w, h, t_ns)
        return None if frame is None else SensorFrame("camera", frame.rgb, t_ns)


class SimBackend(PhysicsEngine, RenderEngine, ABC):
    """Composite single-engine backend implementing both PhysicsEngine and RenderEngine."""
