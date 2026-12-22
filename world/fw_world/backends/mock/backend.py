"""MockBackend: pure-Python + NumPy kinematic SimBackend (no GPU, no Docker, <100 ms startup).

Implements both `PhysicsEngine` and `RenderEngine` via `SceneState`, enabling fast headless
verification of the entire extension <-> protocol v2 <-> viewer streaming pipeline.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import protocol
from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    RobotState,
    SceneState,
    SensorFrame,
    ViewFrame,
)
from ..base import SceneBackedSimBackend, flatten_objects, rgba_from_spec

MOCK_CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="in_place",
    views_stream=("mjpeg_http",),
    model_formats=(".urdf", ".usd", ".usda", ".usdc", ".xml"),
    sensors=("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar"),
    particles=False,
    asset_model_key="mock",
    keeps_colors="n/a (nothing is drawn: boxes stand in)",
    collision_approx="its bounding box",
)


@dataclass
class _MockRobotState:
    init_pos: list[float]
    init_yaw_deg: float
    pos: list[float]
    yaw_rad: float
    linear_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    angular_vel: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0])
    joint_pos: dict[str, float] = field(default_factory=dict)
    joint_vel: dict[str, float] = field(default_factory=dict)

    def reset(self) -> None:
        self.pos = list(self.init_pos)
        self.yaw_rad = math.radians(self.init_yaw_deg)
        self.linear_vel = [0.0, 0.0, 0.0]
        self.angular_vel = [0.0, 0.0, 0.0]
        for j in self.joint_pos:
            self.joint_pos[j] = 0.0
            self.joint_vel[j] = 0.0


class MockBackend(SceneBackedSimBackend):
    """Pure-Python kinematic physics & synthetic top-down RGB renderer."""

    backend_name = "mock"
    render_backend_name = "mock"
    needs_render_state = True

    def __init__(self) -> None:
        super().__init__()
        self._kin: dict[str, _MockRobotState] = {}

    def capabilities(self) -> BackendCapabilities:
        return MOCK_CAPABILITIES

    def _prim_prefix(self) -> str:
        return "/Mock"

    def _make_kin_state(self, meta: dict[str, Any]) -> _MockRobotState:
        robot = meta["robot"]
        joints: dict[str, float] = {}
        for entry in (*robot["sensors"].values(), *robot["actuators"].values()):
            for j in entry.get("joints") or []:
                joints[j] = 0.0
        pos = list(meta["position"])
        yaw = float(meta["yaw"])
        return _MockRobotState(
            init_pos=list(pos),
            init_yaw_deg=yaw,
            pos=pos,
            yaw_rad=math.radians(yaw),
            joint_pos=dict(joints),
            joint_vel=dict(joints),
        )

    def _build_scene(self) -> None:
        # Synchronize kinematic states with `_robots_meta`, preserving existing robots on topology edits.
        for ns in list(self._kin):
            if ns not in self._robots_meta:
                del self._kin[ns]
        for ns, meta in self._robots_meta.items():
            if ns not in self._kin:
                self._kin[ns] = self._make_kin_state(meta)

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        self._kin.clear()
        super().reload_world(world_ir)

    def startup(self, world_ir: dict[str, Any]) -> None:
        self._kin.clear()
        super().startup(world_ir)

    def _move_object_in_place(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> None:
        return  # `_objects` is already updated by SceneBackedSimBackend.update_object_pose

    def step(self, dt: float) -> None:
        for r in self._kin.values():
            vx, vy, vz = r.linear_vel
            _, _, wz = r.angular_vel
            cy, sy = math.cos(r.yaw_rad), math.sin(r.yaw_rad)
            r.pos[0] += (cy * vx - sy * vy) * dt
            r.pos[1] += (sy * vx + cy * vy) * dt
            r.pos[2] += vz * dt
            r.yaw_rad += wz * dt
            for j, vel in r.joint_vel.items():
                r.joint_pos[j] = r.joint_pos.get(j, 0.0) + vel * dt

    def reset(self) -> None:
        self._held_cmds.clear()
        for r in self._kin.values():
            r.reset()

    def shutdown(self) -> None:
        self._objects.clear()
        self._robots_meta.clear()
        self._kin.clear()
        self._held_cmds.clear()
        self._render_state = None

    def export_state(self, t_ns: int) -> SceneState:
        obj_poses = {name: BodyPose(position=list(o["position"])) for name, o in self._objects.items()}
        robot_states: dict[str, RobotState] = {}
        for ns, r in self._kin.items():
            q = km.yaw_quat(r.yaw_rad).tolist()
            robot_states[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose(position=list(r.pos), orientation=q),
                linear_vel=list(r.linear_vel),
                angular_vel=list(r.angular_vel),
                joint_positions=dict(r.joint_pos),
                joint_velocities=dict(r.joint_vel),
            )
        return SceneState(t_ns=t_ns, objects=obj_poses, robots=robot_states)

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        super().set_command(ns, actuator, payload)
        r = self._kin[ns]
        entry = self._robots_meta[ns]["robot"]["actuators"][actuator]
        if entry["kind"] == "base_twist":
            lin, ang = payload
            r.linear_vel = [float(lin[0]), float(lin[1]), float(lin[2])]
            r.angular_vel = [float(ang[0]), float(ang[1]), float(ang[2])]
        elif entry["kind"] == "joint_velocity":
            for j, v in payload.items():
                if j in r.joint_vel:
                    r.joint_vel[j] = float(v)

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._kin.get(ns)
        if r is None:
            return None
        return np.array(r.pos, dtype=float), km.yaw_quat(r.yaw_rad)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        """camera: the top-down map; depth: a wall 5 m ahead everywhere (the pipeline, not the picture, is tested)."""
        if entry["kind"] == "depth":
            m = protocol.camera_model(entry)
            w, h = int(m["width"]), int(m["height"])
            return SensorFrame("depth", np.full((h, w), 5.0, dtype=np.float32), t_ns)
        return super().render_sensor(ns, name, entry, t_ns)

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: Any = None) -> np.ndarray | None:
        """Nothing within range: an empty world for the lidar (advances rolling patterns deterministically)."""
        if ns not in self._kin:
            return None
        if hasattr(lidar, "next_cpu_rays"):
            _, dirs = lidar.next_cpu_rays(rng)
            pose = self.link_pose(ns)
            if pose is not None:
                lidar.last_frame_q = pose[1]
            return np.full(len(dirs), np.inf, dtype=np.float32)
        return np.full(lidar.n, np.inf, dtype=np.float32)

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame:
        """Render a crisp top-down synthetic 2D map (1 m grid, cyan boxes, orange robots)."""
        img = np.full((height, width, 3), (24, 28, 36), dtype=np.uint8)
        cx, cy = width // 2, height // 2
        ppm = max(12.0, min(width, height) / 12.0)  # pixels per metre (~12 m view span)

        step = max(1, round(ppm))
        for x in range(cx % step, width, step):
            img[:, x] = (40, 46, 58)
        for y in range(cy % step, height, step):
            img[y, :] = (40, 46, 58)
        img[max(0, cy - 1) : min(height, cy + 1), cx : min(width, cx + step)] = (210, 70, 70)
        img[max(0, cy - step) : cy, max(0, cx - 1) : min(width, cx + 1)] = (70, 200, 90)

        def to_px(wx: float, wy: float) -> tuple[int, int]:
            return round(cx + wx * ppm), round(cy - wy * ppm)

        for name, obj in flatten_objects(self._objects):
            pos = (
                self._render_state.objects[name].position
                if (self._render_state and name in self._render_state.objects)
                else obj["position"]
            )
            rgba = rgba_from_spec(obj, default=(0.255, 0.647, 0.824, 1.0))
            col = (int(rgba[0] * 255), int(rgba[1] * 255), int(rgba[2] * 255))
            scale = obj.get("scale", [1.0, 1.0, 1.0])
            if "box" in obj:
                sx, sy = obj["box"][0] * scale[0], obj["box"][1] * scale[1]
            elif "cylinder" in obj:
                sx = sy = obj["cylinder"]["radius"] * 2.0 * max(scale[0], scale[1])
            elif "sphere" in obj:
                sx = sy = obj["sphere"]["radius"] * 2.0 * max(scale)
            elif "plane" in obj:
                sx, sy = obj["plane"][0] * scale[0], obj["plane"][1] * scale[1]
            else:
                sx, sy = 0.6 * scale[0], 0.6 * scale[1]
            x0, y1 = to_px(pos[0] - sx / 2, pos[1] - sy / 2)
            x1, y0 = to_px(pos[0] + sx / 2, pos[1] + sy / 2)
            img[max(0, y0) : min(height, y1), max(0, x0) : min(width, x1)] = col

        robots = self._render_state.robots if self._render_state else {}
        for ns, r in self._kin.items():
            pos = robots[ns].root_pose.position if ns in robots else r.pos
            px, py = to_px(pos[0], pos[1])
            rad = max(5, round(0.25 * ppm))
            img[max(0, py - rad) : min(height, py + rad), max(0, px - rad) : min(width, px + rad)] = (240, 145, 50)

        return ViewFrame(rgb=img, t_ns=t_ns)
