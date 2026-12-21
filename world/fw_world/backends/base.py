"""Shared base implementation for scene-backed simulators (Genesis, MuJoCo).

Centralizes world_ir bookkeeping, robot.yaml loading/summaries, quaternion convention helpers
(wxyz <-> xyzw), and object/robot mutation validation so GenesisBackend and MuJoCoBackend share
identical API semantics, error messages, and code style.
"""

from __future__ import annotations

import copy
import ctypes.util
import math
import os
import sys
from abc import abstractmethod
from typing import Any

from .. import protocol
from ..common import parse_vec3
from ..core.interfaces import SceneState, SimBackend


def configure_headless_gl(env_var: str) -> str | None:
    """Configure an offscreen OpenGL env var (`MUJOCO_GL` or `PYOPENGL_PLATFORM`) on headless Linux.

    On Linux without `DISPLAY`/`WAYLAND_DISPLAY` (SSH, Remote VS Code, containers), default X11/GLFW
    or pyglet contexts fail. Prefer `egl` when `libEGL` is available, falling back to `osmesa` when
    `libOSMesa` is available. Always respects any explicit value already set in `os.environ`.
    """
    existing = os.environ.get(env_var, "").strip()
    if existing:
        return existing
    if not sys.platform.startswith("linux"):
        return None
    if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
        return None
    if ctypes.util.find_library("EGL"):
        choice = "egl"
    elif ctypes.util.find_library("OSMesa"):
        choice = "osmesa"
    else:
        choice = "egl"
    os.environ[env_var] = choice
    return choice


def quat_wxyz_to_xyzw(q: Any) -> list[float]:
    """Convert (w, x, y, z) quaternion (Genesis / MuJoCo) to fw_sim (x, y, z, w)."""
    return [float(q[1]), float(q[2]), float(q[3]), float(q[0])]


def yaw_deg_to_wxyz(yaw_deg: float) -> list[float]:
    """Convert yaw angle in degrees (about +Z) to (w, x, y, z) unit quaternion."""
    half = math.radians(float(yaw_deg)) * 0.5
    return [math.cos(half), 0.0, 0.0, math.sin(half)]


def quat_mul_wxyz(a: list[float], b: list[float]) -> list[float]:
    """Hamilton product of two (w, x, y, z) quaternions."""
    aw, ax, ay, az = a
    bw, bx, by, bz = b
    return [
        aw * bw - ax * bx - ay * by - az * bz,
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
    ]


def rotate_vec_wxyz(q: list[float], v: list[float]) -> list[float]:
    """Rotate 3D vector `v` by unit (w, x, y, z) quaternion `q`."""
    w, x, y, z = q
    vx, vy, vz = v
    tx = 2.0 * (y * vz - z * vy)
    ty = 2.0 * (z * vx - x * vz)
    tz = 2.0 * (x * vy - y * vx)
    return [
        vx + w * tx + (y * tz - z * ty),
        vy + w * ty + (z * tx - x * tz),
        vz + w * tz + (x * ty - y * tx),
    ]


