"""MuJoCoBackend: MuJoCo's physics, renderer and rays.

The scene is composed with `mujoco.MjSpec` and compiled as a whole (milliseconds), so an edit builds it again; moving an
object only moves its body. MuJoCo's quaternions are (w, x, y, z), fw_sim's (x, y, z, w).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from functools import partial
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import protocol
from ... import rayscene as rs
from ...core.asset_cache import prepare_mujoco_asset
from ...core.interfaces import BackendCapabilities, BodyPose, RobotState, SceneState, SensorFrame, ViewFrame
from ...core.scene import Instance
from ...core.sensor_math import rotate_many, vertical_fov
from ..base import (
    SceneBackedSimBackend,
    WarpLidars,
    configure_headless_gl,
    object_quat,
    quat_wxyz_to_xyzw,
    quat_xyzw_to_wxyz,
    resolve_view_pose,
    rgba_from_spec,
)

CAPABILITIES = BackendCapabilities(
    hot_edit_topology="rebuild_on_pause",
    views_stream=("h264_http", "mjpeg_http"),
    model_formats=(".urdf", ".xml", ".mjcf"),
    asset_model_key="mujoco",
    mesh_formats=(".obj", ".stl", ".glb", ".gltf"),
    keeps_colors="MJCF: one rgba per geom (imported assets: a geom per colour); a bare mesh: one colour",
    keeps_textures="no (baked to face colours on import)",
    collision_approx="MJCF: its collision geoms (box / hull / CoACD parts); a bare mesh: its convex hull",
)

# (stiffness, damping) of a joint actuator whose robot.yaml gives none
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


class _Robot:
    """Where one robot is in the compiled model: indices into MjModel and MjData."""

    def __init__(self, mj: Any, m: Any, inst: Instance) -> None:
        prefix = f"{inst.ns}/"

        def named(kind: Any, count: int) -> dict[str, int]:
            names = ((mj.mj_id2name(m, kind, i) or "", i) for i in range(count))
            return {name[len(prefix) :]: i for name, i in names if name.startswith(prefix)}

        self.links = named(mj.mjtObj.mjOBJ_BODY, m.nbody)  # the base first: bodies are numbered from the root
        self.base = next(iter(self.links.values()), -1)
        self.bodies = np.array(sorted(self.links.values()), dtype=np.int32)
        joints = named(mj.mjtObj.mjOBJ_JOINT, m.njnt)
        free = [j for j in joints.values() if m.jnt_type[j] == mj.mjtJoint.mjJNT_FREE]
        self.base_dof = int(m.jnt_dofadr[free[0]]) if free else None  # of the base's free joint
        self.qpos = {n: int(m.jnt_qposadr[j]) for n, j in joints.items() if j not in free}
        self.qvel = {n: int(m.jnt_dofadr[j]) for n, j in joints.items() if j not in free}
        self.ctrl = named(mj.mjtObj.mjOBJ_ACTUATOR, m.nu)  # "<actuator>__<joint>"


class MuJoCoBackend(SceneBackedSimBackend):
    backend_name = "mujoco"
    render_backend_name = "mujoco"
    prim_root = "/MuJoCo"

    def __init__(self, *, mujoco_module: Any | None = None, use_warp: bool = True) -> None:
        """use_warp: cast the lidars' rays on the GPU, where warp and a CUDA GPU are there."""
        super().__init__()
        self._mj = mujoco_module
        self._model: Any = None
        self._data: Any = None
        self._renderers: dict[tuple[int, int, bool], Any] = {}  # (width, height, depth) -> mujoco.Renderer
        self._default_fovy = 45.0
        self._objects: dict[str, int] = {}  # object -> its body
        self._robots: dict[str, _Robot] = {}
        self._vel6 = np.zeros(6)  # mj_objectVelocity's and mj_objectAcceleration's result
        self._accelerations_at = -1  # the step whose body accelerations are computed
        self._lidars = WarpLidars(self._shapes, self.warn_once, gpu_only=True)
        self._lidars.off = not use_warp
        self._steps = 0  # counts every change of where things are

    def capabilities(self) -> BackendCapabilities:
        return CAPABILITIES

    def _ensure_mj(self) -> Any:
        if self._mj is None:
            configure_headless_gl("MUJOCO_GL")
            try:
                import mujoco  # pyright: ignore[reportMissingImports]
            except ImportError as e:
                raise RuntimeError("the MuJoCo backend needs the mujoco package (pip install 'mujoco>=3.2')") from e
            self._mj = mujoco
        return self._mj

    def _close_renderers(self) -> None:
        for r in self._renderers.values():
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

    def _add_robot_to_spec(self, mj: Any, spec: Any, inst: Instance) -> None:
        robot = inst.robot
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
        self._add_sensor_cameras(mj, r_spec, robot)
        frame = spec.worldbody.add_frame(
            name=f"fw_frame/{inst.ns}",
            pos=inst.position,
            quat=quat_xyzw_to_wxyz(object_quat({"yaw": inst.yaw})),
        )
        spec.attach(r_spec, prefix=f"{inst.ns}/", frame=frame)

    @staticmethod
    def _add_sensor_cameras(mj: Any, r_spec: Any, robot: dict[str, Any]) -> None:
        """Each camera / depth as a MuJoCo camera fixed on its frame's body, with its intrinsics (protocol.camera_model):
        it moves exactly as the link does (roll included) and renders the pinhole CameraInfo publishes."""
        for name, e in robot["sensors"].items():
            if e["kind"] not in ("camera", "depth"):
                continue
            body = r_spec.body(e["frame"]) if e.get("frame") else r_spec.worldbody.first_body()
            if body is None:  # Instance.build says so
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
        spec.modelname = self._world["name"]
        spec.option.timestep = self._world["physics_dt"]
        spec.option.gravity = list(self.gravity)
        # MuJoCo's default (Euler) integrates a stiff velocity servo's damping explicitly: a robot's wheels then shake
        # and it creeps away while it stands still
        spec.option.integrator = mj.mjtIntegrator.mjINT_IMPLICITFAST
        spec.visual.global_.offwidth = max(1280, int(spec.visual.global_.offwidth))
        spec.visual.global_.offheight = max(720, int(spec.visual.global_.offheight))

        light = spec.worldbody.add_light()
        light.pos = [0.0, 0.0, 8.0]
        light.dir = [0.0, 0.0, -1.0]
        light.diffuse = [0.85, 0.85, 0.85]

        if self._world["ground"]:
            self._add_ground_plane(mj, spec)
        for name, o in self.objects.items():
            self._add_object_to_spec(mj, spec, spec.worldbody, name, o)
        for inst in self.instances.values():
            self._add_robot_to_spec(mj, spec, inst)

        m = self._model = spec.compile()
        self._data = mj.MjData(m)
        self._default_fovy = float(m.vis.global_.fovy)
        self._objects = {n: int(mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY, f"fw_obj/{n}")) for n in self.objects}
        self._robots = {ns: _Robot(mj, m, inst) for ns, inst in self.instances.items()}
        for ns, held in self._held.items():
            for actuator in held if ns in self._robots else ():
                self._write_controls(ns, actuator)
        self._moved(shapes_too=True)

    def _moved(self, shapes_too: bool = False) -> None:
        """Something was put somewhere else: what follows from where things are is computed again."""
        self._ensure_mj().mj_forward(self._model, self._data)
        self._steps += 1
        if shapes_too:
            self._lidars.changed()

    def _has_link(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].links

    def _has_joint(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].qpos

    def _add_object_to_spec(
        self,
        mj: Any,
        spec: Any,
        parent_body: Any,
        full_name: str,
        o: dict[str, Any],
    ) -> None:
        body = parent_body.add_body(
            name=f"fw_obj/{full_name}",
            pos=list(o["position"]),
            quat=quat_xyzw_to_wxyz(object_quat(o)),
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

    # -- stepping ----------------------------------------------------------------------------------
    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        super().set_command(ns, actuator, payload)
        self._write_controls(ns, actuator)

    def _write_controls(self, ns: str, actuator: str) -> None:
        """A joint command: MuJoCo holds it from here on."""
        if self.instance(ns).actuator(actuator)["kind"] != "base_twist":
            for joint, value in self._held[ns][actuator].items():
                self._data.ctrl[self._robots[ns].ctrl[f"{actuator}__{joint}"]] = value

    def _drive_bases(self) -> None:
        """A base told a twist has that velocity at every step. Told to stop, it does once and is then free again."""
        for ns, held in self._held.items():
            for actuator in [a for a in held if self.instance(ns).actuator(a)["kind"] == "base_twist"]:
                v, w = held[actuator]
                r = self._robots[ns]
                if r.base_dof is not None:
                    qvel, d = self._data.qvel, r.base_dof
                    qvel[d : d + 3] = km.rotate(quat_wxyz_to_xyzw(self._data.xquat[r.base]), v)
                    qvel[d + 3 : d + 6] = w  # a free joint's angular velocity is in its body's own frame
                    self._ensure_mj().mj_fwdVelocity(self._model, self._data)
                if not any(v) and not any(w):
                    del held[actuator]

    def step(self, dt: float) -> None:
        """mj_step computes where the bodies are and then moves the joints, which leaves the bodies a step behind: its
        two halves the other way round leave everything at the time the step ends."""
        mj = self._ensure_mj()
        self._drive_bases()
        mj.mj_step2(self._model, self._data)
        mj.mj_step1(self._model, self._data)
        self._steps += 1

    def reset(self) -> None:
        self._held.clear()
        self._ensure_mj().mj_resetData(self._model, self._data)
        self._moved()

    def shutdown(self) -> None:
        self._close_renderers()
        self._model = self._data = None

    def _move_object(self, name: str) -> None:
        m, body = self._model, self._objects[name]
        o = self.objects[name]
        p, q = o["position"], quat_xyzw_to_wxyz(object_quat(o))
        joint = int(m.body_jntadr[body])
        if joint >= 0:  # not static: where it is now, and where a reset puts it
            at = int(m.jnt_qposadr[joint])
            m.qpos0[at : at + 7] = self._data.qpos[at : at + 7] = [*p, *q]
            dof = int(m.jnt_dofadr[joint])
            self._data.qvel[dof : dof + 6] = 0.0
        else:
            m.body_pos[body], m.body_quat[body] = p, q
        self._moved(shapes_too=True)

    # -- what it knows -----------------------------------------------------------------------------
    def _pose(self, body: int) -> tuple[np.ndarray, np.ndarray]:
        w, x, y, z = self._data.xquat[body]
        return self._data.xpos[body].copy(), np.array([x, y, z, w])

    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> km.FrameState:
        mj, m, d, r = self._ensure_mj(), self._model, self._data, self._robots[ns]
        body = r.links[frame] if frame else r.base
        p, q = self._pose(body)
        mj.mj_objectVelocity(m, d, mj.mjtObj.mjOBJ_XBODY, body, self._vel6, 0)
        w, v = self._vel6[:3].copy(), self._vel6[3:].copy()
        if not acceleration:
            return km.FrameState(p, q, v, w)
        if self._accelerations_at != self._steps:
            mj.mj_rnePostConstraint(m, d)
            self._accelerations_at = self._steps
        mj.mj_objectAcceleration(m, d, mj.mjtObj.mjOBJ_XBODY, body, self._vel6, 0)
        # MuJoCo's accelerations are those of an accelerometer: standing still, it is accelerated upwards
        return km.FrameState(p, q, v, w, self._vel6[3:] + self.gravity, self._vel6[:3].copy())

    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        r, d = self._robots[ns], self._data
        return [float(d.qpos[r.qpos[j]]) for j in joints], [float(d.qvel[r.qvel[j]]) for j in joints]

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._robots.get(ns)
        body = -1 if r is None else r.links.get(link, -1) if link else r.base
        return None if body < 0 else self._pose(body)

    def export_state(self, t_ns: int) -> SceneState:
        def pose(body: int) -> BodyPose:
            p, q = self._pose(body)
            return BodyPose(p.tolist(), q.tolist())

        robots: dict[str, RobotState] = {}
        for ns, r in self._robots.items():
            s = self.frame_state(ns, None)
            positions, velocities = self.joint_state(ns, list(r.qpos))
            robots[ns] = RobotState(
                ns=ns,
                root_pose=pose(r.base),
                linear_vel=s.v.tolist(),
                angular_vel=s.w.tolist(),
                joint_positions=dict(zip(r.qpos, positions)),
                joint_velocities=dict(zip(r.qpos, velocities)),
                link_poses={name: pose(body) for name, body in r.links.items()},
            )
        return SceneState(t_ns=t_ns, objects={n: pose(b) for n, b in self._objects.items()}, robots=robots)

    # -- rays --------------------------------------------------------------------------------------
    def _multi_ray(
        self, origin: np.ndarray, directions: np.ndarray, exclude_body: int, cutoff: float
    ) -> tuple[np.ndarray, np.ndarray]:
        """(distances, geoms hit) along rays from one origin, in the world; -1: nothing within `cutoff`."""
        mj = self._ensure_mj()
        n = len(directions)
        geoms, dist = np.full(n, -1, dtype=np.int32), np.full(n, -1.0)
        normals = (None,) if "normal" in (mj.mj_multiRay.__doc__ or "") else ()  # an argument newer MuJoCos have
        vec = np.ascontiguousarray(directions, dtype=np.float64).reshape(-1)
        mj.mj_multiRay(
            self._model, self._data, origin, vec, None, True, exclude_body, geoms, dist, *normals, n, float(cutoff)
        )
        return dist, geoms

    def _cast_through_own(
        self, origin: np.ndarray, direction: np.ndarray, travelled: float, body: int, own: set[int], rmax: float
    ) -> float:
        """Where a ray that hit `body`, one of the robot's own, at `travelled` hits the first thing that is not (at most
        8 of its own on the way); -1: nothing within `rmax`."""
        mj, m = self._ensure_mj(), self._model
        geom = np.zeros(1, dtype=np.int32)
        for _ in range(8):
            start = origin + direction * (travelled + 1e-4)
            r = float(mj.mj_ray(m, self._data, start, direction, None, True, body, geom))
            if r < 0 or travelled + r > rmax:
                return -1.0
            travelled += r + 1e-4
            body = int(m.geom_bodyid[geom[0]])
            if body not in own:
                return travelled
        return -1.0

    def _shapes(self) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
        owners = {body: ns for ns, r in self._robots.items() for body in r.links.values()}
        return _collision_shapes(self._ensure_mj(), self._model, self._data, owners)

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        pose = self.link_pose(ns, self.instance(ns).sensor(name).get("frame"))
        if pose is None:
            return None
        ranges = self._lidars.ranges(lidar, *pose, self._steps, rng)
        if ranges is not None:
            return ranges
        starts, dirs = lidar.world_rays(*pose, rng)
        own = set() if lidar.self_occlusion else set(self._robots[ns].links.values())
        exclude = next(iter(own)) if len(own) == 1 else -1
        body_of = self._model.geom_bodyid
        if starts.ndim == 1:
            dist, geoms = self._multi_ray(starts, dirs, exclude, lidar.rmax)
            starts = np.broadcast_to(starts, dirs.shape)
        else:
            mj, geom = self._ensure_mj(), np.zeros(1, dtype=np.int32)
            dist, geoms = np.empty(len(dirs)), np.empty(len(dirs), dtype=np.int32)
            for i, (start, d) in enumerate(zip(starts, dirs)):
                dist[i] = mj.mj_ray(self._model, self._data, start, d, None, True, exclude, geom)
                geoms[i] = geom[0]
        if len(own) > 1:
            for i in np.flatnonzero((dist >= 0) & np.isin(body_of[geoms], list(own))):
                dist[i] = self._cast_through_own(starts[i], dirs[i], dist[i], int(body_of[geoms[i]]), own, lidar.rmax)
        return np.where((dist < lidar.rmin) | (dist < 0) | (dist > lidar.rmax), np.inf, dist).astype(np.float32)

    # -- pictures ----------------------------------------------------------------------------------
    def _renderer(self, width: int, height: int, depth: bool) -> Any:
        key = (width, height, depth)
        renderer = self._renderers.get(key)
        if renderer is None:
            size = self._model.vis.global_
            size.offwidth, size.offheight = max(size.offwidth, width), max(size.offheight, height)
            renderer = self._ensure_mj().Renderer(self._model, height=height, width=width)
            if depth:
                renderer.enable_depth_rendering()
            self._renderers[key] = renderer
        return renderer

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        pose = resolve_view_pose(self, view_spec)
        if pose is None:
            return None
        eye, target, _ = pose  # MuJoCo's free camera is always upright
        mj = self._ensure_mj()
        cam = mj.MjvCamera()
        cam.type = mj.mjtCamera.mjCAMERA_FREE
        x, y, z = eye - target
        cam.lookat[:] = target
        cam.distance = max(math.hypot(x, y, z), 0.05)
        cam.azimuth = math.degrees(math.atan2(-y, -x))
        cam.elevation = -math.degrees(math.atan2(z, max(math.hypot(x, y), 1e-6)))
        # A free camera's field of view is the model's, and vertical; fw's is horizontal
        fov = view_spec.get("fov")
        self._model.vis.global_.fovy = self._default_fovy if fov is None else vertical_fov(fov, width, height)
        renderer = self._renderer(width, height, depth=False)
        renderer.update_scene(self._data, camera=cam)
        return ViewFrame(rgb=renderer.render(), t_ns=t_ns)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        mj, m = self._ensure_mj(), self._model
        camera = int(mj.mj_name2id(m, mj.mjtObj.mjOBJ_CAMERA, sensor_camera_name(ns, name)))
        if camera < 0:
            return None
        w, h = (int(x) for x in m.cam_resolution[camera])
        renderer = self._renderer(w, h, depth=entry["kind"] == "depth")
        renderer.update_scene(self._data, camera=camera)
        img = renderer.render()
        if entry["kind"] == "camera":
            return SensorFrame("camera", img, t_ns)
        far = float(m.stat.extent) * float(m.vis.map.zfar)
        return SensorFrame("depth", np.where((img <= 0) | (img >= 0.999 * far), np.inf, img).astype(np.float32), t_ns)


def _geom_shape(mj: Any, m: Any, geom: int) -> tuple[np.ndarray, np.ndarray] | None:
    """A geom's (vertices, triangles) in its own frame; None: a type the lidars do not see."""
    kind, types = int(m.geom_type[geom]), mj.mjtGeom
    x, y, z = (float(s) for s in m.geom_size[geom])
    if kind == types.mjGEOM_PLANE:
        v, t = rs.plane(half=1.0)
        return v * (x or rs.PLANE_HALF, y or rs.PLANE_HALF, 1.0), t  # a size of 0: endless
    if kind == types.mjGEOM_SPHERE:
        return rs.sphere(x)
    if kind == types.mjGEOM_CAPSULE:
        return rs.capsule(x, 2 * y)
    if kind == types.mjGEOM_ELLIPSOID:
        v, t = rs.sphere(1.0)
        return v * (x, y, z), t
    if kind == types.mjGEOM_CYLINDER:
        return rs.cylinder(x, 2 * y)
    if kind == types.mjGEOM_BOX:
        return rs.box((x, y, z))
    if kind == types.mjGEOM_MESH:
        mesh = int(m.geom_dataid[geom])
        v0, f0 = int(m.mesh_vertadr[mesh]), int(m.mesh_faceadr[mesh])
        v, t = m.mesh_vert[v0 : v0 + m.mesh_vertnum[mesh]], m.mesh_face[f0 : f0 + m.mesh_facenum[mesh]]
        return np.array(v, dtype=float), np.array(t)
    return None


def _collision_shapes(
    mj: Any, m: Any, d: Any, owners: dict[int, str]
) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
    """The model's collision geoms as RayScene.build takes them. `owners`: the robot each body is of, by body; what else
    moves goes under a name no robot can have."""
    static: list[tuple[np.ndarray, np.ndarray]] = []
    parts: dict[str, list[tuple[np.ndarray, np.ndarray, int]]] = {}
    bodies: dict[str, list[int]] = {}  # those of each owner's links
    for geom in range(m.ngeom):
        shape = _geom_shape(mj, m, geom) if m.geom_contype[geom] or m.geom_conaffinity[geom] else None
        if shape is None:
            continue
        v, t = shape
        body = int(m.geom_bodyid[geom])
        if body not in owners and m.body_weldid[body] == 0:  # fixed to the world
            static.append((v @ d.geom_xmat[geom].reshape(3, 3).T + d.geom_xpos[geom], t))
            continue
        owner = owners.get(body, "/objects")
        links = bodies.setdefault(owner, [])
        if body not in links:
            links.append(body)
        in_body = rotate_many(quat_wxyz_to_xyzw(m.geom_quat[geom]), v) + m.geom_pos[geom]
        parts.setdefault(owner, []).append((in_body, t, links.index(body)))

    def poses(links: list[int]) -> np.ndarray:
        return np.concatenate([d.xpos[links], d.xquat[links][:, [1, 2, 3, 0]]], axis=1).astype(np.float32)

    return static, {owner: (p, partial(poses, bodies[owner])) for owner, p in parts.items()}
