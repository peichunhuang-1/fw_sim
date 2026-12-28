"""MockBackend: robots that go where they are told and a map drawn from above, in numpy alone. It starts in
milliseconds and needs no simulator: the extension, the protocol and the views are tested on it.

It reads no model. Every link of a robot is at its base, a joint is where its commands took it, and nothing collides or
falls: an object moves when it is moved (update_object_pose), and a door when its joint is (set_object_joint).
"""

from __future__ import annotations

import math
import os
from collections.abc import Sequence
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import robot_schema
from ...core.bodies import Body, Pose, assemble, flatten_objects, joints, placed_parts, poses, rgba_from_spec
from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    RobotState,
    SceneState,
    SensorFrame,
    ViewFrame,
)
from ...core.scene import Instance
from ..base import BuiltJoint, SceneBackedSimBackend

CAPABILITIES = BackendCapabilities(
    hot_edit_topology="in_place",
    views_stream=("mjpeg_http",),
    model_formats=(".urdf", ".usd", ".usda", ".usdc", ".xml"),
    asset_model_key="mock",
    keeps_colors="n/a (nothing is drawn: boxes stand in)",
    collision_approx="its bounding box",
)


class _Robot:
    def __init__(self, inst: Instance) -> None:
        self.inst = inst
        entries = (*inst.robot["sensors"].values(), *inst.robot["actuators"].values())
        self.joints = {j for e in entries for j in e.get("joints") or []}
        self.reset()

    def reset(self) -> None:
        self.p = np.array(self.inst.position, dtype=float)
        self.yaw = math.radians(self.inst.yaw)
        self.v = np.zeros(3)  # in the base's frame, as its commands
        self.w = np.zeros(3)
        self.joint_pos = dict.fromkeys(self.joints, 0.0)
        self.joint_vel = dict.fromkeys(self.joints, 0.0)
        self.joint_target: dict[str, float] = {}

    def frame(self) -> km.FrameState:
        q = km.yaw_quat(self.yaw)
        v, w = km.rotate(q, self.v), np.array([0.0, 0.0, self.w[2]])
        return km.FrameState(*(x.tolist() for x in (self.p, q, v, w, km.cross(w, v))))

    def step(self, dt: float) -> None:
        self.p += km.rotate(km.yaw_quat(self.yaw), self.v) * dt
        self.yaw += self.w[2] * dt
        for j, target in self.joint_target.items():  # there at the end of the step
            self.joint_vel[j] = (target - self.joint_pos[j]) / dt
        for j, v in self.joint_vel.items():
            self.joint_pos[j] += v * dt


