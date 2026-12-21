"""GenesisBackend: PhysicsEngine + RenderEngine implementation powered by Genesis (genesis-world).

Key design points aligned with Genesis architecture:
- `gs.Scene.build()` freezes static tensor layouts, so topology edits advertise
  `hot_edit_topology="rebuild_on_pause"` and rebuild `gs.Scene` in-process while keeping
  the control channel and ROS node alive; pose-only edits call `entity.set_pos/set_quat` in-place.
- Static meshes use Genesis's native `gs.morphs.Mesh(convexify=True, decimate=True)` (built-in CoACD).
- Quaternions are converted cleanly between Genesis's (w, x, y, z) and fw_sim's (x, y, z, w).
"""

from __future__ import annotations

import importlib
import importlib.util
import inspect
import logging
import platform
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import protocol
from ...core.asset_cache import prepare_genesis_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, SensorFrame, ViewFrame
from ...core.sensor_math import camera_view_spec, rotate_many, vertical_fov
from ...views_math import SIZES as VIEW_SIZES
from ..base import (
    SceneBackedSimBackend,
    euler_deg_to_wxyz,
    flatten_objects,
    quat_wxyz_to_xyzw,
    resolve_view_pose,
    yaw_deg_to_wxyz,
)
from ..base import configure_headless_gl as _configure_headless_gl_var

GENESIS_CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="rebuild_on_pause",
    views_stream=("h264_http", "mjpeg_http"),
    model_formats=(".urdf", ".xml", ".mjcf", ".obj", ".glb"),
    sensors=("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar"),
    particles=True,
    asset_model_key="genesis",
    mesh_formats=(".glb", ".gltf", ".obj", ".stl", ".ply"),
    keeps_colors="MJCF: one rgba per geom (imported assets: a geom per colour); a raw mesh: its materials",
    keeps_textures="imported assets: baked to face colours (MJCF); a raw mesh: as Genesis's loader reads it",
    collision_approx="MJCF: its collision geoms; a mesh: convex decomposition (CoACD, convexify=True)",
)

DEFAULT_GAINS = {
    "joint_velocity": (0.0, 1000.0),
    "joint_position": (1000.0, 100.0),
    "joint_effort": (0.0, 0.0),
}

_GS_INITIALIZED = False


def configure_headless_gl() -> str | None:
    """Configure `PYOPENGL_PLATFORM` for headless Linux before importing `genesis`."""
    return _configure_headless_gl_var("PYOPENGL_PLATFORM")


logger = logging.getLogger(__name__)


def _to_numpy(val: Any) -> np.ndarray:
    """Convert a Genesis tensor / torch tensor / array-like to a 1D or ND float numpy array."""
    if hasattr(val, "detach"):
        val = val.detach()
    if hasattr(val, "cpu"):
        val = val.cpu()
    if hasattr(val, "numpy"):
        val = val.numpy()
    return np.asarray(val, dtype=float)


def _to_rgb_uint8(val: Any) -> np.ndarray:
    """Convert a rendered image (numpy array or CPU/GPU tensor, float or uint8) to HxWx3 uint8."""
    if hasattr(val, "detach"):
        val = val.detach()
    if hasattr(val, "cpu"):
        val = val.cpu()
    if hasattr(val, "numpy"):
        val = val.numpy()
    arr = np.asarray(val)
    if arr.ndim == 4:
        arr = arr[0]
    if np.issubdtype(arr.dtype, np.floating) and arr.size and float(arr.max()) <= 1.0:
        arr = np.clip(arr * 255.0, 0.0, 255.0)
    arr = np.asarray(arr, dtype=np.uint8)
    if arr.ndim == 3 and arr.shape[2] == 4:
        arr = arr[:, :, :3]
    return arr


def kept_links(robot: dict[str, Any]) -> list[str]:
    """The links a robot's sensors (frame:) and truth name: Genesis must not merge them into their parent."""
    frames = {str(e["frame"]) for e in (robot.get("sensors") or {}).values() if e.get("frame")}
    return sorted(frames | {str(t) for t in robot.get("truth") or []})


def _takes(f: Any, param: str) -> bool:
    try:
        return param in inspect.signature(f).parameters
    except (TypeError, ValueError):
        return False


