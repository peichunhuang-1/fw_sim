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
from ...common import parse_vec3
from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    RobotState,
    SceneState,
    SimBackend,
    ViewFrame,
)
from ..base import flatten_objects, rgba_from_spec


@dataclass
class _MockRobot:
    ns: str
    robot: dict[str, Any]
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

    def built_names(self) -> tuple[list[str], list[str], list[str]]:
        sensors = sorted(n for n, e in self.robot["sensors"].items() if e["kind"] != "custom")
        actuators = sorted(n for n, e in self.robot["actuators"].items() if e["kind"] != "custom")
        truth = list(self.robot["truth"])
        return sensors, actuators, truth

    def describe(self) -> dict[str, Any]:
        sensors, actuators, truth = self.built_names()
        return protocol.describe_instance(self.ns, self.robot, sensors, actuators, truth)

    def summary(self) -> dict[str, Any]:
        sensors, actuators, truth = self.built_names()
        r = self.robot
        return {
            "ns": self.ns,
            "robot": r["name"],
            "path": r["path"],
            "prim": f"/Mock/{self.ns}",
            "position": list(self.init_pos),
            "yaw": self.init_yaw_deg,
            "built": {"sensors": sensors, "actuators": actuators, "truth": truth},
            "topics": protocol.instance_topics(self.ns, r),
            "cameras": {
                n: {
                    "kind": e["kind"],
                    "width": int(e.get("width", 640)),
                    "height": int(e.get("height", 480)),
                    "rate": e.get("rate"),
                    **({"frame": e["frame"]} if e.get("frame") else {}),
                    **({"fov": e["fov"]} if e.get("fov") is not None else {}),
                }
                for n, e in sorted(r["sensors"].items())
                if n in sensors and e["kind"] in ("camera", "depth")
            },
            "declared": {
                "sensors": sorted(r["sensors"]),
                "actuators": sorted(r["actuators"]),
                "truth": list(r["truth"]),
            },
        }


