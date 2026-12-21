"""MuJoCoBackend: PhysicsEngine + RenderEngine implementation powered by MuJoCo 3.2+ (`MjSpec`).

Key design points:
- Programmatically composes ground, lights, static/dynamic objects, and multi-robot URDF/MJCF scenes
  via `mujoco.MjSpec` (millisecond recompile on `reload_world`, zero brittle string XML stitching).
- Supports fast in-place object pose updates (`model.body_pos` + `mj_forward`) without recompiling.
- Uses `mujoco.Renderer` for offscreen RGB/Depth views (streamed via `core/frame_streamer.py`) and
  `mujoco.mj_multiRay` for fast native LiDAR raycasting.
- Quaternions are converted cleanly between MuJoCo's (w, x, y, z) and fw_sim's (x, y, z, w).
"""

from __future__ import annotations

import importlib.util
import logging
import math
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import protocol
from ...core.asset_cache import prepare_mujoco_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, SensorFrame, ViewFrame
from ...core.sensor_math import align_quat, rotate_many, vertical_fov
from ..base import (
    SceneBackedSimBackend,
    euler_deg_to_wxyz,
    quat_wxyz_to_xyzw,
    resolve_view_pose,
    rgba_from_spec,
    yaw_deg_to_wxyz,
)
from ..base import configure_headless_gl as _configure_headless_gl_var

logger = logging.getLogger(__name__)

MUJOCO_CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="rebuild_on_pause",
    views_stream=("h264_http", "mjpeg_http"),
    model_formats=(".urdf", ".xml", ".mjcf"),
    sensors=("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar"),
    particles=False,
    asset_model_key="mujoco",
    mesh_formats=(".obj", ".stl", ".glb", ".gltf"),
    keeps_colors="MJCF: one rgba per geom (imported assets: a geom per colour); a bare mesh: one colour",
    keeps_textures="no (baked to face colours on import)",
    collision_approx="MJCF: its collision geoms (box / hull / CoACD parts); a bare mesh: its convex hull",
)

DEFAULT_GAINS = {
    "joint_velocity": (0.0, 50.0),
    "joint_position": (200.0, 20.0),
    "joint_effort": (0.0, 0.0),
}