class GenesisBackend(SceneBackedSimBackend):
    """SimBackend powered by Genesis (`genesis-world`)."""

    backend_name = "genesis"
    render_backend_name = "genesis"

    def __init__(
        self,
        *,
        device: str = "auto",
        renderer: str = "rasterizer",
        gs_module: Any | None = None,
    ) -> None:
        super().__init__()
        self._device = device
        self._renderer_name = renderer
        self._gs = gs_module
        self._scene: Any | None = None
        self._obj_entities: dict[str, Any] = {}
        self._robot_entities: dict[str, Any] = {}
        self._robot_dofs: dict[str, dict[str, int]] = {}  # ns -> {joint_name: dof_idx_local}
        self._view_cam: Any | None = None
        self._view_cams: dict[tuple[int, int], Any] = {}
        self._view_res: tuple[int, int] = (640, 360)
        self._sensor_cams: dict[tuple[str, str], Any] = {}  # (ns, camera/depth) -> its own Genesis camera
        self._lidars: dict[tuple[str, str], Any] = {}  # (ns, lidar) -> fallback gs.sensors.Raycaster on its frame
        self._rayscene: Any | None = None  # shared GPU Warp RayScene (when warp-lang is installed)
        self._rayscene_dirty: bool = False
        self._step_counter: int = 0
        self._ground_entity: Any | None = None
        self._warned_lidar: set[tuple[str, str]] = set()
        self._missing_links: set[tuple[str, str]] = set()  # (ns, link) asked for but not in the model (said once)

    def capabilities(self) -> BackendCapabilities:
        return GENESIS_CAPABILITIES

    def _prim_prefix(self) -> str:
        return "/Genesis"

    def _ensure_gs(self) -> Any:
        global _GS_INITIALIZED
        if self._gs is None:
            configure_headless_gl()
            try:
                gs_mod = importlib.import_module("genesis")
            except ImportError as e:
                raise RuntimeError(
                    "Genesis backend requires 'genesis-world' to be installed in the active Python environment "
                    "(pip install genesis-world)."
                ) from e
            self._gs = gs_mod
        gs: Any = self._gs
        if not _GS_INITIALIZED:
            backend = self._resolve_device_backend(gs)
            try:
                gs.init(backend=backend, theme="raw")
            except TypeError:
                gs.init(backend=backend)
            _GS_INITIALIZED = True
        return gs

    def _resolve_device_backend(self, gs: Any) -> Any:
        if self._device == "cpu":
            return gs.cpu
        if self._device == "cuda":
            return gs.cuda
        if self._device == "metal":
            return getattr(gs, "metal", gs.cpu)
        # auto: prefer Metal on Apple Silicon, CUDA when available, else CPU
        if platform.system() == "Darwin" and hasattr(gs, "metal"):
            return gs.metal
        return getattr(gs, "gpu", gs.cpu)

    def _make_renderer(self, gs: Any) -> Any:
        renderers = getattr(gs, "renderers", None)
        if renderers is None:
            return None
        if self._renderer_name == "raytracer" and hasattr(renderers, "RayTracer"):
            return renderers.RayTracer()
        if hasattr(renderers, "Rasterizer"):
            return renderers.Rasterizer()
        return None

    def _make_object_morph(self, gs: Any, o: dict[str, Any]) -> Any:
        pos = tuple(o["position"])
        quat = tuple(o.get("_quat_wxyz") or euler_deg_to_wxyz(o.get("rotation"), o.get("yaw")))
        fixed = bool(o.get("static", True))
        collision = o.get("collision", "coacd")
        has_collision = collision not in (False, "none")
        scale = o.get("scale")

        if "file" in o:
            prepared = prepare_genesis_asset(o["file"])
            if prepared["kind"] == "mjcf":
                return gs.morphs.MJCF(file=prepared["path"], pos=pos, quat=quat)
            if prepared["kind"] == "urdf":
                return gs.morphs.URDF(file=prepared["path"], pos=pos, quat=quat, fixed=fixed)
            return gs.morphs.Mesh(
                file=prepared["path"],
                pos=pos,
                quat=quat,
                scale=tuple(scale) if scale else 1.0,
                fixed=fixed,
                collision=has_collision,
                convexify=has_collision and collision != "trimesh",
                decimate=True,
            )
        if "cylinder" in o:
            s = scale or [1.0, 1.0, 1.0]
            return gs.morphs.Cylinder(
                radius=float(o["cylinder"]["radius"]) * max(s[0], s[1]),
                height=float(o["cylinder"]["height"]) * s[2],
                pos=pos,
                quat=quat,
                fixed=fixed,
                collision=has_collision,
            )
        if "sphere" in o:
            s = scale or [1.0, 1.0, 1.0]
            return gs.morphs.Sphere(
                radius=float(o["sphere"]["radius"]) * max(s),
                pos=pos,
                quat=quat,
                fixed=fixed,
                collision=has_collision,
            )
        if "plane" in o:
            return gs.morphs.Plane(pos=pos, quat=quat)
        bx, by, bz = o["box"]
        s = scale or [1.0, 1.0, 1.0]
        return gs.morphs.Box(
            size=(bx * s[0], by * s[1], bz * s[2]),
            pos=pos,
            quat=quat,
            fixed=fixed,
            collision=has_collision,
        )

    def _make_robot_morph(self, gs: Any, meta: dict[str, Any]) -> Any:
        model_path = meta["robot"]["model"]
        pos = tuple(meta["position"])
        yaw = float(meta["yaw"])
        if model_path.lower().endswith((".xml", ".mjcf")):
            return gs.morphs.MJCF(file=model_path, pos=pos, euler=(0.0, 0.0, yaw))
        # Genesis merges fixed links into their parent: keep the ones the robot's sensors and truth name
        # (a camera's frame, imu_link), or their poses would be the base's
        keep = kept_links(meta["robot"])
        extra = {"links_to_keep": keep} if keep and _takes(gs.morphs.URDF, "links_to_keep") else {}
        return gs.morphs.URDF(file=model_path, pos=pos, euler=(0.0, 0.0, yaw), fixed=False, **extra)

    def _build_scene(self) -> None:
        gs = self._ensure_gs()
        dt = float(self._world_ir.get("physics_dt", 0.002))
        scene_kwargs: dict[str, Any] = {
            "sim_options": gs.options.SimOptions(dt=dt, gravity=(0.0, 0.0, -9.81)),
            "show_viewer": False,
        }
        if hasattr(gs.options, "ProfilingOptions"):
            scene_kwargs["profiling_options"] = gs.options.ProfilingOptions(show_FPS=False)
        else:
            scene_kwargs["show_FPS"] = False
        renderer = self._make_renderer(gs)
        if renderer is not None:
            scene_kwargs["renderer"] = renderer

        scene = gs.Scene(**scene_kwargs)
        self._scene = scene
        self._obj_entities = {}
        self._robot_entities = {}
        self._robot_dofs = {}
        self._rayscene = None
        self._rayscene_dirty = False
        self._ground_entity = None
        self._warned_lidar.clear()

        if self._world_ir.get("ground", True):
            self._ground_entity = scene.add_entity(gs.morphs.Plane())
        for name, o in flatten_objects(self._objects):
            self._obj_entities[name] = scene.add_entity(self._make_object_morph(gs, o))
        for ns, meta in self._robots_meta.items():
            self._robot_entities[ns] = scene.add_entity(self._make_robot_morph(gs, meta))

        # Register offscreen cameras for spectator SIZES (and standard robot camera sizes) before scene.build()
        self._view_cams = {}
        if hasattr(scene, "add_camera"):
            resolutions: list[tuple[int, int]] = list(VIEW_SIZES)
            if self._view_res not in resolutions:
                resolutions.insert(0, self._view_res)
            for res in resolutions:
                self._view_cams[res] = scene.add_camera(
                    res=res,
                    pos=(-4.0, -4.0, 3.0),
                    lookat=(0.0, 0.0, 0.5),
                    fov=70.0,
                    GUI=False,
                )
            self._view_cam = self._view_cams.get(self._view_res) or next(iter(self._view_cams.values()), None)
        else:
            self._view_cam = None
        self._add_sensor_cameras(scene)
        use_warp = self._can_use_warp_lidar()
        if not use_warp:
            self._add_lidars(gs, scene)

        scene.build()
        self._apply_sensor_intrinsics()
        self._bind_robot_dofs_and_gains()
        if use_warp and self._built_entries(("lidar",)):
            self._build_warp_rayscene()

    def _built_entries(self, kinds: tuple[str, ...]) -> list[tuple[str, str, dict[str, Any]]]:
        out = []
        for ns, meta in self._robots_meta.items():
            sensors = meta["robot"]["sensors"]
            for name in meta["built_sensors"]:
                if sensors[name]["kind"] in kinds:
                    out.append((ns, name, sensors[name]))
        return out

    def _add_sensor_cameras(self, scene: Any) -> None:
        """A camera of its own for each robot camera/depth, at its resolution and fov (Genesis's fov is vertical)."""
        self._sensor_cams = {}
        if not hasattr(scene, "add_camera"):
            return
        for ns, name, e in self._built_entries(("camera", "depth")):
            m = protocol.camera_model(e)
            w, h = int(m["width"]), int(m["height"])
            self._sensor_cams[(ns, name)] = scene.add_camera(
                res=(w, h),
                pos=(-4.0, -4.0, 3.0),
                lookat=(0.0, 0.0, 0.5),
                fov=m["vfov"],
                near=0.01,
                far=1000.0,
                GUI=False,
            )

    def _apply_sensor_intrinsics(self) -> None:
        """Genesis's camera is a centred square-pixel pinhole (one fov): after build, each robot camera's rasterizer
        node gets the entry's own pinhole (fx, fy, cx, cy: protocol.camera_model), as CameraInfo publishes it."""
        for (ns, name), cam in self._sensor_cams.items():
            e = self.sensor_entries(ns).get(name)
            node = getattr(getattr(cam, "_rasterizer", None), "_camera_nodes", {}).get(getattr(cam, "uid", None))
            if e is None or node is None:
                if e is not None and e.get("intrinsics"):
                    logger.warning("genesis: %s/%s renders a centred square pinhole, not its intrinsics", ns, name)
                continue
            m = protocol.camera_model(e)
            pinhole = _intrinsics_camera(m, float(cam.near), float(cam.far))
            # the node keeps its camera (pyrender's scene indexes it); only its projection becomes the pinhole's
            node.camera.get_projection_matrix = pinhole.get_projection_matrix

    def _can_use_warp_lidar(self) -> bool:
        """Use the shared Warp RayScene when `warp-lang` is installed and scene entities expose Genesis link meshes."""
        if not self._built_entries(("lidar",)):
            return False
        if importlib.util.find_spec("warp") is None:
            return False
        entities = [*self._robot_entities.values(), *self._obj_entities.values()]
        return any(hasattr(e, "links") and hasattr(e, "get_links_pos") for e in entities)

    def _build_warp_rayscene(self) -> None:
        """Build the shared Warp `RayScene` from Genesis entity collision meshes and live link transforms."""
        from ... import rayscene as rs

        static_parts: list[tuple[np.ndarray, np.ndarray]] = []
        robot_specs: dict[str, tuple[list[tuple[np.ndarray, np.ndarray, int]], Any]] = {}

        if self._ground_entity is not None:
            static_parts.append(rs.plane("Z"))

        flat_objs = dict(flatten_objects(self._objects))
        for name, entity in self._obj_entities.items():
            o = flat_objs.get(name, {})
            if o.get("collision") in (False, "none"):
                continue
            parts = _genesis_entity_link_meshes(entity)
            if not parts:
                continue
            if o.get("static", True):
                tf = _genesis_link_transforms(entity)
                if tf is not None:
                    for lv, lt, li in parts:
                        if li < len(tf):
                            p_w = tf[li, :3]
                            q_w = tf[li, 3:7]
                            static_parts.append((rotate_many(q_w, lv) + p_w, lt))
            else:
                robot_specs[f"__obj_{name}"] = (parts, lambda e=entity: _genesis_link_transforms(e))

        for ns, entity in self._robot_entities.items():
            parts = _genesis_entity_link_meshes(entity)
            if parts:
                robot_specs[ns] = (parts, lambda e=entity: _genesis_link_transforms(e))

        try:
            if self._rayscene is None:
                self._rayscene = rs.RayScene(lambda msg, level="info": getattr(logger, level, logger.info)(msg))
            self._rayscene.build_meshes(static_parts, robot_specs)
            self._rayscene_dirty = False
            self._step_counter += 1
        except Exception as err:
            logger.warning("genesis: failed to build Warp RayScene (%s); lidars will fall back if available", err)
            self._rayscene = None

    def _add_lidars(self, gs: Any, scene: Any) -> None:
        """Fallback path when `warp-lang` is unavailable: Genesis's built-in `gs.sensors.Raycaster`."""
        from ...perception import Lidar

        self._lidars = {}
        sensors_mod = getattr(gs, "sensors", None)
        if sensors_mod is None or not hasattr(sensors_mod, "Raycaster") or not hasattr(scene, "add_sensor"):
            if self._built_entries(("lidar",)):
                logger.warning("genesis: this Genesis has no gs.sensors.Raycaster: lidars publish nothing")
            return
        for ns, name, e in self._built_entries(("lidar",)):
            entity = self._robot_entities.get(ns)
            if entity is None:
                continue
            lidar = Lidar(name, e, ns, None)
            if lidar.is_rolling or lidar.is_height_scanner:
                logger.warning(
                    "genesis: %s/%s uses pattern %r, which requires warp-lang on Genesis; using static preview rays",
                    ns,
                    name,
                    lidar.pattern_name,
                )
            link_idx = 0  # the base
            if e.get("frame"):
                try:
                    link_idx = int(entity.get_link(e["frame"]).idx_local)
                except Exception:
                    logger.warning("genesis: %s has no link %r for lidar %s; using its base", ns, e["frame"], name)
            sensor = scene.add_sensor(
                sensors_mod.Raycaster(
                    pattern=_ray_pattern(gs, lidar.dirs),
                    entity_idx=int(entity.idx),
                    link_idx_local=link_idx,
                    min_range=lidar.rmin,
                    max_range=lidar.rmax,
                    no_hit_value=lidar.rmax + 1.0,
                    return_points=False,
                )
            )
            self._lidars[(ns, name)] = (sensor, lidar)

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: Any = None) -> np.ndarray | None:
        if self._rayscene is not None:
            if self._rayscene_dirty:
                self._build_warp_rayscene()
            entry = self.sensor_entries(ns).get(name) or {}
            pose = self.link_pose(ns, entry.get("frame"))
            if pose is None or self._rayscene is None:
                return None
            p, q = pose
            return lidar.cast_on_rayscene(self._rayscene, p, q, self._step_counter, rng=rng)
        found = self._lidars.get((ns, name))
        if found is None:
            return None
        sensor, mine = found
        if hasattr(lidar, "next_cpu_rays") and getattr(lidar, "is_rolling", False):
            lidar.next_cpu_rays(None)
        d = _to_numpy(sensor.read().distances).reshape(-1).astype(np.float32)
        if d.size != mine.n:
            return None
        return np.where((d > mine.rmax) | (d < mine.rmin) | ~np.isfinite(d), np.inf, d).astype(np.float32)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        kind = entry["kind"]
        cam = self._sensor_cams.get((ns, name))
        if cam is None or kind not in ("camera", "depth"):
            return None
        pose = resolve_view_pose(self, camera_view_spec(ns, entry))
        if pose is None:
            return None
        eye, target, up = pose
        cam.set_pose(pos=eye.tolist(), lookat=target.tolist(), up=up.tolist())
        out = cam.render(rgb=kind == "camera", depth=kind == "depth")
        if kind == "camera":
            rgb = out[0] if isinstance(out, tuple) else out
            return None if rgb is None else SensorFrame("camera", _to_rgb_uint8(rgb), t_ns)
        depth = out[1] if isinstance(out, tuple) else None
        if depth is None:
            return None
        d = np.asarray(_to_numpy(depth), dtype=np.float32).reshape(cam.res[1], cam.res[0])
        far = float(getattr(cam, "far", 1000.0))
        return SensorFrame("depth", np.where((d <= 0) | (d >= 0.999 * far), np.inf, d).astype(np.float32), t_ns)

    def _bind_robot_dofs_and_gains(self) -> None:
        for ns, entity in self._robot_entities.items():
            robot = self._robots_meta[ns]["robot"]
            dof_map: dict[str, int] = {}
            all_joints: set[str] = set()
            for entry in (*robot["sensors"].values(), *robot["actuators"].values()):
                for j in entry.get("joints") or []:
                    all_joints.add(j)
            for jname in sorted(all_joints):
                try:
                    jnt = entity.get_joint(jname)
                    if jnt is not None:
                        idx = getattr(jnt, "dofs_idx_local", None)
                        if idx is None:
                            idx = getattr(jnt, "dof_idx_local", None)
                        if idx is not None and (not hasattr(idx, "__len__") or len(idx) > 0):
                            dof_map[jname] = int(idx[0] if isinstance(idx, (list, tuple, np.ndarray)) else idx)
                except Exception:
                    continue
            self._robot_dofs[ns] = dof_map

            # Configure default PD gains per actuator
            for entry in robot["actuators"].values():
                kind = entry["kind"]
                if kind not in DEFAULT_GAINS:
                    continue
                ks, kd = DEFAULT_GAINS[kind]
                idxs = [dof_map[j] for j in entry.get("joints") or [] if j in dof_map]
                if not idxs:
                    continue
                kp = np.full(len(idxs), float(entry.get("stiffness", ks)), dtype=np.float32)
                kv = np.full(len(idxs), float(entry.get("damping", kd)), dtype=np.float32)
                if hasattr(entity, "set_dofs_kp"):
                    entity.set_dofs_kp(kp, dofs_idx_local=idxs)
                if hasattr(entity, "set_dofs_kv"):
                    entity.set_dofs_kv(kv, dofs_idx_local=idxs)

    def _apply_held_commands(self) -> None:
        for ns, cmds in list(self._held_cmds.items()):
            entity = self._robot_entities.get(ns)
            if entity is None:
                continue
            robot = self._robots_meta[ns]["robot"]
            dof_map = self._robot_dofs.get(ns, {})
            for aname, payload in list(cmds.items()):
                entry = robot["actuators"].get(aname)
                if entry is None:
                    continue
                kind = entry["kind"]
                if kind == "base_twist":
                    lin, ang = payload
                    q_xyzw = quat_wxyz_to_xyzw(_to_numpy(entity.get_quat()).reshape(-1))
                    vel6 = np.concatenate([km.rotate(q_xyzw, lin), km.rotate(q_xyzw, ang)]).astype(np.float32)
                    if hasattr(entity, "set_dofs_velocity"):
                        entity.set_dofs_velocity(vel6, dofs_idx_local=[0, 1, 2, 3, 4, 5])
                    if not any(lin) and not any(ang):
                        del cmds[aname]
                elif kind in ("joint_position", "joint_velocity", "joint_effort"):
                    idxs = [dof_map[j] for j in payload if j in dof_map]
                    vals = np.array([float(payload[j]) for j in payload if j in dof_map], dtype=np.float32)
                    if not idxs:
                        continue
                    if kind == "joint_position" and hasattr(entity, "control_dofs_position"):
                        entity.control_dofs_position(vals, dofs_idx_local=idxs)
                    elif kind == "joint_velocity" and hasattr(entity, "control_dofs_velocity"):
                        entity.control_dofs_velocity(vals, dofs_idx_local=idxs)
                    elif kind == "joint_effort" and hasattr(entity, "control_dofs_force"):
                        entity.control_dofs_force(vals, dofs_idx_local=idxs)

    def step(self, dt: float) -> None:
        if self._scene is None:
            raise RuntimeError("GenesisBackend has not been started")
        self._apply_held_commands()
        self._scene.step()
        self._step_counter += 1

    def reset(self) -> None:
        self._held_cmds.clear()
        if self._scene is not None and hasattr(self._scene, "reset"):
            self._scene.reset()
        for ns, entity in self._robot_entities.items():
            meta = self._robots_meta[ns]
            if hasattr(entity, "set_pos"):
                entity.set_pos(meta["position"])
            if hasattr(entity, "set_quat"):
                entity.set_quat(yaw_deg_to_wxyz(meta["yaw"]))
        self._step_counter += 1

    def shutdown(self) -> None:
        self._scene = None
        self._obj_entities.clear()
        self._robot_entities.clear()
        self._robot_dofs.clear()
        self._view_cams.clear()
        self._view_cam = None
        self._sensor_cams.clear()
        self._lidars.clear()
        self._rayscene = None
        self._rayscene_dirty = False
        self._ground_entity = None

    def _move_object_in_place(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> None:
        entity = self._obj_entities.get(name)
        if entity is None:
            return
        if hasattr(entity, "set_pos"):
            entity.set_pos(position)
        if (rotation is not None or yaw is not None) and hasattr(entity, "set_quat"):
            entity.set_quat(euler_deg_to_wxyz(rotation, yaw))
        if self._rayscene is not None:
            self._rayscene_dirty = True

    def export_state(self, t_ns: int) -> SceneState:
        obj_poses: dict[str, BodyPose] = {}
        for name, entity in self._obj_entities.items():
            pos = (
                _to_numpy(entity.get_pos()).reshape(-1)[:3].tolist()
                if hasattr(entity, "get_pos")
                else list(self._objects.get(name, {}).get("position", [0.0, 0.0, 0.0]))
            )
            quat = (
                quat_wxyz_to_xyzw(_to_numpy(entity.get_quat()).reshape(-1))
                if hasattr(entity, "get_quat")
                else [0.0, 0.0, 0.0, 1.0]
            )
            obj_poses[name] = BodyPose(position=pos, orientation=quat)

        robots: dict[str, RobotState] = {}
        for ns, entity in self._robot_entities.items():
            pos = _to_numpy(entity.get_pos()).reshape(-1)[:3].tolist()
            quat = quat_wxyz_to_xyzw(_to_numpy(entity.get_quat()).reshape(-1))
            lin = (
                _to_numpy(entity.get_vel()).reshape(-1)[:3].tolist() if hasattr(entity, "get_vel") else [0.0, 0.0, 0.0]
            )
            ang = (
                _to_numpy(entity.get_ang()).reshape(-1)[:3].tolist() if hasattr(entity, "get_ang") else [0.0, 0.0, 0.0]
            )
            qpos_all = (
                _to_numpy(entity.get_dofs_position()).reshape(-1)
                if hasattr(entity, "get_dofs_position")
                else np.array([])
            )
            qvel_all = (
                _to_numpy(entity.get_dofs_velocity()).reshape(-1)
                if hasattr(entity, "get_dofs_velocity")
                else np.array([])
            )
            dof_map = self._robot_dofs.get(ns, {})
            jpos = {j: float(qpos_all[idx]) for j, idx in dof_map.items() if idx < len(qpos_all)}
            jvel = {j: float(qvel_all[idx]) for j, idx in dof_map.items() if idx < len(qvel_all)}
            robots[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose(position=pos, orientation=quat),
                linear_vel=lin,
                angular_vel=ang,
                joint_positions=jpos,
                joint_velocities=jvel,
            )
        return SceneState(t_ns=t_ns, objects=obj_poses, robots=robots)

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        entity = self._robot_entities.get(ns)
        if entity is None:
            return None
        if link and hasattr(entity, "get_link"):
            try:
                lk = entity.get_link(link)
            except Exception:
                lk = None
                if (ns, link) not in self._missing_links:  # say so once: the pose below is the base's, not the link's
                    self._missing_links.add((ns, link))
                    logger.warning("genesis: %s has no link %r (merged away?); using its base's pose", ns, link)
            if lk is not None and hasattr(lk, "get_pos"):
                return _to_numpy(lk.get_pos()).reshape(-1)[:3], np.asarray(
                    quat_wxyz_to_xyzw(_to_numpy(lk.get_quat()).reshape(-1)), dtype=float
                )
        pos = _to_numpy(entity.get_pos()).reshape(-1)[:3]
        quat = np.asarray(quat_wxyz_to_xyzw(_to_numpy(entity.get_quat()).reshape(-1)), dtype=float)
        return pos, quat

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        cam = self._view_cams.get((int(width), int(height))) or self._view_cam
        if cam is None:
            return None
        pose = resolve_view_pose(self, view_spec)
        if pose is None:
            return None
        eye, target, up = pose
        if hasattr(cam, "_fov") and view_spec.get("fov") is not None:
            # the view's fov is horizontal; Genesis's is vertical, read at each render (rasterizer.update_camera)
            cam._fov = vertical_fov(float(view_spec["fov"]), int(cam.res[0]), int(cam.res[1]))
        if hasattr(cam, "set_pose"):
            cam.set_pose(pos=eye.tolist(), lookat=target.tolist(), up=up.tolist())
        out = cam.render(rgb=True)
        rgb = out[0] if isinstance(out, tuple) else out
        if rgb is None:
            return None
        return ViewFrame(rgb=_to_rgb_uint8(rgb), t_ns=t_ns)


def _genesis_entity_link_meshes(entity: Any) -> list[tuple[np.ndarray, np.ndarray, int]]:
    """Extract `(local_vertices, triangles, link_idx_local)` for every collision geom of a Genesis `RigidEntity`."""
    parts: list[tuple[np.ndarray, np.ndarray, int]] = []
    for idx, lk in enumerate(getattr(entity, "links", ()) or ()):
        li = int(getattr(lk, "idx_local", idx))
        for g in getattr(lk, "geoms", ()) or ():
            verts = getattr(g, "init_verts", None)
            faces = getattr(g, "init_faces", None)
            if verts is None or faces is None or len(verts) == 0 or len(faces) == 0:
                tm = getattr(g, "trimesh", None)
                if tm is None:
                    continue
                verts, faces = tm.vertices, tm.faces
            v = np.asarray(_to_numpy(verts), dtype=float).reshape(-1, 3)
            t = np.asarray(_to_numpy(faces), dtype=np.int32).reshape(-1, 3)
            if len(t) == 0:
                continue
            gpos = getattr(g, "init_pos", None)
            gquat = getattr(g, "init_quat", None)
            if gquat is not None:
                v = rotate_many(quat_wxyz_to_xyzw(_to_numpy(gquat).reshape(-1)), v)
            if gpos is not None:
                v = v + _to_numpy(gpos).reshape(1, 3)
            parts.append((v, t, li))
    return parts


def _genesis_link_transforms(entity: Any) -> np.ndarray | None:
    """Return `(L, 7)` float32 `[px, py, pz, qx, qy, qz, qw]` link transforms for a Genesis `RigidEntity`."""
    if not hasattr(entity, "get_links_pos") or not hasattr(entity, "get_links_quat"):
        return None
    pos = _to_numpy(entity.get_links_pos()).reshape(-1, 3)
    quat_wxyz = _to_numpy(entity.get_links_quat()).reshape(-1, 4)
    if len(pos) == 0 or len(pos) != len(quat_wxyz):
        return None
    quat_xyzw = np.stack([quat_wxyz[:, 1], quat_wxyz[:, 2], quat_wxyz[:, 3], quat_wxyz[:, 0]], axis=1)
    return np.ascontiguousarray(np.concatenate([pos, quat_xyzw], axis=1), dtype=np.float32)


def _ray_pattern(gs: Any, dirs: np.ndarray) -> Any:
    """A gs RaycastPattern casting exactly `dirs` (Nx3, the sensor's frame) from its origin."""
    import torch  # pyright: ignore[reportMissingImports]
    from genesis.options.sensors.raycaster import RaycastPattern  # pyright: ignore[reportMissingImports]

    class _FixedDirs(RaycastPattern):
        def __init__(self, d: np.ndarray) -> None:
            self._fixed = torch.as_tensor(np.asarray(d, dtype=np.float32), dtype=gs.tc_float, device=gs.device)
            super().__init__()

        def _get_return_shape(self) -> tuple[int, ...]:
            return (int(self._fixed.shape[0]),)

        def compute_ray_dirs(self) -> None:
            self._ray_dirs[:] = self._fixed

    return _FixedDirs(dirs)


def _intrinsics_camera(m: dict[str, float], near: float, far: float) -> Any:
    """A pyrender camera of pinhole `m` (protocol.camera_model), for its projection matrix."""
    from genesis.ext import pyrender  # pyright: ignore[reportMissingImports]

    return pyrender.IntrinsicsCamera(m["fx"], m["fy"], m["cx"], m["cy"], znear=near, zfar=far)
