"""MuJoCoBackend: MuJoCo's physics, renderer and rays.

The scene is composed with `mujoco.MjSpec` and compiled as a whole (milliseconds), so an edit builds it again; moving an
object only moves its body. MuJoCo's quaternions are (w, x, y, z), fw_sim's (x, y, z, w).
"""

from __future__ import annotations

import math
import os
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any, NamedTuple

import numpy as np

from ... import kinematics as km
from ... import rayscene as rs
from ... import robot_schema
from ...core.asset_cache import prepare_mujoco_asset
from ...core.bodies import HERE, Body, Pose, assemble, joints, object_quat, placed, places
from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    CannotDraw,
    RobotState,
    SceneState,
    SensorFrame,
    ViewFrame,
)
from ...core.mjcf import add_shape, given_way, mechanism_model, object_model, read_spec, strip_model_prefix
from ...core.scene import Instance
from ...core.sensor_math import rotate_many, vertical_fov
from ..base import (
    BuiltJoint,
    SceneBackedSimBackend,
    WarpLidars,
    configure_headless_gl,
    quat_wxyz_to_xyzw,
    quat_xyzw_to_wxyz,
    resolve_view_pose,
)

CAPABILITIES = BackendCapabilities(
    hot_edit_topology="rebuild_on_pause",
    views_stream=("h264_http", "mjpeg_http"),
    model_formats=(".urdf", ".xml", ".mjcf"),
    asset_model_key="mujoco",
    mesh_formats=(".obj", ".stl", ".glb", ".gltf"),
    keeps_colors="MJCF: one rgba per geom (imported assets: a geom per colour); a bare mesh: one colour",
    keeps_textures="no (baked to face colours on import)",
    collision_approx="MJCF: its collision geoms; a glTF: as asset.yaml's collision says; a bare mesh: its convex hull",
)

# (stiffness, damping) of a joint actuator whose robot.yaml gives none
DEFAULT_GAINS = {
    "joint_velocity": (0.0, 50.0),
    "joint_position": (200.0, 20.0),
    "joint_effort": (0.0, 0.0),
}

# A lidar's scan of more rays than this is cast on the GPU, where warp and a CUDA GPU are there. For this many MuJoCo
# takes 1 to 4 ms of one core; warp takes 0.2 ms, and with CUDA 340 MB of memory.
GPU_RAYS = 1 << 15

# The groups of the compiled geoms: MuJoCo draws 0 to 2, and the lidars see what collides, drawn or not
DRAWN, HIDDEN = (0, 1), (3, 4)  # each: it collides, it does not
UNSEEN = 5
SOLID = np.array([g in (DRAWN[0], HIDDEN[0]) for g in range(6)], dtype=np.uint8)

# A MuJoCo camera looks along its -z with +y up; a robot camera's frame looks along +x with +z up (REP-103):
# the camera's axes (x right, y up, z back) in its frame are -y, +z, -x
_CAM_IN_FRAME = np.array([[0.0, 0.0, -1.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]])


def sensor_camera_name(ns: str, sensor: str) -> str:
    """The compiled model's camera for robot `ns`'s camera / depth `sensor` (MjSpec.attach prefixes it with ns/)."""
    return f"{ns}/fw_cam__{sensor}"


class _Frozen(NamedTuple):
    data: Any  # MjData: a copy
    steps: int  # MuJoCoBackend._steps then


