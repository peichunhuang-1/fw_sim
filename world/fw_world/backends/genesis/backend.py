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
import inspect
import logging
import platform
from typing import Any

import numpy as np

from ... import kinematics as km
from ...core.asset_cache import prepare_genesis_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, SensorFrame, ViewFrame
from ... import protocol
from ...core.sensor_math import camera_view_spec, vertical_fov
from ...views_math import SIZES as VIEW_SIZES
from ..base import (
    SceneBackedSimBackend,
    configure_headless_gl as _configure_headless_gl_var,
    euler_deg_to_wxyz,
    flatten_objects,
    quat_wxyz_to_xyzw,
    resolve_view_pose,
    yaw_deg_to_wxyz,
)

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
        self._lidars: dict[tuple[str, str], Any] = {}  # (ns, lidar) -> gs.sensors.Raycaster on its frame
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

        if self._world_ir.get("ground", True):
            scene.add_entity(gs.morphs.Plane())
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
        self._add_lidars(gs, scene)

        scene.build()
        self._apply_sensor_intrinsics()
        self._bind_robot_dofs_and_gains()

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

    def _add_lidars(self, gs: Any, scene: Any) -> None:
        """Each robot lidar as Genesis's own raycaster (gs.sensors.Raycaster) on its frame, casting the rays of
        fw's lidar entry (perception.Lidar's dirs). It casts every physics step; it does not leave the robot out:
        give range_min enough to clear the robot's own hull."""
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

    def lidar_ranges(self, ns: str, name: str, lidar: Any) -> np.ndarray | None:
        found = self._lidars.get((ns, name))
        if found is None:
            return None
        sensor, mine = found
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

    def shutdown(self) -> None:
        self._scene = None
        self._obj_entities.clear()
        self._robot_entities.clear()
        self._robot_dofs.clear()
        self._view_cams.clear()
        self._view_cam = None
        self._sensor_cams.clear()
        self._lidars.clear()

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
