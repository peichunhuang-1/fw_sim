"""What the backends that build a scene of their own (MuJoCo, Genesis, Mock) share: keeping the record of the world, and
rebuilding the scene from it when it changes."""

from __future__ import annotations

import copy
import ctypes.util
import math
import os
import sys
from abc import abstractmethod
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any

import numpy as np

from .. import kinematics as km
from .. import rayscene as rs
from ..core.interfaces import SceneState, SimBackend
from ..core.view_math import safe_look, view_pose


def configure_headless_gl(env_var: str) -> str | None:
    """Set the offscreen OpenGL variable (`MUJOCO_GL` or `PYOPENGL_PLATFORM`) on a Linux without a display (SSH, remote
    VS Code, containers), where the default windowed contexts fail: EGL, else OSMesa when only that is there. A value
    already set stays. Returns the value."""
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
    """MuJoCo's and Genesis's quaternion order to fw_sim's."""
    return [float(q[1]), float(q[2]), float(q[3]), float(q[0])]


def quat_xyzw_to_wxyz(q: Any) -> list[float]:
    return [float(q[3]), float(q[0]), float(q[1]), float(q[2])]


def object_quat(spec: dict[str, Any]) -> np.ndarray:
    """An object's rotation (xyzw), from its `rotation` (degrees about x, then y, then z) or its `yaw`."""
    rotation = spec.get("rotation")
    rx, ry, rz = rotation if rotation is not None else (0.0, 0.0, spec.get("yaw") or 0.0)

    def about(axis: int, deg: float) -> np.ndarray:
        half = math.radians(float(deg)) / 2.0
        q = np.array([0.0, 0.0, 0.0, math.cos(half)])
        q[axis] = math.sin(half)
        return q

    return km.quat_mul(about(2, rz), km.quat_mul(about(1, ry), about(0, rx)))


OBJECT_COLOR = (0.30, 0.62, 0.82)  # of an object whose spec gives none


def rgba_from_spec(spec: dict[str, Any]) -> list[float]:
    """An object's [r, g, b, a], each 0 to 1."""
    r, g, b, *a = spec.get("color") or OBJECT_COLOR
    return [float(r), float(g), float(b), float(a[0]) if a else 1.0]


def flatten_objects(objects: dict[str, dict[str, Any]]) -> list[tuple[str, dict[str, Any]]]:
    """Every object that is not a group, those inside groups as "<group>/<name>", placed in the world: its `position`,
    its `quat` (xyzw) and its `scale`."""
    out: list[tuple[str, dict[str, Any]]] = []

    def walk(children: dict[str, dict[str, Any]], prefix: str, p: np.ndarray, q: np.ndarray, scale: np.ndarray) -> None:
        for name, spec in children.items():
            where, turn = km.compose(p, q, np.asarray(spec["position"], dtype=float) * scale, object_quat(spec))
            size = scale * np.asarray(spec.get("scale") or (1.0, 1.0, 1.0), dtype=float)
            if "group" in spec:
                walk(spec["group"], f"{prefix}{name}/", where, turn, size)
            else:
                leaf = {**copy.deepcopy(spec), "position": where.tolist(), "quat": turn.tolist()}
                if size.tolist() != [1.0, 1.0, 1.0]:
                    leaf["scale"] = size.tolist()
                out.append((prefix + name, leaf))

    walk(objects, "", np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0]), np.ones(3))
    return out


def resolve_view_pose(backend: SimBackend, spec: dict[str, Any]) -> tuple[Any, Any, Any] | None:
    """(eye, target, up) of a view (world_schema.view_spec), whose own `up` counts; None: what it follows is not there."""
    frame = None
    if spec.get("follow"):
        frame = backend.link_pose(spec["follow"], spec.get("link"))
        if frame is None:
            return None
    eye, target, up, forward = view_pose(spec, frame)
    return safe_look(eye, target, spec.get("up", up), forward)


# How many rays of a scan and triangles of moving bodies together warp still casts on the CPU, in 0.1 to 0.6 ms. A GPU
# takes 0.1 ms for any number, but the first use of CUDA takes 200 MB of RAM and 300 MB of the GPU's.
CPU_WORK = 1 << 14


class WarpLidars:
    """The lidars' rays cast by warp (rayscene.py), against a copy of the simulator's collision shapes that is made when
    a lidar first asks for it after they changed. All on the CPU while there is little to do, else on a CUDA GPU where
    there is one."""

    def __init__(
        self,
        shapes: Callable[[], tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]],
        warn_once: Callable[[Any, str], None],
        cpu_work: int | None = CPU_WORK,
    ) -> None:
        """`shapes`: what RayScene.build takes. cpu_work: up to how much is little to do; None: only a GPU will do, the
        simulator has better rays on the CPU itself."""
        self._shapes, self._warn_once, self._cpu_work = shapes, warn_once, cpu_work
        self._scene: Any = None
        self._stale = True
        self._rays = 0  # of the largest scan so far
        self.off = False

    def changed(self) -> None:
        """The shapes are others, or the static ones elsewhere."""
        self._stale = True

    def _ready(self, rays: int) -> bool:
        """Whether there is a scene for a scan of so many rays."""
        if self.off or (self._scene is not None and not self._stale and rays <= self._rays):
            return not self.off
        self._rays = max(self._rays, rays)
        try:
            import warp as wp  # pyright: ignore[reportMissingImports]

            wp.init()
            cuda, limit = wp.is_cuda_available(), self._cpu_work
            if limit is None and not cuda:
                self.off = True
                return False
            static, moving = self._shapes()
            work = self._rays + sum(len(t) for parts, _ in moving.values() for _, t, _ in parts)
            device = wp.get_device("cuda:0" if cuda and (limit is None or work > limit) else "cpu")
            if self._scene is None or self._scene.device != device:
                self._scene = rs.RayScene(partial(self._warn_once, "scene"), device)
            self._scene.build(static, moving)
            self._stale = False
        except Exception as e:
            self.off = True
            if not (self._cpu_work is None and isinstance(e, ImportError)):
                self._warn_once("warp", f"lidars: no ray casting with warp ({type(e).__name__}: {e})")
        return not self.off

    def ranges(self, lidar: Any, p: np.ndarray, q: np.ndarray, k: int, rng: np.random.Generator) -> np.ndarray | None:
        """`lidar`'s next scan from a frame at pose (p, q), everything where it is at step k; None: warp cannot."""
        return lidar.cast(self._scene, p, q, k, rng) if self._ready(lidar.n) else None