class _SeenView:
    """Read-only proxy for `resolve_view_pose` on the draw thread so it reads frozen `self._seen.data`."""

    def __init__(self, backend: MuJoCoBackend) -> None:
        self._b = backend

    def frame_of(self, view: dict[str, Any]) -> Pose | None:
        b, data = self._b, self._b._seen.data
        if view.get("follow") is not None:
            r = b._robots.get(view["follow"])
            link = view.get("link")
            body = -1 if r is None else r.links.get(link, -1) if link else r.base
            return None if body < 0 else b._pose(data, body)
        on: Pose | None = HERE
        if view.get("parent") is not None:
            parent = view["parent"]
            if b._places[0] is not b.objects:
                b._places = b.objects, places(b.objects)
            if parent not in b._places[1]:
                return None
            obj_body, offset = b._places[1][parent]
            on = offset if obj_body is None else placed(b._pose(data, b._bodies[obj_body.name]), offset)
        within = view.get("frame")
        return on if on is None or within is None else placed(on, (np.array(within["position"]), object_quat(within)))


def _multiray_takes_normal(mj: Any) -> bool:
    """Whether `mj.mj_multiRay` accepts the `normal` output buffer parameter (added in MuJoCo 3.3)."""
    ver = getattr(mj, "__version__", "")
    if isinstance(ver, str) and ver:
        parts = [int(p) for p in ver.split(".")[:2] if p.isdigit()]
        if len(parts) == 2:
            return tuple(parts) >= (3, 3)
    return "normal" in (getattr(mj.mj_multiRay, "__doc__", None) or "")


