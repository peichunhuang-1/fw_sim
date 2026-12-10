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

import logging
import math
from typing import Any

import numpy as np

from ... import kinematics as km
from ...core.asset_cache import prepare_mujoco_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, SensorFrame, ViewFrame
from ... import protocol
from ...core.sensor_math import rotate_many, vertical_fov
from ..base import (
    SceneBackedSimBackend,
    configure_headless_gl as _configure_headless_gl_var,
    euler_deg_to_wxyz,
    quat_wxyz_to_xyzw,
    resolve_view_pose,
    rgba_from_spec,
    yaw_deg_to_wxyz,
)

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

    def __init__(self, *, mujoco_module: Any | None = None) -> None:
        super().__init__()
        self._mj = mujoco_module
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
                    logger.warning("mujoco: %s has no body %r for %s; the camera sits on its base", meta["ns"], e["frame"], name)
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

    def reset(self) -> None:
        self._held_cmds.clear()
        if self._model is None or self._data is None:
            return
        mj = self._ensure_mj()
        mj.mj_resetData(self._model, self._data)
        mj.mj_forward(self._model, self._data)

    def shutdown(self) -> None:
        self._close_renderers()
        self._model = None
        self._data = None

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

    def lidar_ranges(self, ns: str, name: str, lidar: Any) -> np.ndarray | None:
        """`lidar.dirs` cast from the lidar's frame with `mj_multiRay`; a ray that meets the robot itself goes on
        through it (as Isaac's rayscene leaves the robot out), so a lidar inside its own hull still sees the world."""
        if self._model is None or self._data is None:
            return None
        entry = self.sensor_entries(ns).get(name) or {}
        pose = self.link_pose(ns, entry.get("frame"))
        if pose is None:
            return None
        p, q = pose
        dirs = rotate_many(q, lidar.dirs)
        dist, geomid = self._multi_ray(p, dirs, -1, lidar.rmax)
        own = set(self._robot_link_bodies.get(ns, {}).values())
        root = self._robot_root_bodies.get(ns, -1)
        if root >= 0:
            own.add(root)
        if own:
            body_of = np.asarray(self._model.geom_bodyid)
            hit = geomid >= 0
            self_hit = np.zeros(len(dist), dtype=bool)
            self_hit[hit] = np.isin(body_of[geomid[hit]], list(own))
            if self_hit.any():
                mj = self._ensure_mj()
                gid = np.zeros(1, dtype=np.int32)
                for i in np.flatnonzero(self_hit):
                    travelled, body = float(dist[i]), int(body_of[geomid[i]])
                    dist[i] = -1.0
                    for _ in range(8):  # through at most 8 of its own bodies
                        start = p + dirs[i] * (travelled + 1e-4)
                        r = float(mj.mj_ray(self._model, self._data, start, dirs[i], None, True, body, gid))
                        if r < 0 or travelled + r > lidar.rmax:
                            break
                        travelled += r + 1e-4
                        body = int(body_of[gid[0]])
                        if body not in own:
                            dist[i] = travelled
                            break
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