class SceneBackedSimBackend(SimBackend):
    """A backend whose scene is built from the record as a whole. An edit changes the record and builds it again; moving
    an object does not need that."""

    def __init__(self) -> None:
        super().__init__()
        self._world: dict[str, Any] = {}
        self._render_state: SceneState | None = None
        self._held: dict[str, dict[str, Any]] = {}  # ns -> {actuator: what it was told last}
        self._warned: set[Any] = set()

    # -- each simulator's --------------------------------------------------------------------------
    @abstractmethod
    def _build_scene(self) -> None:
        """Build the scene of `_world`, `objects` and `instances`."""

    @abstractmethod
    def _place_objects(self, leaves: list[tuple[str, dict[str, Any]]]) -> None:
        """Bring built objects (flatten_objects) to where these have them."""

    @abstractmethod
    def _has_link(self, ns: str, name: str) -> bool:
        """Whether robot `ns` has that link in the built scene."""

    @abstractmethod
    def _has_joint(self, ns: str, name: str) -> bool: ...

    # -- the world ---------------------------------------------------------------------------------
    def startup(self, world_ir: dict[str, Any]) -> None:
        """A robot that cannot be placed is left out, and the log says why."""
        self._load(world_ir, self._not_placed)
        self._rebuild()

    def _not_placed(self, ns: str, robot_yaml: str, why: ValueError) -> None:
        self.log(f"world: robot {ns} ({robot_yaml}) not placed: {why}", "error")

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        before = self.instances
        self._edit(lambda: self._load(world_ir))
        self._held.clear()
        for ns, inst in self.instances.items():
            was = before.get(ns)
            if was is not None and was.robot == inst.robot:  # the same robot: what holds on to it goes on
                vars(was).update(vars(inst))
                self.instances[ns] = was

    def _load(self, world_ir: dict[str, Any], refused: Callable[[str, str, ValueError], None] | None = None) -> None:
        """The record of a checked world (world_schema.world_spec)."""
        self._world, self.instances = copy.deepcopy(world_ir), {}
        self.objects = {name: self.check_object(name, o) for name, o in self._world["objects"].items()}
        for ns, r in self._world["robots"].items():
            try:
                self.instances[ns] = self.new_instance(r["robot_yaml"], ns, r["position"], r["yaw"])
            except ValueError as e:
                if refused is None:
                    raise
                refused(ns, r["robot_yaml"], e)

    def _rebuild(self) -> None:
        """The scene of the record, and what of each robot is in it."""
        self._build_scene()
        kinds = self.capabilities().sensors
        for ns, inst in self.instances.items():
            for problem in inst.build(kinds, partial(self._has_link, ns), partial(self._has_joint, ns)):
                self.warn_once(problem, problem)

    def _edit(self, change: Callable[[], Any]) -> None:
        """Change the record and build the scene of it; what is refused leaves both as they were."""
        before = self._world, self.objects, self.instances
        self.objects, self.instances = dict(self.objects), dict(self.instances)
        try:
            change()
            self._rebuild()
        except Exception:
            self._world, self.objects, self.instances = before
            self._rebuild()
            raise

    def warn_once(self, key: Any, text: str) -> None:
        if key not in self._warned:
            self._warned.add(key)
            self.log(text, "warn")

    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        checked = self.check_object(name, spec)
        self._edit(lambda: self.objects.update({name: checked}))
        return {"object": dict(checked)}

    def update_object_pose(
        self, name: str, position: list[float], yaw: float | None = None, rotation: list[float] | None = None
    ) -> dict[str, Any]:
        o = self.set_object_pose(name, position, yaw, rotation)
        self._place_objects(flatten_objects({name: o}))
        return {"object": dict(o)}

    def remove_object(self, name: str) -> None:
        self.object(name)
        self._edit(lambda: self.objects.pop(name))

    def add_instance(
        self, robot_yaml: str, ns: str | None = None, position: Sequence[float] | None = None, yaw: float = 0.0
    ) -> dict[str, Any]:
        inst = self.new_instance(robot_yaml, ns, position, yaw)
        self._edit(lambda: self.instances.update({inst.ns: inst}))
        return inst.summary()

    def remove_instance(self, ns: str) -> None:
        self.instance(ns)
        self._edit(lambda: self.instances.pop(ns))
        self._held.pop(ns, None)

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        inst = self.instance(ns)
        if actuator not in inst.actuators:
            raise ValueError(f"{ns} has no actuator {actuator!r} built")
        held = self._held.setdefault(ns, {})
        if inst.actuator(actuator)["kind"] == "base_twist":
            held[actuator] = payload
        else:
            held.setdefault(actuator, {}).update(payload)

    def apply_state(self, state: SceneState) -> None:
        self._render_state = state