class _Robot:
    """Where one robot is in the compiled model: indices into MjModel and MjData."""

    def __init__(self, mj: Any, m: Any, inst: Instance) -> None:
        prefix = f"{inst.ns}/"

        def named(kind: Any, count: int) -> dict[str, int]:
            names = ((mj.mj_id2name(m, kind, i) or "", i) for i in range(count))
            return {name[len(prefix) :]: i for name, i in names if name.startswith(prefix)}

        self.links = named(mj.mjtObj.mjOBJ_BODY, m.nbody)  # the base first: bodies are numbered from the root
        self.base = next(iter(self.links.values()), -1)
        self.geoms = np.flatnonzero(np.isin(m.geom_bodyid, list(self.links.values())))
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
    draws_beside = True

    def __init__(self, *, mujoco_module: Any | None = None, gpu_rays: float = GPU_RAYS) -> None:
        super().__init__()
        self._mj = mujoco_module
        self._gpu_rays = gpu_rays
        self._model: Any = None
        self._data: Any = None
        self._frozen: _Frozen | None = None  # what is drawn and scanned; None: the scene as it is
        self._spare: list[Any] = []  # copies of the data to freeze the next in
        self._renderers: dict[tuple[int, int, bool], Any] = {}  # (width, height, depth) -> mujoco.Renderer
        self._no_gl = ""  # why there are none; it is not tried twice, which can end the process
        self._rendered: Any = None  # the model they draw
        self._default_fovy = 45.0
        self._bodies: dict[str, int] = {}  # of bodies.assemble's bodies
        self._parts: dict[str, tuple[int, Pose]] = {}  # an object that is no group -> its body, and where on it
        self._robots: dict[str, _Robot] = {}
        self._vel6 = np.zeros(6)  # mj_objectVelocity's and mj_objectAcceleration's result
        self._accelerations_at = -1  # the step whose body accelerations are computed
        self._lidars = WarpLidars(self._shapes, self.warn_once, cpu_work=None)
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
        r_spec = read_spec(mj, robot["model"])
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
        """Each camera / depth as a MuJoCo camera fixed on its frame's body, with its intrinsics (robot_schema.camera_model):
        it moves exactly as the link does (roll included) and renders the pinhole CameraInfo publishes."""
        for name, e in robot["sensors"].items():
            if e["kind"] not in ("camera", "depth"):
                continue
            frame = e.get("frame")
            body = r_spec.body(frame or name) or (None if frame else r_spec.worldbody.first_body())
            if body is None:  # Instance.build says so
                continue
            m = robot_schema.camera_model(e)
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
        spec = mj.MjSpec()
        spec.modelname = self._world["name"]
        spec.option.timestep = self._world["physics_dt"]
        spec.option.gravity = list(self.gravity)
        # MuJoCo's default (Euler) integrates a stiff velocity servo's damping explicitly: a robot's wheels then shake
        # and it creeps away while it stands still
        spec.option.integrator = mj.mjtIntegrator.mjINT_IMPLICITFAST
        max_w, max_h = 1920, 1080
        for inst in self.instances.values():
            for e in inst.robot["sensors"].values():
                if e["kind"] in ("camera", "depth"):
                    cm = robot_schema.camera_model(e)
                    max_w = max(max_w, int(cm["width"]))
                    max_h = max(max_h, int(cm["height"]))
        spec.visual.global_.offwidth = max(max_w, int(spec.visual.global_.offwidth))
        spec.visual.global_.offheight = max(max_h, int(spec.visual.global_.offheight))

        light = spec.worldbody.add_light()
        light.pos = [0.0, 0.0, 8.0]
        light.dir = [0.0, 0.0, -1.0]
        light.diffuse = [0.85, 0.85, 0.85]

        if self._world["ground"]:
            self._add_ground_plane(mj, spec)
        roots = assemble(self.objects)
        for root in roots:
            self._add_object(mj, spec, root)
        for inst in self.instances.values():
            self._add_robot_to_spec(mj, spec, inst)

        m = self._model = spec.compile()
        m.body_invweight0[:] = given_way(m.body_invweight0, m.body_parentid, m.body_dofnum, m.body_mass)
        self._data, self._frozen, self._spare = mj.MjData(m), None, []
        seen = (m.geom_group < 3) & (m.geom_rgba[:, 3] > 0)  # MuJoCo's rays pass through what is not
        m.geom_rgba[~seen, 3] = 1.0
        solid = (m.geom_contype != 0) | (m.geom_conaffinity != 0)
        m.geom_group[:] = np.where(solid, np.where(seen, DRAWN[0], HIDDEN[0]), np.where(seen, DRAWN[1], HIDDEN[1]))
        self._default_fovy = float(m.vis.global_.fovy)
        self._find_objects(roots)
        self._robots = {ns: _Robot(mj, m, inst) for ns, inst in self.instances.items()}
        for ns, held in self._held.items():
            for actuator in held if ns in self._robots else ():
                self._write_controls(ns, actuator)
        self._joints_to_start()
        self._lidars.changed()
        self._moved()

    def _find_objects(self, roots: list[Body]) -> None:
        """Where world.yaml's objects are in the compiled model. The links and joints of a model file, which it names
        <file's part>/model/<name>, go by "<object>/<name>"."""
        mj, m = self._ensure_mj(), self._model
        self._parts, self._bodies, self._object_joints = {}, {}, {}
        for root in roots:
            for body in root.tree():
                at = mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY, f"fw_obj/{body.name}")
                self._bodies[body.name] = at if at >= 0 else m.body(f"fw_obj/{body.name}/object").id  # object_model's
                self._parts.update({part.name: (self._bodies[body.name], part.on) for part in body.parts})
        own = joints(roots)
        file_parts = {part.name for root in roots for body in root.tree() for part in body.parts if "file" in part.spec}
        for j in range(m.njnt):
            name = m.joint(j).name
            if m.jnt_type[j] == mj.mjtJoint.mjJNT_FREE or not name.startswith("fw_obj/"):
                continue
            name = strip_model_prefix(name[len("fw_obj/") :], file_parts)
            hinge = m.jnt_type[j] == mj.mjtJoint.mjJNT_HINGE
            if not hinge and m.jnt_type[j] != mj.mjtJoint.mjJNT_SLIDE:
                continue
            at, limits = int(m.jnt_qposadr[j]), tuple(m.jnt_range[j].tolist()) if m.jnt_limited[j] else None
            start = own[name].start if name in own else float(m.qpos0[at])
            kind = "hinge" if hinge else "slide"
            self._object_joints[name] = BuiltJoint((at, int(m.jnt_dofadr[j])), kind, limits, start)
            if name not in own:
                link = int(m.jnt_bodyid[j])
                link_name = strip_model_prefix(m.body(link).name[len("fw_obj/") :], file_parts)
                self._parts.setdefault(link_name, (link, HERE))

    def _joint_position(self, at: tuple[int, int]) -> float:
        return float(self._data.qpos[at[0]])

    def _put_joint(self, at: tuple[int, int], position: float) -> None:
        self._data.qpos[at[0]], self._data.qvel[at[1]] = position, 0.0

    def _moved(self) -> None:
        self._ensure_mj().mj_forward(self._model, self._data)
        self._steps += 1

    def _has_link(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].links

    def _has_joint(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].qpos

    def _add_object(self, mj: Any, spec: Any, root: Body) -> None:
        """An object, or a mechanism of several (bodies.assemble)."""

        def warn(text: str) -> None:
            self.warn_once(text, text)

        name, (p, q) = root.name, root.home
        pose = {"pos": p, "quat": quat_xyzw_to_wxyz(q)}
        if not root.alone:
            spec.attach(mechanism_model(mj, root, warn), prefix="fw_obj/", frame=spec.worldbody.add_frame(**pose))
            return
        o = root.parts[0].spec
        if "file" in o:
            prepared = prepare_mujoco_asset(o["file"], collision=o.get("collision", "coacd"))
            if prepared["kind"] == "mjcf":
                model = object_model(mj, prepared["path"], o, warn)
                spec.attach(model, prefix=f"fw_obj/{name}/", frame=spec.worldbody.add_frame(**pose))
                return
        body = spec.worldbody.add_body(name=f"fw_obj/{name}", **pose)
        if root.free:
            body.add_freejoint()
        add_shape(mj, spec, body, name, o, warn, ([0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]))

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
        self._joints_to_start()
        self._moved()

    def shutdown(self) -> None:
        self._close_renderers()
        self._lidars.close()
        self._model = self._data = self._frozen = None
        self._spare = []

    def _place_bodies(self, roots: list[Body]) -> None:
        m, d = self._model, self._data
        for root in roots:
            body, p, q = self._bodies[root.name], root.home[0], quat_xyzw_to_wxyz(root.home[1])
            if root.free:  # where it is now, and where a reset puts it
                joint = int(m.body_jntadr[body])
                at, dof = int(m.jnt_qposadr[joint]), int(m.jnt_dofadr[joint])
                m.qpos0[at : at + 7] = d.qpos[at : at + 7] = [*p, *q]
                d.qvel[dof : dof + 6] = 0.0
            else:
                m.body_pos[body], m.body_quat[body] = p, q
        self._lidars.changed()

    # -- what it knows -----------------------------------------------------------------------------
    @staticmethod
    def _pose(d: Any, body: int) -> tuple[np.ndarray, np.ndarray]:
        w, x, y, z = d.xquat[body]
        return d.xpos[body].copy(), np.array([x, y, z, w])

    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> km.FrameState:
        mj, m, d, r = self._ensure_mj(), self._model, self._data, self._robots[ns]
        body = r.links[frame] if frame else r.base
        qw, qx, qy, qz = d.xquat[body].tolist()
        mj.mj_objectVelocity(m, d, mj.mjtObj.mjOBJ_XBODY, body, self._vel6, 0)
        velocity = self._vel6.tolist()
        state = km.FrameState(d.xpos[body].tolist(), (qx, qy, qz, qw), velocity[3:], velocity[:3])
        if acceleration:
            if self._accelerations_at != self._steps:
                mj.mj_rnePostConstraint(m, d)
                self._accelerations_at = self._steps
            mj.mj_objectAcceleration(m, d, mj.mjtObj.mjOBJ_XBODY, body, self._vel6, 0)
            # MuJoCo's accelerations are those of an accelerometer: standing still, it is accelerated upwards
            state.a = [a + g for a, g in zip(self._vel6[3:].tolist(), self.gravity)]
        return state

    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        r, qpos, qvel = self._robots[ns], self._data.qpos, self._data.qvel
        return [qpos.item(r.qpos[j]) for j in joints], [qvel.item(r.qvel[j]) for j in joints]

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._robots.get(ns)
        body = -1 if r is None else r.links.get(link, -1) if link else r.base
        return None if body < 0 else self._pose(self._data, body)

    def _body_pose(self, name: str) -> Pose:
        return self._pose(self._data, self._bodies[name])

    def export_state(self, t_ns: int) -> SceneState:
        def pose(body: int) -> BodyPose:
            p, q = self._pose(self._data, body)
            return BodyPose(p.tolist(), q.tolist())

        robots: dict[str, RobotState] = {}
        for ns, r in self._robots.items():
            s = self.frame_state(ns, None)
            positions, velocities = self.joint_state(ns, list(r.qpos))
            robots[ns] = RobotState(
                ns=ns,
                root_pose=pose(r.base),
                linear_vel=[*s.v],
                angular_vel=[*s.w],
                joint_positions=dict(zip(r.qpos, positions)),
                joint_velocities=dict(zip(r.qpos, velocities)),
                link_poses={name: pose(body) for name, body in r.links.items()},
            )
        objects = {}
        for name, (body, on_body) in self._parts.items():
            p, q = placed(self._pose(self._data, body), on_body)
            objects[name] = BodyPose(p.tolist(), q.tolist())
        return SceneState(t_ns, objects, robots, joints=self.joint_positions())

    # -- what is drawn and scanned -----------------------------------------------------------------
    def freeze(self, _t_ns: int) -> _Frozen:
        mj = self._ensure_mj()
        data = self._spare.pop() if self._spare else mj.MjData(self._model)
        mj.mj_copyData(data, self._model, self._data)
        return _Frozen(data, self._steps)

    def thaw(self, frozen: _Frozen) -> None:
        if self._frozen is not None:
            self._spare.append(self._frozen.data)
        self._frozen = frozen

    @property
    def _seen(self) -> _Frozen:
        return self._frozen or _Frozen(self._data, self._steps)

    # -- rays --------------------------------------------------------------------------------------
    def _cast(self, starts: np.ndarray, dirs: np.ndarray, cutoff: float) -> np.ndarray:
        """How far the geoms in the groups SOLID are along rays from one point, (3,), or from one each, (n, 3); -1:
        nothing within `cutoff`."""
        mj, m, d, n = self._ensure_mj(), self._model, self._seen.data, len(dirs)
        dist, geoms = np.full(n, -1.0), np.empty(n, dtype=np.int32)
        if starts.ndim == 1:
            normals = (None,) if _multiray_takes_normal(mj) else ()
            vec = np.ascontiguousarray(dirs, dtype=np.float64).reshape(-1)
            mj.mj_multiRay(m, d, starts, vec, SOLID, True, -1, geoms, dist, *normals, n, float(cutoff))
        else:
            for i, (start, direction) in enumerate(zip(starts, dirs)):
                dist[i] = mj.mj_ray(m, d, start, direction, SOLID, True, -1, geoms[:1])
        return dist

    def _shapes(self) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
        owners = {body: ns for ns, r in self._robots.items() for body in r.links.values()}
        return _collision_shapes(self._ensure_mj(), self._model, lambda: self._seen.data, owners)

    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        r, (data, steps) = self._robots[ns], self._seen
        frame = self.instance(ns).sensor(name).get("frame")
        pose = self._pose(data, r.links[frame] if frame else r.base)
        if lidar.n > self._gpu_rays:
            ranges = self._lidars.ranges(lidar, *pose, steps, rng)
            if ranges is not None:
                return ranges
        starts, dirs = lidar.world_rays(*pose, rng)
        own, groups = [] if lidar.self_occlusion else r.geoms, self._model.geom_group
        were = groups[own]
        groups[own] = UNSEEN  # by its own rays
        try:
            dist = self._cast(starts, dirs, lidar.rmax)
        finally:
            groups[own] = were
        return np.where((dist < lidar.rmin) | (dist < 0) | (dist > lidar.rmax), np.inf, dist).astype(np.float32)

    # -- pictures ----------------------------------------------------------------------------------
    def _renderer(self, width: int, height: int, depth: bool) -> Any:
        if self._rendered is not self._model:
            self._close_renderers()
            self._rendered = self._model
        key = (width, height, depth)
        renderer = self._renderers.get(key)
        if renderer is None:
            if self._no_gl:
                raise CannotDraw(self._no_gl)
            size = self._model.vis.global_
            size.offwidth, size.offheight = max(size.offwidth, width), max(size.offheight, height)
            try:
                renderer = self._ensure_mj().Renderer(self._model, height=height, width=width)
            except Exception as e:  # which one it is depends on what of OpenGL is missing
                gl = os.environ.get("MUJOCO_GL", "not set")
                why = f"MuJoCo cannot draw here (MUJOCO_GL {gl}): {type(e).__name__}: {e}"
                if not self._renderers:
                    self._no_gl = why
                raise CannotDraw(why) from e
            if depth:
                renderer.enable_depth_rendering()
            self._renderers[key] = renderer
        return renderer

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        pose = resolve_view_pose(_SeenView(self), view_spec)  # type: ignore[arg-type]
        if pose is None:
            return None
        eye, target, up = pose
        mj = self._ensure_mj()
        cam = mj.MjvCamera()
        cam.type = mj.mjtCamera.mjCAMERA_FREE
        x, y, z = eye - target
        cam.lookat[:] = target
        cam.distance = max(math.hypot(x, y, z), 0.05)
        cam.azimuth = math.degrees(math.atan2(-y, -x))
        cam.elevation = -math.degrees(math.atan2(z, max(math.hypot(x, y), 1e-6)))
        fov = view_spec.get("fov")
        fovy = self._default_fovy if fov is None else vertical_fov(fov, width, height)
        renderer = self._renderer(width, height, depth=False)
        renderer.update_scene(self._seen.data, camera=cam)
        ahead = (target - eye) / np.linalg.norm(target - eye)
        up_vec = km.cross(km.cross(ahead, up), ahead)
        up_norm = np.linalg.norm(up_vec)
        tan_half = math.tan(math.radians(fovy) / 2.0)
        for eyes in renderer.scene.camera:  # apply view FOV and roll without mutating shared self._model
            top = eyes.frustum_near * tan_half
            eyes.frustum_top = top
            eyes.frustum_bottom = -top
            if up_norm > 0:
                eyes.up[:] = up_vec / up_norm
        return ViewFrame(rgb=renderer.render(), t_ns=t_ns)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        mj, m = self._ensure_mj(), self._model
        camera = int(mj.mj_name2id(m, mj.mjtObj.mjOBJ_CAMERA, sensor_camera_name(ns, name)))
        if camera < 0:
            return None
        w, h = (int(x) for x in m.cam_resolution[camera])
        renderer = self._renderer(w, h, depth=entry["kind"] == "depth")
        renderer.update_scene(self._seen.data, camera=camera)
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
    mj: Any, m: Any, data: Callable[[], Any], owners: dict[int, str]
) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
    """The model's collision geoms as RayScene.build takes them. `data`: the MjData scanned now; `owners`: the robot each
    body is of, by body; what else moves goes under a name no robot can have."""
    d = data()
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
        d = data()
        return np.concatenate([d.xpos[links], d.xquat[links][:, [1, 2, 3, 0]]], axis=1).astype(np.float32)

    return static, {owner: (p, partial(poses, bodies[owner])) for owner, p in parts.items()}
