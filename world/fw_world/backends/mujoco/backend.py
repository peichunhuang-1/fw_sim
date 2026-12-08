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

import ctypes.util
import math
import os
import sys
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import views as view_math
from ...core.asset_cache import prepare_mujoco_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, ViewFrame
from ..base import (
    SceneBackedSimBackend,
    euler_deg_to_wxyz,
    quat_wxyz_to_xyzw,
    rgba_from_spec,
    yaw_deg_to_wxyz,
)

MUJOCO_CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="rebuild_on_pause",
    views_stream=("mjpeg_http",),
    model_formats=(".urdf", ".xml", ".mjcf"),
    sensors=("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar"),
    particles=False,
)

DEFAULT_GAINS = {
    "joint_velocity": (0.0, 50.0),
    "joint_position": (200.0, 20.0),
    "joint_effort": (0.0, 0.0),
}


def configure_headless_gl() -> str | None:
    """Configure `MUJOCO_GL` for headless Linux before importing `mujoco`.

    On Linux without `DISPLAY`/`WAYLAND_DISPLAY` (e.g. SSH, Remote VS Code, containers), MuJoCo's
    default GLFW backend fails because X11 has no display. Prefer hardware/Mesa `egl`, falling back
    to `osmesa` when `libEGL` is unavailable. Respects any explicit `MUJOCO_GL` set by the user.
    """
    existing = os.environ.get("MUJOCO_GL", "").strip()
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
    os.environ["MUJOCO_GL"] = choice
    return choice