class MockBackend(SimBackend):
    """Pure-Python kinematic physics & synthetic top-down RGB renderer."""

    backend_name = "mock"
    render_backend_name = "mock"

    def __init__(self) -> None:
        self._objects: dict[str, dict[str, Any]] = {}
        self._robots: dict[str, _MockRobot] = {}
        self._render_state: SceneState | None = None

    def capabilities(self) -> BackendCapabilities:
        return BackendCapabilities(
            lockstep=True,
            hot_edit_pose=True,
            hot_edit_topology="in_place",
            views_stream=("mjpeg_http",),
            model_formats=(".urdf", ".usd", ".usda", ".usdc", ".xml"),
            sensors=("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar"),
            particles=False,
        )

    def startup(self, world_ir: dict[str, Any]) -> None:
        self._objects.clear()
        self._robots.clear()
        for name, obj in (world_ir.get("objects") or {}).items():
            self.upsert_object(name, obj)
        for ns, r in (world_ir.get("robots") or {}).items():
            self.add_instance(r["robot_yaml"], ns=ns, position=r.get("position"), yaw=float(r.get("yaw", 0.0)))

    def step(self, dt: float) -> None:
        for r in self._robots.values():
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
        for r in self._robots.values():
            r.reset()

    def shutdown(self) -> None:
        self._objects.clear()
        self._robots.clear()
        self._render_state = None

    def export_state(self, t_ns: int) -> SceneState:
        obj_poses = {name: BodyPose(position=list(o["position"])) for name, o in self._objects.items()}
        robot_states: dict[str, RobotState] = {}
        for ns, r in self._robots.items():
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

    def apply_state(self, state: SceneState) -> None:
        self._render_state = state

    def objects_spec(self) -> dict[str, Any]:
        return {name: dict(o) for name, o in self._objects.items()}

    def instances_describe(self) -> list[dict[str, Any]]:
        return [self._robots[ns].describe() for ns in sorted(self._robots)]

    def instances_summary(self) -> list[dict[str, Any]]:
        return [self._robots[ns].summary() for ns in sorted(self._robots)]

    def namespaces(self) -> set[str]:
        return set(self._robots)

    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        if not protocol.NAME.match(name):
            raise ValueError(f"object name '{name}': {protocol.NAME_RULE}")
        if not any(k in spec for k in ("box", "cylinder", "sphere", "plane", "file", "group")):
            spec = {**spec, "box": [1.0, 1.0, 1.0]}
        entry = protocol.object_spec(name, spec)
        self._objects[name] = entry
        return {"path": f"/Mock/objects/{name}", "object": entry}

    def update_object_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        if name not in self._objects:
            raise ValueError(f"no object {name!r}")
        self._objects[name]["position"] = parse_vec3(position, f"objects.{name}.position")
        if yaw is not None:
            self._objects[name]["yaw"] = float(yaw)
        if rotation is not None:
            self._objects[name]["rotation"] = parse_vec3(rotation, f"objects.{name}.rotation")
        return {"object": dict(self._objects[name])}

    def remove_object(self, name: str) -> None:
        if name not in self._objects:
            raise ValueError(f"no object {name!r}")
        del self._objects[name]

    def add_instance(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: list[float] | None = None,
        yaw: float = 0.0,
    ) -> dict[str, Any]:
        robot = protocol.load_robot(robot_yaml)
        ns = ns or protocol.next_ns(self.namespaces())
        if not protocol.NAME.match(ns):
            raise ValueError(f"instance name '{ns}': {protocol.ROBOT_NAME_RULE}")
        if ns in self._robots:
            raise ValueError(f"instance {ns!r} is already in the world")
        pos = [float(x) for x in position] if position is not None else [0.0, float(len(self._robots)), 0.0]
        joints: dict[str, float] = {}
        for entry in (*robot["sensors"].values(), *robot["actuators"].values()):
            for j in entry.get("joints") or []:
                joints[j] = 0.0
        inst = _MockRobot(
            ns=ns,
            robot=robot,
            init_pos=list(pos),
            init_yaw_deg=float(yaw),
            pos=list(pos),
            yaw_rad=math.radians(float(yaw)),
            joint_pos=dict(joints),
            joint_vel=dict(joints),
        )
        self._robots[ns] = inst
        return inst.summary()

    def remove_instance(self, ns: str) -> None:
        if ns not in self._robots:
            raise ValueError(f"no instance {ns!r}")
        del self._robots[ns]

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        self.startup(world_ir)

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        r = self._robots.get(ns)
        if r is None:
            raise ValueError(f"no instance {ns!r}")
        entry = r.robot["actuators"].get(actuator)
        if entry is None:
            raise ValueError(f"{ns}: unknown actuator {actuator!r}")
        if entry["kind"] == "base_twist":
            lin, ang = payload
            r.linear_vel = [float(lin[0]), float(lin[1]), float(lin[2])]
            r.angular_vel = [float(ang[0]), float(ang[1]), float(ang[2])]
        elif entry["kind"] == "joint_velocity":
            for j, v in payload.items():
                if j in r.joint_vel:
                    r.joint_vel[j] = float(v)

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._robots.get(ns)
        if r is None:
            return None
        return np.array(r.pos, dtype=float), km.yaw_quat(r.yaw_rad)

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame:
        """Render a crisp top-down synthetic 2D map (1 m grid, cyan boxes, orange robots)."""
        img = np.full((height, width, 3), (24, 28, 36), dtype=np.uint8)
        cx, cy = width // 2, height // 2
        ppm = max(12.0, min(width, height) / 12.0)  # pixels per metre (~12 m view span)

        # 1 m grid lines
        step = max(1, round(ppm))
        for x in range(cx % step, width, step):
            img[:, x] = (40, 46, 58)
        for y in range(cy % step, height, step):
            img[y, :] = (40, 46, 58)
        # Origin axes (x red, y green)
        img[max(0, cy - 1) : min(height, cy + 1), cx : min(width, cx + step)] = (210, 70, 70)
        img[max(0, cy - step) : cy, max(0, cx - 1) : min(width, cx + 1)] = (70, 200, 90)

        def to_px(wx: float, wy: float) -> tuple[int, int]:
            return round(cx + wx * ppm), round(cy - wy * ppm)

        # Draw scene objects (boxes, cylinders, spheres, planes, files, flattened groups)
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

        # Draw robots
        robots = self._render_state.robots if self._render_state else {}
        for ns, r in self._robots.items():
            pos = robots[ns].root_pose.position if ns in robots else r.pos
            px, py = to_px(pos[0], pos[1])
            rad = max(5, round(0.25 * ppm))
            img[max(0, py - rad) : min(height, py + rad), max(0, px - rad) : min(width, px + rad)] = (240, 145, 50)

        return ViewFrame(rgb=img, t_ns=t_ns)