# A MuJoCo camera looks along its -z with +y up; a robot camera's frame looks along +x with +z up (REP-103):
# the camera's axes (x right, y up, z back) in its frame are -y, +z, -x
_CAM_IN_FRAME = np.array([[0.0, 0.0, -1.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])


def sensor_camera_name(ns: str, sensor: str) -> str:
    """The compiled model's camera for robot `ns`'s camera / depth `sensor` (MjSpec.attach prefixes it with ns/)."""
    return f"{ns}/fw_cam__{sensor}"


def configure_headless_gl() -> str | None:
    """Configure `MUJOCO_GL` for headless Linux before importing `mujoco`."""
    return _configure_headless_gl_var("MUJOCO_GL")


class MuJoCoBackend(SceneBackedSimBackend):
    """SimBackend powered by Google DeepMind MuJoCo (`mujoco` >= 3.2)."""

    backend_name = "mujoco"
    render_backend_name = "mujoco"

    def __init__(self, *, mujoco_module: Any | None = None, use_warp: bool | None = None) -> None:
        super().__init__()
        self._mj = mujoco_module
        self._use_warp = use_warp  # None: auto when warp-lang + CUDA GPU available; True/False: explicit override
        self._model: Any | None = None
        self._data: Any | None = None
        self._renderers: dict[tuple[int, int, bool], Any] = {}  # (width, height, depth) -> mujoco.Renderer
        self._default_fovy = 45.0
        self._obj_body_ids: dict[str, int] = {}
        self._robot_root_bodies: dict[str, int] = {}
        self._robot_link_bodies: dict[str, dict[str, int]] = {}  # ns -> {link_name: body_id}
        self._robot_free_dofs: dict[str, int | None] = {}
        self._robot_joint_ids: dict[str, dict[str, int]] = {}  # ns -> {joint_name: jnt_id}
        self._robot_actuators: dict[str, dict[tuple[str, str], int]] = {}  # ns -> {(act_name, joint_name): act_id}
        self._rayscene: Any | None = None
        self._rayscene_dirty: bool = False
        self._step_counter: int = 0
        self._warp_checked: bool | None = None

    def capabilities(self) -> BackendCapabilities:
        return MUJOCO_CAPABILITIES

    def _prim_prefix(self) -> str:
        return "/MuJoCo"

    def _require_model(self) -> tuple[Any, Any]:
        if self._model is None or self._data is None:
            raise RuntimeError("MuJoCoBackend has not been started")
        return self._model, self._data

    def _ensure_mj(self) -> Any:
        if self._mj is None:
            configure_headless_gl()
            try:
                import mujoco  # pyright: ignore[reportMissingImports]
            except ImportError as e:
                raise RuntimeError(
                    "MuJoCo backend requires 'mujoco' (>= 3.2) to be installed in the active Python environment "
                    "(pip install mujoco)."
                ) from e
            self._mj = mujoco
        return self._mj

    def _close_renderers(self) -> None:
        for r in self._renderers.values():
            if hasattr(r, "close"):
                r.close()
        self._renderers.clear()

    def _add_ground_plane(self, mj: Any, spec: Any) -> None:
        tex = spec.add_texture(
            name="fw_grid_tex",
            type=mj.mjtTexture.mjTEXTURE_2D,
            builtin=mj.mjtBuiltin.mjBUILTIN_CHECKER,
            rgb1=[0.22, 0.25, 0.30],
            rgb2=[0.28, 0.31, 0.37],
            width=512,
            height=512,
        )
        mat = spec.add_material(name="fw_grid_mat")
        mat.textures[mj.mjtTextureRole.mjTEXROLE_RGB] = tex.name
        mat.texrepeat = [40.0, 40.0]
        mat.reflectance = 0.05
        g = spec.worldbody.add_geom(
            name="fw_ground",
            type=mj.mjtGeom.mjGEOM_PLANE,
            size=[50.0, 50.0, 0.1],
            material="fw_grid_mat",
        )
        g.friction = [1.0, 0.005, 0.0001]

    def _add_robot_to_spec(self, mj: Any, spec: Any, ns: str, meta: dict[str, Any]) -> None:
        robot = meta["robot"]
        r_spec = mj.MjSpec.from_file(robot["model"])
        first_body = r_spec.worldbody.first_body()
        if first_body is not None and not first_body.joints:
            first_body.add_freejoint(name="root_free")
        for aname, aentry in robot["actuators"].items():
            kind = aentry["kind"]
            if kind not in DEFAULT_GAINS:
                continue
            ks, kd = DEFAULT_GAINS[kind]
            for jname in aentry.get("joints") or []:
                act = r_spec.add_actuator(name=f"{aname}__{jname}")
                act.target = jname
                act.trntype = mj.mjtTrn.mjTRN_JOINT
                if kind == "joint_velocity":
                    kv = float(aentry.get("damping", kd))
                    act.gainprm[0] = kv
                    act.biastype = mj.mjtBias.mjBIAS_AFFINE
                    act.biasprm[2] = -kv
                elif kind == "joint_position":
                    kp = float(aentry.get("stiffness", ks))
                    kv = float(aentry.get("damping", kd))
                    act.gainprm[0] = kp
                    act.biastype = mj.mjtBias.mjBIAS_AFFINE
                    act.biasprm[1] = -kp
                    act.biasprm[2] = -kv
                else:  # joint_effort (direct motor)
                    act.gainprm[0] = 1.0
        self._add_sensor_cameras(mj, r_spec, meta)
        frame = spec.worldbody.add_frame(
            name=f"fw_frame/{ns}",
            pos=list(meta["position"]),
            quat=yaw_deg_to_wxyz(float(meta["yaw"])),
        )
        spec.attach(r_spec, prefix=f"{ns}/", frame=frame)

    def _add_sensor_cameras(self, mj: Any, r_spec: Any, meta: dict[str, Any]) -> None:
        """Each camera / depth as a MuJoCo camera fixed on its frame's body, with its intrinsics (protocol.camera_model):
        it moves exactly as the link does (roll included) and renders the pinhole CameraInfo publishes."""
        robot = meta["robot"]
        root = r_spec.worldbody.first_body()
        for name in meta["built_sensors"]:
            e = robot["sensors"][name]
            if e["kind"] not in ("camera", "depth"):
                continue
            body = None
            if e.get("frame"):
                try:
                    body = r_spec.body(e["frame"])
                except Exception:
                    body = None
                if body is None:
                    logger.warning(
                        "mujoco: %s has no body %r for %s; the camera sits on its base", meta["ns"], e["frame"], name
                    )
            if body is None:
                body = root
            if body is None:
                continue
            m = protocol.camera_model(e)
            w, h = int(m["width"]), int(m["height"])
            cam = body.add_camera(name=f"fw_cam__{name}")
            q = np.zeros(4)
            mj.mju_mat2Quat(q, _CAM_IN_FRAME.flatten())
            cam.quat = q
            cam.resolution = [w, h]
            cam.sensor_size = [w * 1e-5, h * 1e-5]  # any size: the focal lengths below are in pixels of it
            cam.focal_pixel = [m["fx"], m["fy"]]
            cam.principal_pixel = [w / 2 - m["cx"], h / 2 - m["cy"]]  # MuJoCo: the centre minus the principal point

    def _build_scene(self) -> None:
        mj = self._ensure_mj()
        self._close_renderers()

        spec = mj.MjSpec()
        spec.modelname = str(self._world_ir.get("name", "fw_sim"))
        spec.option.timestep = float(self._world_ir.get("physics_dt", 0.002))
        spec.option.gravity = [0.0, 0.0, -9.81]
        spec.visual.global_.offwidth = max(1280, int(spec.visual.global_.offwidth))
        spec.visual.global_.offheight = max(720, int(spec.visual.global_.offheight))

        light = spec.worldbody.add_light()
        light.pos = [0.0, 0.0, 8.0]
        light.dir = [0.0, 0.0, -1.0]
        light.diffuse = [0.85, 0.85, 0.85]

        if self._world_ir.get("ground", True):
            self._add_ground_plane(mj, spec)
        for name, o in self._objects.items():
            self._add_object_to_spec(mj, spec, spec.worldbody, name, o)
        for ns, meta in self._robots_meta.items():
            self._add_robot_to_spec(mj, spec, ns, meta)

        self._model = spec.compile()
        self._data = mj.MjData(self._model)
        mj.mj_forward(self._model, self._data)
        self._default_fovy = float(self._model.vis.global_.fovy)
        self._index_compiled_model()

    def _add_object_to_spec(
        self,
        mj: Any,
        spec: Any,
        parent_body: Any,
        full_name: str,
        o: dict[str, Any],
    ) -> None:
        quat = euler_deg_to_wxyz(o.get("rotation"), o.get("yaw"))
        body = parent_body.add_body(
            name=f"fw_obj/{full_name}",
            pos=list(o["position"]),
            quat=quat,
        )
        if "group" in o:
            for child_name, child in o["group"].items():
                self._add_object_to_spec(mj, spec, body, f"{full_name}/{child_name}", child)
            return

        if o.get("static") is False:
            body.add_freejoint(name=f"fw_obj_free/{full_name}")

        rgba = rgba_from_spec(o)
        scale = [float(x) for x in o.get("scale", [1.0, 1.0, 1.0])]
        collision = o.get("collision", "coacd")
        has_collision = collision not in (False, "none")
        geom: Any = None

        if "box" in o:
            sx, sy, sz = o["box"]
            geom = body.add_geom(
                name=f"fw_obj_geom/{full_name}",
                type=mj.mjtGeom.mjGEOM_BOX,
                size=[sx * scale[0] * 0.5, sy * scale[1] * 0.5, sz * scale[2] * 0.5],
                rgba=rgba,
            )
        elif "cylinder" in o:
            r = float(o["cylinder"]["radius"])
            h = float(o["cylinder"]["height"])
            geom = body.add_geom(
                name=f"fw_obj_geom/{full_name}",
                type=mj.mjtGeom.mjGEOM_CYLINDER,
                size=[r * max(scale[0], scale[1]), h * scale[2] * 0.5, 0.0],
                rgba=rgba,
            )
        elif "sphere" in o:
            r = float(o["sphere"]["radius"])
            geom = body.add_geom(
                name=f"fw_obj_geom/{full_name}",
                type=mj.mjtGeom.mjGEOM_SPHERE,
                size=[r * max(scale), 0.0, 0.0],
                rgba=rgba,
            )
        elif "plane" in o:
            px, py = o["plane"]
            geom = body.add_geom(
                name=f"fw_obj_geom/{full_name}",
                type=mj.mjtGeom.mjGEOM_PLANE,
                size=[px * scale[0] * 0.5, py * scale[1] * 0.5, 0.1],
                rgba=rgba,
            )
        elif "file" in o:
            prepared = prepare_mujoco_asset(o["file"], collision=collision)
            if prepared["kind"] == "mjcf":
                a_spec = mj.MjSpec.from_file(prepared["path"])
                frame = body.add_frame(name=f"fw_asset_frame/{full_name}")
                spec.attach(a_spec, prefix=f"fw_asset/{full_name}/", frame=frame)
            else:
                mesh_name = f"fw_mesh/{full_name}"
                mesh = spec.add_mesh(name=mesh_name, file=prepared["path"])
                if scale != [1.0, 1.0, 1.0]:
                    mesh.scale = scale
                geom = body.add_geom(
                    name=f"fw_obj_geom/{full_name}",
                    type=mj.mjtGeom.mjGEOM_MESH,
                    meshname=mesh_name,
                    rgba=rgba,
                )

        if geom is not None:
            if o.get("mass") is not None:
                geom.mass = float(o["mass"])
            if not has_collision:
                geom.contype = 0
                geom.conaffinity = 0

    def _index_compiled_model(self) -> None:
        mj = self._ensure_mj()
        m, _ = self._require_model()
        self._obj_body_ids = {}
        self._robot_root_bodies = {}
        self._robot_link_bodies = {}
        self._robot_free_dofs = {}
        self._robot_joint_ids = {}
        self._robot_actuators = {}
        self._rayscene_dirty = True
        self._step_counter += 1

        for name in self._objects:
            bid = mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY, f"fw_obj/{name}")
            if bid >= 0:
                self._obj_body_ids[name] = int(bid)

        for ns, meta in self._robots_meta.items():
            prefix = f"{ns}/"
            root_bid = -1
            links: dict[str, int] = {}
            for bid in range(1, m.nbody):
                bname = mj.mj_id2name(m, mj.mjtObj.mjOBJ_BODY, bid) or ""
                if bname.startswith(prefix):
                    if root_bid < 0:
                        root_bid = bid
                    links[bname[len(prefix) :]] = int(bid)
            self._robot_root_bodies[ns] = root_bid
            self._robot_link_bodies[ns] = links

            free_dof: int | None = None
            jmap: dict[str, int] = {}
            for jid in range(m.njnt):
                jname = mj.mj_id2name(m, mj.mjtObj.mjOBJ_JOINT, jid) or ""
                if not jname.startswith(prefix):
                    continue
                short = jname[len(prefix) :]
                if m.jnt_type[jid] == mj.mjtJoint.mjJNT_FREE:
                    free_dof = int(m.jnt_dofadr[jid])
                else:
                    jmap[short] = int(jid)
            self._robot_free_dofs[ns] = free_dof
            self._robot_joint_ids[ns] = jmap

            amap: dict[tuple[str, str], int] = {}
            for aname, aentry in meta["robot"]["actuators"].items():
                for jname in aentry.get("joints") or []:
                    aid = mj.mj_name2id(m, mj.mjtObj.mjOBJ_ACTUATOR, f"{prefix}{aname}__{jname}")
                    if aid >= 0:
                        amap[(aname, jname)] = int(aid)
            self._robot_actuators[ns] = amap

    def _apply_held_commands(self) -> None:
        _, d = self._require_model()
        for ns, cmds in list(self._held_cmds.items()):
            robot = self._robots_meta[ns]["robot"]
            amap = self._robot_actuators.get(ns, {})
            for aname, payload in list(cmds.items()):
                entry = robot["actuators"].get(aname)
                if entry is None:
                    continue
                kind = entry["kind"]
                if kind == "base_twist":
                    lin, ang = payload
                    dof = self._robot_free_dofs.get(ns)
                    bid = self._robot_root_bodies.get(ns, -1)
                    if dof is not None and bid >= 0:
                        q_xyzw = quat_wxyz_to_xyzw(d.xquat[bid])
                        d.qvel[dof : dof + 3] = km.rotate(q_xyzw, lin)
                        d.qvel[dof + 3 : dof + 6] = km.rotate(q_xyzw, ang)
                    if not any(lin) and not any(ang):
                        del cmds[aname]
                elif kind in ("joint_position", "joint_velocity", "joint_effort"):
                    for jname, val in payload.items():
                        aid = amap.get((aname, jname))
                        if aid is not None:
                            d.ctrl[aid] = float(val)

    def step(self, dt: float) -> None:
        m, d = self._require_model()
        mj = self._ensure_mj()
        self._apply_held_commands()
        mj.mj_step(m, d)
        self._step_counter += 1

    def reset(self) -> None:
        self._held_cmds.clear()
        if self._model is None or self._data is None:
            return
        mj = self._ensure_mj()
        mj.mj_resetData(self._model, self._data)
        mj.mj_forward(self._model, self._data)
        self._step_counter += 1

    def shutdown(self) -> None:
        self._close_renderers()
        self._model = None
        self._data = None
        self._rayscene = None
        self._rayscene_dirty = False

    def _move_object_in_place(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> None:
        if self._model is None or self._data is None:
            return
        bid = self._obj_body_ids.get(name)
        if bid is None:
            return
        self._model.body_pos[bid] = position
        if rotation is not None or yaw is not None:
            self._model.body_quat[bid] = euler_deg_to_wxyz(rotation, yaw)
        self._ensure_mj().mj_forward(self._model, self._data)
        self._rayscene_dirty = True
        self._step_counter += 1

    def export_state(self, t_ns: int) -> SceneState:
        m, d = self._require_model()

        obj_poses: dict[str, BodyPose] = {}
        for name, bid in self._obj_body_ids.items():
            obj_poses[name] = BodyPose(
                position=d.xpos[bid].tolist(),
                orientation=quat_wxyz_to_xyzw(d.xquat[bid]),
            )

        robots: dict[str, RobotState] = {}
        for ns in self._robots_meta:
            bid = self._robot_root_bodies.get(ns, -1)
            if bid >= 0:
                pos = d.xpos[bid].tolist()
                quat = quat_wxyz_to_xyzw(d.xquat[bid])
                # MuJoCo cvel is [ang(3), lin(3)] in world-oriented frame at subtree CoM
                ang = d.cvel[bid, :3].tolist()
                lin = d.cvel[bid, 3:6].tolist()
            else:
                pos, quat, lin, ang = [0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [0.0, 0.0, 0.0], [0.0, 0.0, 0.0]

            jpos: dict[str, float] = {}
            jvel: dict[str, float] = {}
            for jname, jid in self._robot_joint_ids.get(ns, {}).items():
                jpos[jname] = float(d.qpos[int(m.jnt_qposadr[jid])])
                jvel[jname] = float(d.qvel[int(m.jnt_dofadr[jid])])

            link_poses = {
                lname: BodyPose(position=d.xpos[b_idx].tolist(), orientation=quat_wxyz_to_xyzw(d.xquat[b_idx]))
                for lname, b_idx in self._robot_link_bodies.get(ns, {}).items()
            }

            robots[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose(position=pos, orientation=quat),
                linear_vel=lin,
                angular_vel=ang,
                joint_positions=jpos,
                joint_velocities=jvel,
                link_poses=link_poses,
            )
        return SceneState(t_ns=t_ns, objects=obj_poses, robots=robots)

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        if self._model is None or self._data is None:
            return None
        bid = self._robot_link_bodies.get(ns, {}).get(link, -1) if link else -1
        if bid < 0:
            bid = self._robot_root_bodies.get(ns, -1)
        if bid < 0:
            return None
        return np.asarray(self._data.xpos[bid], dtype=float).copy(), np.asarray(
            quat_wxyz_to_xyzw(self._data.xquat[bid]), dtype=float
        )

    def cast_lidar(
        self, origin: list[float], directions: np.ndarray, exclude_body: int = -1, cutoff: float = 100.0
    ) -> np.ndarray:
        """Batch raycast using MuJoCo's native `mj_multiRay`. Returns distances (m; -1 for miss)."""
        dist, _ = self._multi_ray(origin, directions, exclude_body, cutoff)
        return dist

    def _multi_ray(
        self, origin: Any, directions: np.ndarray, exclude_body: int, cutoff: float
    ) -> tuple[np.ndarray, np.ndarray]:
        m, d = self._require_model()
        mj = self._ensure_mj()
        dirs = np.ascontiguousarray(directions, dtype=np.float64)
        nray = dirs.shape[0]
        geomid = np.full(nray, -1, dtype=np.int32)
        dist = np.full(nray, -1.0, dtype=np.float64)
        origin_arr = np.asarray(origin, dtype=np.float64)
        vec_arr = dirs.reshape(-1)
        try:
            mj.mj_multiRay(
                m, d, origin_arr, vec_arr, None, True, int(exclude_body), geomid, dist, None, nray, float(cutoff)
            )
        except TypeError:
            mj.mj_multiRay(m, d, origin_arr, vec_arr, None, True, int(exclude_body), geomid, dist, nray, float(cutoff))
        return dist, geomid

    def _cast_through_own(
        self,
        origin: np.ndarray,
        direction: np.ndarray,
        initial_dist: float,
        initial_body: int,
        own: set[int],
        rmax: float,
    ) -> float:
        """Continue a ray through at most 8 bodies belonging to `own`, returning total distance or -1."""
        assert self._model is not None and self._data is not None
        mj = self._ensure_mj()
        body_of = np.asarray(self._model.geom_bodyid)
        gid = np.zeros(1, dtype=np.int32)
        travelled, body = float(initial_dist), int(initial_body)
        for _ in range(8):
            start = origin + direction * (travelled + 1e-4)
            r = float(mj.mj_ray(self._model, self._data, start, direction, None, True, body, gid))
            if r < 0 or travelled + r > rmax:
                return -1.0
            travelled += r + 1e-4
            body = int(body_of[gid[0]])
            if body not in own:
                return travelled
        return -1.0

    def _should_use_warp_lidar(self) -> bool:
        """Use the shared Warp GPU RayScene on MuJoCo when `warp-lang` + CUDA GPU is available (or forced)."""
        if self._use_warp is False:
            return False
        if self._warp_checked is not None:
            return self._warp_checked
        if importlib.util.find_spec("warp") is None:
            self._warp_checked = False
            return False
        if self._use_warp is True:
            self._warp_checked = True
            return True
        try:
            import warp as wp  # pyright: ignore[reportMissingImports]

            wp.init()
            self._warp_checked = bool(wp.is_cuda_available())
        except Exception:
            self._warp_checked = False
        return self._warp_checked

    def _build_warp_rayscene(self) -> None:
        """Build/refresh the shared Warp `RayScene` from the compiled `MjModel` collision geoms."""
        if self._model is None or self._data is None:
            return
        from ... import rayscene as rs

        mj = self._ensure_mj()
        robot_bodies: dict[str, set[int]] = {}
        for ns in self._robots_meta:
            own = set(self._robot_link_bodies.get(ns, {}).values())
            root = self._robot_root_bodies.get(ns, -1)
            if root >= 0:
                own.add(root)
            if own:
                robot_bodies[ns] = own
        static_parts, robot_specs = _mujoco_extract_warp_meshes(mj, self._model, self._data, robot_bodies)
        try:
            if self._rayscene is None:
                self._rayscene = rs.RayScene(lambda msg, level="info": getattr(logger, level, logger.info)(msg))
            self._rayscene.build_meshes(static_parts, robot_specs)
            self._rayscene_dirty = False
            self._step_counter += 1
        except Exception as err:
            logger.warning("mujoco: failed to build Warp RayScene (%s); falling back to CPU mj_multiRay", err)
            self._rayscene = None
            self._warp_checked = False

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: Any = None) -> np.ndarray | None:
        """Cast `lidar`'s current scan rays (static, rolling Livox, or multi-origin `height_scanner`).

        Uses the shared GPU Warp `RayScene` automatically when CUDA Warp is available, otherwise MuJoCo's native
        CPU `mj_multiRay`/`mj_ray`. Honors `lidar.self_occlusion` identically on both paths.
        """
        if self._model is None or self._data is None:
            return None
        entry = self.sensor_entries(ns).get(name) or {}
        pose = self.link_pose(ns, entry.get("frame"))
        if pose is None:
            return None
        p, q = pose
        if self._should_use_warp_lidar():
            if self._rayscene is None or self._rayscene_dirty:
                self._build_warp_rayscene()
            if self._rayscene is not None and hasattr(lidar, "cast_on_rayscene"):
                return lidar.cast_on_rayscene(self._rayscene, p, q, self._step_counter, rng=rng)
        if hasattr(lidar, "next_cpu_rays"):
            origins_local, dirs_local = lidar.next_cpu_rays(rng)
            lidar.last_frame_q = q
        else:
            origins_local, dirs_local = None, lidar.dirs

        own = set(self._robot_link_bodies.get(ns, {}).values())
        root = self._robot_root_bodies.get(ns, -1)
        if root >= 0:
            own.add(root)
        self_occ = bool(getattr(lidar, "self_occlusion", False))
        exclude_single = -1 if (self_occ or len(own) != 1) else next(iter(own))

        if origins_local is None:
            dirs = rotate_many(q, dirs_local)
            dist, geomid = self._multi_ray(p, dirs, exclude_single, lidar.rmax)
            if not self_occ and len(own) > 1:
                body_of = np.asarray(self._model.geom_bodyid)
                hit = geomid >= 0
                self_hit = np.zeros(len(dist), dtype=bool)
                self_hit[hit] = np.isin(body_of[geomid[hit]], list(own))
                for i in np.flatnonzero(self_hit):
                    dist[i] = self._cast_through_own(
                        p, dirs[i], float(dist[i]), int(body_of[geomid[i]]), own, lidar.rmax
                    )
        else:
            mj = self._ensure_mj()
            q_align = align_quat(q, getattr(lidar, "align", "yaw"))
            world_origins = np.ascontiguousarray(p + rotate_many(q_align, origins_local), dtype=np.float64)
            world_dirs = np.ascontiguousarray(rotate_many(q_align, dirs_local), dtype=np.float64)
            nray = len(world_dirs)
            dist = np.full(nray, -1.0, dtype=np.float64)
            body_of = np.asarray(self._model.geom_bodyid)
            gid = np.zeros(1, dtype=np.int32)
            for i in range(nray):
                o_i, d_i = world_origins[i], world_dirs[i]
                r = float(mj.mj_ray(self._model, self._data, o_i, d_i, None, True, exclude_single, gid))
                if r < 0 or r > lidar.rmax:
                    continue
                if not self_occ and len(own) > 1 and int(body_of[gid[0]]) in own:
                    r = self._cast_through_own(o_i, d_i, r, int(body_of[gid[0]]), own, lidar.rmax)
                if 0 <= r <= lidar.rmax:
                    dist[i] = r

        ranges = np.where((dist < 0) | (dist < lidar.rmin) | (dist > lidar.rmax), np.inf, dist)
        return ranges.astype(np.float32)

    def _renderer(self, width: int, height: int, depth: bool) -> Any:
        assert self._model is not None
        key = (int(width), int(height), bool(depth))
        renderer = self._renderers.get(key)
        if renderer is None:
            mj = self._ensure_mj()
            if key[0] > self._model.vis.global_.offwidth:
                self._model.vis.global_.offwidth = key[0]
            if key[1] > self._model.vis.global_.offheight:
                self._model.vis.global_.offheight = key[1]
            renderer = mj.Renderer(self._model, height=key[1], width=key[0])
            if depth:
                renderer.enable_depth_rendering()
            self._renderers[key] = renderer
        return renderer

    def _render(self, view_spec: dict[str, Any], width: int, height: int, depth: bool) -> np.ndarray | None:
        if self._model is None or self._data is None:
            return None
        mj = self._ensure_mj()
        pose = resolve_view_pose(self, view_spec)
        if pose is None:
            return None
        eye, target, _ = pose
        renderer = self._renderer(width, height, depth)

        cam = mj.MjvCamera()
        cam.type = mj.mjtCamera.mjCAMERA_FREE
        diff = eye - target
        dist = float(np.linalg.norm(diff))
        cam.lookat[:] = target
        cam.distance = max(dist, 0.05)
        horiz = math.hypot(float(diff[0]), float(diff[1]))
        cam.azimuth = math.degrees(math.atan2(-float(diff[1]), -float(diff[0])))
        cam.elevation = -math.degrees(math.atan2(float(diff[2]), max(horiz, 1e-6)))

        # fovy is the model's (global) vertical fov: set it for every render, as fw's fov is horizontal
        fov = view_spec.get("fov")
        fovy = vertical_fov(float(fov), int(width), int(height)) if fov is not None else self._default_fovy
        self._model.vis.global_.fovy = fovy

        renderer.update_scene(self._data, camera=cam)
        return np.asarray(renderer.render())

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        img = self._render(view_spec, width, height, depth=False)
        return None if img is None else ViewFrame(rgb=img.astype(np.uint8, copy=False), t_ns=t_ns)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        kind = entry["kind"]
        if kind not in ("camera", "depth") or self._model is None or self._data is None:
            return None
        mj = self._ensure_mj()
        cam_id = mj.mj_name2id(self._model, mj.mjtObj.mjOBJ_CAMERA, sensor_camera_name(ns, name))
        if cam_id < 0:
            return None
        w, h = int(self._model.cam_resolution[cam_id][0]), int(self._model.cam_resolution[cam_id][1])
        renderer = self._renderer(w, h, depth=kind == "depth")
        renderer.update_scene(self._data, camera=int(cam_id))
        img = np.asarray(renderer.render())
        if kind == "camera":
            return SensorFrame("camera", img.astype(np.uint8, copy=False), t_ns)
        far = float(self._model.stat.extent) * float(self._model.vis.map.zfar)
        d = np.asarray(img, dtype=np.float32)
        d = np.where((d <= 0) | (d >= 0.999 * far), np.inf, d).astype(np.float32)
        return SensorFrame("depth", d, t_ns)


def _mujoco_geom_shape(mj: Any, m: Any, gid: int) -> tuple[np.ndarray, np.ndarray] | None:
    """Convert one MuJoCo geom into `(vertices, triangles)` in the geom's own local frame."""
    from ... import rayscene as rs

    gtype = int(m.geom_type[gid])
    sz = m.geom_size[gid]
    if gtype == int(mj.mjtGeom.mjGEOM_PLANE):
        hx = float(sz[0]) if float(sz[0]) > 0.0 else rs.PLANE_HALF
        hy = float(sz[1]) if float(sz[1]) > 0.0 else rs.PLANE_HALF
        v = np.array([[-hx, -hy, 0.0], [hx, -hy, 0.0], [hx, hy, 0.0], [-hx, hy, 0.0]], dtype=float)
        return v, np.array([[0, 1, 2], [0, 2, 3]], dtype=np.int32)
    if gtype == int(mj.mjtGeom.mjGEOM_SPHERE):
        return rs.sphere(float(sz[0]))
    if gtype == int(mj.mjtGeom.mjGEOM_CAPSULE):
        return rs.capsule(float(sz[0]), float(2.0 * sz[1]), "Z")
    if gtype == int(mj.mjtGeom.mjGEOM_ELLIPSOID):
        v, t = rs.sphere(1.0)
        return v * np.array([float(sz[0]), float(sz[1]), float(sz[2])], dtype=float), t
    if gtype == int(mj.mjtGeom.mjGEOM_CYLINDER):
        return rs.cylinder(float(sz[0]), float(2.0 * sz[1]), "Z")
    if gtype == int(mj.mjtGeom.mjGEOM_BOX):
        return rs.box((float(sz[0]), float(sz[1]), float(sz[2])))
    if gtype == int(mj.mjtGeom.mjGEOM_MESH):
        mid = int(m.geom_dataid[gid])
        if mid < 0:
            return None
        vadr, vnum = int(m.mesh_vertadr[mid]), int(m.mesh_vertnum[mid])
        fadr, fnum = int(m.mesh_faceadr[mid]), int(m.mesh_facenum[mid])
        if vnum <= 0 or fnum <= 0:
            return None
        v = np.asarray(m.mesh_vert[vadr : vadr + vnum], dtype=float).reshape(-1, 3).copy()
        t = np.asarray(m.mesh_face[fadr : fadr + fnum], dtype=np.int32).reshape(-1, 3).copy()
        return v, t
    return None


def _mujoco_extract_warp_meshes(
    mj: Any,
    m: Any,
    d: Any,
    robot_bodies: dict[str, set[int]],
) -> tuple[list[tuple[np.ndarray, np.ndarray]], dict[str, tuple[list[tuple[np.ndarray, np.ndarray, int]], Any]]]:
    """Extract `(static_parts, robot_specs)` from a compiled `MjModel`/`MjData` for `rayscene.RayScene.build_meshes`."""
    body_to_ns: dict[int, str] = {}
    for ns, bids in robot_bodies.items():
        for bid in bids:
            body_to_ns[int(bid)] = ns

    static_parts: list[tuple[np.ndarray, np.ndarray]] = []
    dyn_groups: dict[str, list[tuple[np.ndarray, np.ndarray, int]]] = {}
    dyn_body_lists: dict[str, list[int]] = {}
    dyn_body_index: dict[str, dict[int, int]] = {}

    for gid in range(int(m.ngeom)):
        if int(m.geom_contype[gid]) == 0 and int(m.geom_conaffinity[gid]) == 0:
            continue
        shape = _mujoco_geom_shape(mj, m, gid)
        if shape is None:
            continue
        v, t = shape
        bid = int(m.geom_bodyid[gid])
        owner = body_to_ns.get(bid)
        if owner is None and int(m.body_weldid[bid]) == 0:
            # Static geom rigidly attached to world: bake into single world-frame static BVH
            gpos = np.asarray(d.geom_xpos[gid], dtype=float)
            gmat = np.asarray(d.geom_xmat[gid], dtype=float).reshape(3, 3)
            static_parts.append((v @ gmat.T + gpos, t))
            continue
        group_key = owner if owner is not None else "__dyn_objects"
        bidx_map = dyn_body_index.setdefault(group_key, {})
        blist = dyn_body_lists.setdefault(group_key, [])
        if bid not in bidx_map:
            bidx_map[bid] = len(blist)
            blist.append(bid)
        li = bidx_map[bid]
        gpos_local = np.asarray(m.geom_pos[gid], dtype=float)
        gquat_xyzw = quat_wxyz_to_xyzw(m.geom_quat[gid])
        v_body = rotate_many(gquat_xyzw, v) + gpos_local
        dyn_groups.setdefault(group_key, []).append((v_body, t, li))

    robot_specs: dict[str, tuple[list[tuple[np.ndarray, np.ndarray, int]], Any]] = {}
    for key, parts in dyn_groups.items():
        bids_arr = np.asarray(dyn_body_lists[key], dtype=np.int64)

        def _get_tf(_data: Any = d, _bids: np.ndarray = bids_arr) -> np.ndarray:
            pos = np.asarray(_data.xpos[_bids], dtype=np.float32)
            qw = np.asarray(_data.xquat[_bids], dtype=np.float32)
            qxyzw = np.stack([qw[:, 1], qw[:, 2], qw[:, 3], qw[:, 0]], axis=1)
            return np.ascontiguousarray(np.concatenate([pos, qxyzw], axis=1), dtype=np.float32)

        robot_specs[key] = (parts, _get_tf)
    return static_parts, robot_specs