class MuJoCoBackend(SceneBackedSimBackend):
    """SimBackend powered by Google DeepMind MuJoCo (`mujoco` >= 3.2)."""

    backend_name = "mujoco"
    render_backend_name = "mujoco"

    def __init__(self, *, mujoco_module: Any | None = None) -> None:
        super().__init__()
        self._mj = mujoco_module
        self._model: Any | None = None
        self._data: Any | None = None
        self._renderers: dict[tuple[int, int], Any] = {}
        self._obj_body_ids: dict[str, int] = {}
        self._robot_root_bodies: dict[str, int] = {}
        self._robot_free_dofs: dict[str, int | None] = {}
        self._robot_joint_ids: dict[str, dict[str, int]] = {}  # ns -> {joint_name: jnt_id}
        self._robot_actuators: dict[str, dict[tuple[str, str], int]] = {}  # ns -> {(act_name, joint_name): act_id}

    def capabilities(self) -> BackendCapabilities:
        return MUJOCO_CAPABILITIES

    def _prim_prefix(self) -> str:
        return "/MuJoCo"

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

    def _build_scene(self) -> None:
        mj = self._ensure_mj()
        self._close_renderers()

        spec = mj.MjSpec()
        spec.modelname = str(self._world_ir.get("name", "fw_sim"))
        spec.option.timestep = float(self._world_ir.get("physics_dt", 0.002))
        spec.option.gravity = [0.0, 0.0, -9.81]
        # Ensure offscreen framebuffer can accommodate standard viewer resolutions
        spec.visual.global_.offwidth = max(1280, int(spec.visual.global_.offwidth))
        spec.visual.global_.offheight = max(720, int(spec.visual.global_.offheight))

        # Overhead lighting
        light = spec.worldbody.add_light()
        light.pos = [0.0, 0.0, 8.0]
        light.dir = [0.0, 0.0, -1.0]
        light.diffuse = [0.85, 0.85, 0.85]

        # Ground plane with subtle checkerboard texture
        if self._world_ir.get("ground", True):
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

        # Scene objects (box, cylinder, sphere, plane, file mesh/MJCF, and recursive group)
        for name, o in self._objects.items():
            self._add_object_to_spec(mj, spec, spec.worldbody, name, o)

        # Robots (URDF or MJCF) attached via namespaced frames
        for ns, meta in self._robots_meta.items():
            robot = meta["robot"]
            model_path = robot["model"]
            r_spec = mj.MjSpec.from_file(model_path)
            # Strip fixed=False root freejoint handling: add a freejoint on the first child body if none exists
            first_body = r_spec.worldbody.first_body()
            if first_body is not None and not first_body.joints:
                first_body.add_freejoint(name="root_free")
            # Ensure actuator entries exist for declared joint actuators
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

            frame = spec.worldbody.add_frame(
                name=f"fw_frame/{ns}",
                pos=list(meta["position"]),
                quat=yaw_deg_to_wxyz(float(meta["yaw"])),
            )
            spec.attach(r_spec, prefix=f"{ns}/", frame=frame)

        self._model = spec.compile()
        self._data = mj.MjData(self._model)
        mj.mj_forward(self._model, self._data)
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
        m = self._model
        assert m is not None
        self._obj_body_ids = {}
        self._robot_root_bodies = {}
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
            for bid in range(1, m.nbody):
                bname = mj.mj_id2name(m, mj.mjtObj.mjOBJ_BODY, bid) or ""
                if bname.startswith(prefix):
                    root_bid = bid
                    break
            self._robot_root_bodies[ns] = root_bid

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
        assert self._data is not None and self._model is not None
        d = self._data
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
        if self._model is None or self._data is None:
            raise RuntimeError("MuJoCoBackend has not been started")
        mj = self._ensure_mj()
        self._apply_held_commands()
        mj.mj_step(self._model, self._data)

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
        assert self._model is not None and self._data is not None
        m, d = self._model, self._data
        mj = self._ensure_mj()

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

            link_poses: dict[str, BodyPose] = {}
            prefix = f"{ns}/"
            for b_idx in range(1, m.nbody):
                bname = mj.mj_id2name(m, mj.mjtObj.mjOBJ_BODY, b_idx) or ""
                if bname.startswith(prefix):
                    link_poses[bname[len(prefix) :]] = BodyPose(
                        position=d.xpos[b_idx].tolist(),
                        orientation=quat_wxyz_to_xyzw(d.xquat[b_idx]),
                    )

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
        mj = self._ensure_mj()
        bid = -1
        if link:
            bid = mj.mj_name2id(self._model, mj.mjtObj.mjOBJ_BODY, f"{ns}/{link}")
        if bid < 0:
            bid = self._robot_root_bodies.get(ns, -1)
        if bid < 0:
            return None
        return np.asarray(self._data.xpos[bid], dtype=float).copy(), np.asarray(
            quat_wxyz_to_xyzw(self._data.xquat[bid]), dtype=float
        )

    def cast_lidar(self, origin: list[float], directions: np.ndarray, exclude_body: int = -1) -> np.ndarray:
        """Batch raycast using MuJoCo's native `mj_multiRay`. Returns distances (m; -1 for miss)."""
        assert self._model is not None and self._data is not None
        mj = self._ensure_mj()
        dirs = np.ascontiguousarray(directions, dtype=np.float64)
        nray = dirs.shape[0]
        geomid = np.full(nray, -1, dtype=np.int32)
        dist = np.full(nray, -1.0, dtype=np.float64)
        origin_arr = np.asarray(origin, dtype=np.float64)
        vec_arr = dirs.reshape(-1)
        try:
            # MuJoCo 3.3+ / 4.x signature includes optional `normal` output buffer
            mj.mj_multiRay(
                self._model,
                self._data,
                origin_arr,
                vec_arr,
                None,
                True,
                int(exclude_body),
                geomid,
                dist,
                None,
                nray,
                100.0,
            )
        except TypeError:
            # Older MuJoCo 3.2 signature without `normal`
            mj.mj_multiRay(
                self._model,
                self._data,
                origin_arr,
                vec_arr,
                None,
                True,
                int(exclude_body),
                geomid,
                dist,
                nray,
                100.0,
            )
        return dist

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        if self._model is None or self._data is None:
            return None
        mj = self._ensure_mj()
        frame = None
        if view_spec.get("follow"):
            frame = self.link_pose(view_spec["follow"], view_spec.get("link"))
            if frame is None:
                return None
        eye, target, up, forward = view_math.view_pose(view_spec, frame)
        eye, target, _ = view_math.safe_look(eye, target, up, forward)

        key = (int(width), int(height))
        renderer = self._renderers.get(key)
        if renderer is None:
            if key[0] > self._model.vis.global_.offwidth:
                self._model.vis.global_.offwidth = key[0]
            if key[1] > self._model.vis.global_.offheight:
                self._model.vis.global_.offheight = key[1]
            renderer = mj.Renderer(self._model, height=key[1], width=key[0])
            self._renderers[key] = renderer

        cam = mj.MjvCamera()
        cam.type = mj.mjtCamera.mjCAMERA_FREE
        diff = eye - target
        dist = float(np.linalg.norm(diff))
        cam.lookat[:] = target
        cam.distance = max(dist, 0.05)
        horiz = math.hypot(float(diff[0]), float(diff[1]))
        # MuJoCo free camera azimuth points from eye toward lookat (deg), elevation is negative when looking down
        cam.azimuth = math.degrees(math.atan2(-float(diff[1]), -float(diff[0])))
        cam.elevation = -math.degrees(math.atan2(float(diff[2]), max(horiz, 1e-6)))

        renderer.update_scene(self._data, camera=cam)
        rgb = np.asarray(renderer.render(), dtype=np.uint8)
        return ViewFrame(rgb=rgb, t_ns=t_ns)