class MockBackend(SceneBackedSimBackend):
    backend_name = "mock"
    render_backend_name = "mock"
    prim_root = "/Mock"
    needs_render_state = True

    def __init__(self) -> None:
        super().__init__()
        self._robots: dict[str, _Robot] = {}
        self._joints_at: dict[str, float] = {}
        self._bodies_at: dict[str, Pose] = {}
        self._objects_at: dict[str, BodyPose] = {}

    def capabilities(self) -> BackendCapabilities:
        return CAPABILITIES

    def _build_scene(self) -> None:
        """The robots that stay are where they were: an edit in place."""
        for _, o in flatten_objects(self.objects):
            if "file" in o and not os.path.isfile(o["file"]):
                raise FileNotFoundError(f"asset file not found: {o['file']}")
        old = self._robots
        self._robots = {}
        for ns, inst in self.instances.items():
            was = old.get(ns)
            self._robots[ns] = was if was is not None and was.inst == inst else _Robot(inst)
        own = joints(assemble(self.objects))  # those of world.yaml: it reads no model files
        self._object_joints = {name: BuiltJoint(name, j.kind, j.range, j.start) for name, j in own.items()}
        self._joints_to_start()
        self._moved()

    def _place_bodies(self, roots: list[Body]) -> None:
        """Nothing to do: _moved goes by the record."""

    def _joint_position(self, at: str) -> float:
        return self._joints_at[at]

    def _put_joint(self, at: str, position: float) -> None:
        self._joints_at[at] = position

    def _moved(self) -> None:
        roots = assemble(self.objects)
        self._bodies_at, where = poses(roots, self._joints_at), placed_parts(roots, self._joints_at)
        self._objects_at = {name: BodyPose(p.tolist(), q.tolist()) for name, (p, q) in where.items()}

    def _has_link(self, ns: str, name: str) -> bool:
        return True

    def _has_joint(self, ns: str, name: str) -> bool:
        return True

    def step(self, dt: float) -> None:
        for r in self._robots.values():
            r.step(dt)

    def reset(self) -> None:
        self._held.clear()
        self._joints_to_start()
        self._moved()
        for r in self._robots.values():
            r.reset()

    def shutdown(self) -> None:
        self._robots.clear()

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        super().set_command(ns, actuator, payload)
        r, kind = self._robots[ns], self.instance(ns).actuator(actuator)["kind"]
        if kind == "base_twist":
            r.v, r.w = np.array(payload[0], dtype=float), np.array(payload[1], dtype=float)
        elif kind == "joint_velocity":
            r.joint_vel.update(payload)
        elif kind == "joint_position":
            r.joint_target.update(payload)

    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> km.FrameState:
        return self._robots[ns].frame()

    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        r = self._robots[ns]
        return [r.joint_pos[j] for j in joints], [r.joint_vel[j] for j in joints]

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._robots.get(ns)
        return None if r is None else (r.p.copy(), km.yaw_quat(r.yaw))

    def _body_pose(self, name: str) -> Pose:
        return self._bodies_at[name]

    def export_state(self, t_ns: int) -> SceneState:
        robots: dict[str, RobotState] = {}
        for ns, r in self._robots.items():
            s = r.frame()
            robots[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose([*s.p], [*s.q]),
                linear_vel=[*s.v],
                angular_vel=[*s.w],
                joint_positions=dict(r.joint_pos),
                joint_velocities=dict(r.joint_vel),
            )
        return SceneState(t_ns, dict(self._objects_at), robots, joints=self.joint_positions())

    # -- pictures and rays -------------------------------------------------------------------------
    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        """camera: the top-down map; depth: a wall 5 m ahead everywhere (the pipeline, not the picture, is tested)."""
        if entry["kind"] == "depth":
            m = robot_schema.camera_model(entry)
            w, h = int(m["width"]), int(m["height"])
            return SensorFrame("depth", np.full((h, w), 5.0, dtype=np.float32), t_ns)
        return super().render_sensor(ns, name, entry, t_ns)

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        """Nothing within range, along the rays the lidar casts next."""
        r = self._robots[ns]
        _, dirs = lidar.world_rays(r.p, km.yaw_quat(r.yaw), rng)
        return np.full(len(dirs), np.inf, dtype=np.float32)

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        """The map from above, wherever the view looks from: a 1 m grid, the objects' boxes, the robots in orange."""
        if self.frame_of(view_spec) is None:
            return None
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

        state = self._render_state
        for name, obj in flatten_objects(self.objects):
            x, y = obj["position"][:2]
            if state is not None and name in state.objects:
                x, y = state.objects[name].position[:2]
            r, g, b, _ = rgba_from_spec(obj)
            sx, sy = _footprint(obj)
            x0, y1 = to_px(x - sx / 2, y - sy / 2)
            x1, y0 = to_px(x + sx / 2, y + sy / 2)
            img[max(0, y0) : min(height, y1), max(0, x0) : min(width, x1)] = (int(r * 255), int(g * 255), int(b * 255))

        rad = max(5, round(0.25 * ppm))
        for robot in state.robots.values() if state is not None else ():
            px, py = to_px(robot.root_pose.position[0], robot.root_pose.position[1])
            img[max(0, py - rad) : min(height, py + rad), max(0, px - rad) : min(width, px + rad)] = (240, 145, 50)
        return ViewFrame(rgb=img, t_ns=t_ns)


def _footprint(obj: dict[str, Any]) -> tuple[float, float]:
    """An object's size along x and y (m), not turned; 0.6 m for a file, which is not read."""
    sx, sy, sz = obj.get("scale", (1.0, 1.0, 1.0))
    if "box" in obj:
        return obj["box"][0] * sx, obj["box"][1] * sy
    if "cylinder" in obj:
        d = obj["cylinder"]["radius"] * 2.0 * max(sx, sy)
        return d, d
    if "sphere" in obj:
        d = obj["sphere"]["radius"] * 2.0 * max(sx, sy, sz)
        return d, d
    if "plane" in obj:
        return obj["plane"][0] * sx, obj["plane"][1] * sy
    return 0.6 * sx, 0.6 * sy