def quat_wxyz_to_matrix(q: Any) -> Any:
    """Convert a unit (w, x, y, z) quaternion to a 3x3 rotation matrix (numpy ndarray)."""
    import numpy as np

    w, x, y, z = (float(c) for c in q)
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
            [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
            [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=float,
    )


def euler_deg_to_wxyz(rotation_deg: list[float] | None = None, yaw_deg: float | None = None) -> list[float]:
    """Convert XYZ Euler angles (degrees) or yaw (degrees) to (w, x, y, z) unit quaternion."""
    if rotation_deg is not None:
        rx, ry, rz = (math.radians(float(a)) * 0.5 for a in rotation_deg)
        qx = [math.cos(rx), math.sin(rx), 0.0, 0.0]
        qy = [math.cos(ry), 0.0, math.sin(ry), 0.0]
        qz = [math.cos(rz), 0.0, 0.0, math.sin(rz)]
        return quat_mul_wxyz(qz, quat_mul_wxyz(qy, qx))
    return yaw_deg_to_wxyz(float(yaw_deg or 0.0))


def rgba_from_spec(
    spec: dict[str, Any],
    default: tuple[float, float, float, float] = (0.30, 0.62, 0.82, 1.0),
) -> list[float]:
    """Extract normalized [r, g, b, a] in [0, 1] from an object spec."""
    col = spec.get("color")
    if not col:
        return list(default)
    if len(col) == 3:
        return [float(col[0]), float(col[1]), float(col[2]), 1.0]
    return [float(col[0]), float(col[1]), float(col[2]), float(col[3])]


def flatten_objects(
    objects: dict[str, dict[str, Any]],
    *,
    parent_prefix: str = "",
    parent_pos: list[float] | None = None,
    parent_quat: list[float] | None = None,
    parent_scale: list[float] | None = None,
) -> list[tuple[str, dict[str, Any]]]:
    """Recursively flatten `group:` objects into world-frame leaf `(full_name, leaf_spec)` entries."""
    p_pos = parent_pos or [0.0, 0.0, 0.0]
    p_quat = parent_quat or [1.0, 0.0, 0.0, 0.0]
    p_scale = parent_scale or [1.0, 1.0, 1.0]
    out: list[tuple[str, dict[str, Any]]] = []
    for name, spec in objects.items():
        full_name = f"{parent_prefix}/{name}" if parent_prefix else name
        local_pos = [
            float(spec["position"][0]) * p_scale[0],
            float(spec["position"][1]) * p_scale[1],
            float(spec["position"][2]) * p_scale[2],
        ]
        rot_pos = rotate_vec_wxyz(p_quat, local_pos)
        world_pos = [p_pos[0] + rot_pos[0], p_pos[1] + rot_pos[1], p_pos[2] + rot_pos[2]]
        local_q = euler_deg_to_wxyz(spec.get("rotation"), spec.get("yaw"))
        world_q = quat_mul_wxyz(p_quat, local_q)
        c_scale = spec.get("scale")
        world_scale = (
            [p_scale[0] * float(c_scale[0]), p_scale[1] * float(c_scale[1]), p_scale[2] * float(c_scale[2])]
            if c_scale
            else list(p_scale)
        )
        if "group" in spec:
            out.extend(
                flatten_objects(
                    spec["group"],
                    parent_prefix=full_name,
                    parent_pos=world_pos,
                    parent_quat=world_q,
                    parent_scale=world_scale,
                )
            )
        else:
            leaf = copy.deepcopy(spec)
            leaf["position"] = world_pos
            leaf["_quat_wxyz"] = world_q
            if world_scale != [1.0, 1.0, 1.0]:
                leaf["scale"] = world_scale
            out.append((full_name, leaf))
    return out


def load_robot_for_backend(robot_yaml: str, model_suffixes: tuple[str, ...]) -> dict[str, Any]:
    """Load robot.yaml, accepting backend-specific model suffixes (e.g. .xml/.mjcf) in addition to URDF/USD."""
    allowed = tuple(dict.fromkeys((*protocol.MODEL_SUFFIXES, *model_suffixes)))
    return protocol.load_robot(robot_yaml, model_suffixes=allowed)


def resolve_view_pose(backend: SimBackend, view_spec: dict[str, Any]) -> tuple[Any, Any, Any] | None:
    """Resolve safe `(eye, target, up)` camera vectors for a fixed or robot-following view spec."""
    from .. import views as view_math

    frame = None
    if view_spec.get("follow"):
        frame = backend.link_pose(view_spec["follow"], view_spec.get("link"))
        if frame is None:
            return None
    eye, target, up, forward = view_math.view_pose(view_spec, frame)
    return view_math.safe_look(eye, target, up, forward)


class SceneBackedSimBackend(SimBackend):
    """Base class for rebuild-on-pause engines (Genesis, MuJoCo) sharing uniform scene bookkeeping."""

    def __init__(self) -> None:
        self._world_ir: dict[str, Any] = {}
        self._objects: dict[str, dict[str, Any]] = {}
        self._robots_meta: dict[str, dict[str, Any]] = {}  # ns -> {robot, position, yaw, built_*}
        self._render_state: SceneState | None = None
        self._held_cmds: dict[str, dict[str, Any]] = {}  # ns -> {actuator_name: payload}

    @abstractmethod
    def _build_scene(self) -> None:
        """Build or rebuild the underlying physics/render scene from _world_ir, _objects, _robots_meta."""

    @abstractmethod
    def _move_object_in_place(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> None:
        """Move an already-built scene object without rebuilding the scene."""

    @abstractmethod
    def _prim_prefix(self) -> str:
        """Short identifier prefix for instance summary `prim` (e.g. '/Genesis' or '/MuJoCo')."""

    def startup(self, world_ir: dict[str, Any]) -> None:
        self._load_ir(world_ir)
        self._build_scene()

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        self._held_cmds.clear()
        self._load_ir(world_ir)
        self._build_scene()

    def _load_ir(self, world_ir: dict[str, Any]) -> None:
        self._world_ir = copy.deepcopy(world_ir)
        self._objects = {}
        self._robots_meta = {}
        caps = self.capabilities()
        for name, obj in (world_ir.get("objects") or {}).items():
            self._objects[name] = self._normalize_object(name, obj)
        for ns, r in (world_ir.get("robots") or {}).items():
            robot = load_robot_for_backend(r["robot_yaml"], caps.model_formats)
            pos = [float(x) for x in r.get("position", [0.0, 0.0, 0.0])]
            yaw = float(r.get("yaw", 0.0))
            self._robots_meta[ns] = self._make_robot_meta(ns, robot, pos, yaw)

    def _normalize_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        if not protocol.NAME.match(name):
            raise ValueError(f"object name '{name}': {protocol.NAME_RULE}")
        # Default empty specs to a 1m box for backwards compatibility with minimal upsert_object tests
        if not any(k in spec for k in ("box", "cylinder", "sphere", "plane", "file", "group")):
            spec = {**spec, "box": [1.0, 1.0, 1.0]}
        return protocol.object_spec(name, spec)

    def _make_robot_meta(self, ns: str, robot: dict[str, Any], pos: list[float], yaw: float) -> dict[str, Any]:
        supported = set(self.capabilities().sensors)
        built_sensors = sorted(n for n, e in robot["sensors"].items() if e["kind"] in supported)
        built_actuators = sorted(n for n, e in robot["actuators"].items() if e["kind"] != "custom")
        built_truth = list(robot["truth"])
        return {
            "ns": ns,
            "robot": robot,
            "position": list(pos),
            "yaw": float(yaw),
            "built_sensors": built_sensors,
            "built_actuators": built_actuators,
            "built_truth": built_truth,
        }

    def objects_spec(self) -> dict[str, Any]:
        return {name: dict(o) for name, o in self._objects.items()}

    def namespaces(self) -> set[str]:
        return set(self._robots_meta)

    def sensor_entries(self, ns: str) -> dict[str, dict[str, Any]]:
        m = self._robots_meta.get(ns)
        return dict(m["robot"]["sensors"]) if m is not None else {}

    def instances_describe(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for ns in sorted(self._robots_meta):
            m = self._robots_meta[ns]
            out.append(
                protocol.describe_instance(
                    ns,
                    m["robot"],
                    m["built_sensors"],
                    m["built_actuators"],
                    m["built_truth"],
                )
            )
        return out

    def instances_summary(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        prefix = self._prim_prefix()
        for ns in sorted(self._robots_meta):
            m = self._robots_meta[ns]
            r = m["robot"]
            built_s = m["built_sensors"]
            out.append(
                {
                    "ns": ns,
                    "robot": r["name"],
                    "path": r["path"],
                    "prim": f"{prefix}/{ns}",
                    "position": list(m["position"]),
                    "yaw": m["yaw"],
                    "built": {
                        "sensors": built_s,
                        "actuators": m["built_actuators"],
                        "truth": m["built_truth"],
                    },
                    "topics": protocol.instance_topics(ns, r),
                    "cameras": {
                        n: {
                            "kind": e["kind"],
                            "width": int(protocol.camera_model(e)["width"]),
                            "height": int(protocol.camera_model(e)["height"]),
                            "rate": e.get("rate"),
                            **({"frame": e["frame"]} if e.get("frame") else {}),
                            **(
                                {"fov": protocol.camera_model(e)["hfov"]}
                                if e.get("fov") is not None or e.get("preset")
                                else {}
                            ),
                        }
                        for n, e in sorted(r["sensors"].items())
                        if n in built_s and e["kind"] in ("camera", "depth")
                    },
                    "declared": {
                        "sensors": sorted(r["sensors"]),
                        "actuators": sorted(r["actuators"]),
                        "truth": list(r["truth"]),
                    },
                }
            )
        return out

    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        entry = self._normalize_object(name, spec)
        self._objects[name] = entry
        self._build_scene()
        return {"path": f"{self._prim_prefix()}/objects/{name}", "object": dict(entry)}

    def update_object_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        if name not in self._objects:
            raise ValueError(f"no object {name!r}")
        pos = parse_vec3(position, f"objects.{name}.position")
        rot = parse_vec3(rotation, f"objects.{name}.rotation") if rotation is not None else None
        self._objects[name]["position"] = pos
        if yaw is not None:
            self._objects[name]["yaw"] = float(yaw)
        if rot is not None:
            self._objects[name]["rotation"] = rot
        self._move_object_in_place(name, pos, yaw=yaw, rotation=rot)
        return {"object": dict(self._objects[name])}

    def remove_object(self, name: str) -> None:
        if name not in self._objects:
            raise ValueError(f"no object {name!r}")
        del self._objects[name]
        self._build_scene()

    def add_instance(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: list[float] | None = None,
        yaw: float = 0.0,
    ) -> dict[str, Any]:
        robot = load_robot_for_backend(robot_yaml, self.capabilities().model_formats)
        ns = ns or protocol.next_ns(self.namespaces())
        if not protocol.NAME.match(ns):
            raise ValueError(f"instance name '{ns}': {protocol.ROBOT_NAME_RULE}")
        if ns in self._robots_meta:
            raise ValueError(f"instance {ns!r} is already in the world")
        pos = [float(x) for x in position] if position is not None else [0.0, float(len(self._robots_meta)), 0.0]
        self._robots_meta[ns] = self._make_robot_meta(ns, robot, pos, float(yaw))
        self._build_scene()
        return next(s for s in self.instances_summary() if s["ns"] == ns)

    def remove_instance(self, ns: str) -> None:
        if ns not in self._robots_meta:
            raise ValueError(f"no instance {ns!r}")
        del self._robots_meta[ns]
        self._held_cmds.pop(ns, None)
        self._build_scene()

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        if ns not in self._robots_meta:
            raise ValueError(f"no instance {ns!r}")
        if actuator not in self._robots_meta[ns]["robot"]["actuators"]:
            raise ValueError(f"{ns}: unknown actuator {actuator!r}")
        self._held_cmds.setdefault(ns, {})[actuator] = payload

    def apply_state(self, state: SceneState) -> None:
        self._render_state = state
