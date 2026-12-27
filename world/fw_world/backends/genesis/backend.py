"""GenesisBackend: Genesis's rigid bodies and renderers.

Genesis fixes a scene when it builds it, which takes seconds, so an edit builds another one; moving an object only moves
its entity. Genesis's quaternions are (w, x, y, z), fw_sim's (x, y, z, w).
"""

from __future__ import annotations

import contextlib
import inspect
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any

import numpy as np

from ... import kinematics as km
from ... import rayscene as rs
from ... import robot_schema
from ...core.asset_cache import default_cache_root, prepare_genesis_asset
from ...core.bodies import HERE, Body, Pose, assemble, joints, object_quat, placed, rgba_from_spec
from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    RobotState,
    SceneState,
    SensorFrame,
    ViewFrame,
)
from ...core.mjcf import (
    FRICTION_IMPEDANCE,
    PLANE_THICKNESS,
    given_way,
    mechanism_model,
    object_model,
    strip_model_prefix,
    written,
)
from ...core.scene import Instance
from ...core.sensor_math import camera_view_spec, rotate_many, vertical_fov
from ...core.view_math import SIZES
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
    model_formats=(".urdf", ".xml", ".mjcf", ".obj", ".glb"),
    particles=True,
    asset_model_key="genesis",
    mesh_formats=(".glb", ".gltf", ".obj", ".stl", ".ply"),
    keeps_colors="MJCF: one rgba per geom (imported assets: a geom per colour); a raw mesh: its materials",
    keeps_textures="imported assets: baked to face colours (MJCF); a raw mesh: as Genesis's loader reads it",
    collision_approx="MJCF: its collision geoms; a mesh: convex decomposition (CoACD, convexify=True)",
)

# (stiffness, damping) of a joint actuator whose robot.yaml gives none. Genesis adds damping * dt to the joint's inertia
# also while its force is at the joint's limit: much more damping, and a small robot's wheels take seconds to turn
DEFAULT_GAINS = {
    "joint_velocity": (0.0, 50.0),
    "joint_position": (200.0, 20.0),
    "joint_effort": (0.0, 0.0),
}

FAR = 1000.0  # m: how far the robots' cameras see


def _numpy(x: Any) -> np.ndarray:
    """A tensor of Genesis's (on the GPU, as a rule) or an array."""
    return x.detach().cpu().numpy() if hasattr(x, "detach") else np.asarray(x)


def _rgb(image: Any) -> np.ndarray:
    """A rendered image as HxWx3 uint8."""
    img = _numpy(image)
    img = img[0] if img.ndim == 4 else img
    if np.issubdtype(img.dtype, np.floating):
        img = np.clip(img * 255.0, 0.0, 255.0)
    return img[:, :, :3].astype(np.uint8)


class _State:
    """Where all links and dofs of a built scene are at one step. To ask Genesis takes about as long for one robot as
    for all of them, so each thing is asked for once."""

    def __init__(self, solver: Any) -> None:
        self._solver = solver
        self._ask: dict[str, Callable[[], Any]] = {}
        self._read: dict[str, np.ndarray] = {}

    def _asked(self, what: str) -> Callable[[], Any]:
        """The solver's get_<what>, which answers as its entities' own get_<what> do."""
        ask = getattr(self._solver, f"get_{what}")
        return partial(ask, relative=True) if "relative" in inspect.signature(ask).parameters else ask

    def read(self, what: str) -> np.ndarray:
        value = self._read.get(what)
        if value is None:
            if what not in self._ask:
                self._ask[what] = self._asked(what)
            value = self._read[what] = _numpy(self._ask[what]()).astype(float)
        return value

    def moved(self) -> None:
        self._read.clear()


class _Entity:
    """A robot, an object or a mechanism of objects in the built scene."""

    def __init__(self, entity: Any, state: _State) -> None:
        self.entity, self._state = entity, state
        self._first_link, self._first_dof = int(entity.link_start), int(entity.dof_start)
        self.links = {link.name: int(link.idx_local) for link in entity.links}  # the base first
        self.dofs = {j.name: int(j.dofs_idx_local[0]) for j in entity.joints if len(j.dofs_idx_local) == 1}

    def read(self, what: str) -> np.ndarray:
        """What `_State.read` has of this robot: a row for each of its links, or a number for each of its dofs."""
        return self._state.read(what)[self._first_dof if what.startswith("dofs") else self._first_link :]

    def pose(self, link: int) -> tuple[np.ndarray, np.ndarray]:
        return self.read("links_pos")[link], np.array(quat_wxyz_to_xyzw(self.read("links_quat")[link]))


class GenesisBackend(SceneBackedSimBackend):
    backend_name = "genesis"
    render_backend_name = "genesis"
    prim_root = "/Genesis"

    def __init__(self, *, device: str = "auto", renderer: str = "rasterizer", gs_module: Any | None = None) -> None:
        """device: cpu, cuda, metal or auto, which is the CPU: it steps one scene two to three times as fast as a GPU,
        which pays when it steps hundreds of them at once, or particles. renderer: rasterizer or raytracer."""
        super().__init__()
        self._device, self._renderer_name, self._gs = device, renderer, gs_module
        self._scene: Any = None
        self._ground: Any = None
        self._bodies: dict[str, _Entity] = {}  # of bodies.assemble's bodies that hang on no other
        self._links: dict[str, tuple[_Entity, int]] = {}  # each of them, and of those that hang on them
        # an object that is no group -> its link, and where on it
        self._parts: dict[str, tuple[_Entity, int, Pose]] = {}
        self._springs: list[tuple[tuple[_Entity, int], float]] = []  # a joint, and what force its spring needs more
        self._displaced: set[str] = set()  # bodies moved since the scene was built: a reset of the scene undoes that
        self._robots: dict[str, _Entity] = {}
        self._state: _State | None = None
        self._view_cams: dict[tuple[int, int], Any] = {}  # by size
        self._sensor_cams: dict[tuple[str, str], Any] = {}  # by (ns, sensor)
        self._lidars = WarpLidars(self._collision_shapes, self.warn_once)
        self._steps = 0  # counts every change of where things are

    def capabilities(self) -> BackendCapabilities:
        return CAPABILITIES

    def _ensure_gs(self) -> Any:
        if self._gs is None:
            configure_headless_gl("PYOPENGL_PLATFORM")
            try:
                import genesis  # pyright: ignore[reportMissingImports]
            except ImportError as e:
                raise RuntimeError(
                    "the Genesis backend needs the genesis-world package (pip install 'genesis-world>=0.3')"
                ) from e
            self._gs = genesis
        gs: Any = self._gs
        if not gs._initialized:
            gs.init(backend=getattr(gs, "cpu" if self._device == "auto" else self._device), theme="raw")
        return gs

    # -- the scene ---------------------------------------------------------------------------------
    def _destroy_scene(self) -> None:
        old, self._scene = self._scene, None
        if old is not None:
            destroy = getattr(old, "destroy", None)
            if callable(destroy):
                with contextlib.suppress(Exception):
                    destroy()

    def _build_scene(self) -> None:
        gs = self._ensure_gs()
        self._destroy_scene()
        renderer = gs.renderers.RayTracer() if self._renderer_name == "raytracer" else gs.renderers.Rasterizer()
        scene = self._scene = gs.Scene(
            sim_options=gs.options.SimOptions(dt=self._world["physics_dt"], gravity=self.gravity),
            profiling_options=gs.options.ProfilingOptions(show_FPS=False),
            renderer=renderer,
            show_viewer=False,
        )
        self._ground = scene.add_entity(gs.morphs.Plane()) if self._world["ground"] else None
        roots = assemble(self.objects)
        built = {root.name: self._add_object(gs, scene, root) for root in roots}
        entities = {ns: scene.add_entity(self._robot_morph(gs, inst)) for ns, inst in self.instances.items()}
        # Cameras too are there from the start or not at all: one for each size a view can have, one for each sensor
        self._view_cams = {size: scene.add_camera(res=size, GUI=False) for size in SIZES}
        self._sensor_cams = self._add_sensor_cameras(scene)
        scene.build()

        self._displaced.clear()
        state = self._state = _State(scene.sim.rigid_solver)
        self._robots = {ns: _Entity(entity, state) for ns, entity in entities.items()}
        self._bodies = {name: _Entity(entity, state) for name, entity in built.items()}
        for root in roots:
            if root.alone and root.free and root.parts[0].spec.get("mass") is not None:
                self._weigh(gs, self._bodies[root.name].entity, float(root.parts[0].spec["mass"]))
        self._give_way(scene.sim.rigid_solver)
        self._find_objects(gs, roots)
        self._joints_to_start()
        self._pull_springs()
        for ns, inst in self.instances.items():
            self._set_gains(self._robots[ns], inst)
        for (ns, name), cam in self._sensor_cams.items():
            self._set_intrinsics(cam, f"{ns}/{name}", robot_schema.camera_model(self.instances[ns].sensor(name)))
        for ns, held in self._held.items():
            for actuator in held if ns in self._robots else ():
                self._write_controls(ns, actuator)
        self._lidars.changed()
        self._moved()

    def _add_object(self, gs: Any, scene: Any, root: Body) -> Any:
        if root.alone:
            o = {**root.parts[0].spec, "position": root.home[0].tolist(), "quat": root.home[1].tolist()}
            return scene.add_entity(self._object_morph(gs, o), surface=self._object_surface(gs, o))
        import mujoco  # Genesis reads MJCF with it, so it is there

        model = mechanism_model(mujoco, root, lambda text: self.warn_once(text, text), masks=True)
        p, q = root.home
        file = written(model, default_cache_root() / "genesis" / "objects")
        return scene.add_entity(
            gs.morphs.MJCF(file=file, pos=tuple(p), quat=tuple(quat_xyzw_to_wxyz(q)), default_armature=0.0)
        )

    def _weigh(self, gs: Any, entity: Any, mass: float) -> None:
        """Give a free object its mass: without what hangs on its joints. Of an MJCF, object_model has done it."""
        if not isinstance(entity.morph, gs.morphs.MJCF):
            self._scene.sim.rigid_solver.set_links_mass(mass, [entity.links[0].idx], scale_inertia=True)

    @staticmethod
    def _give_way(solver: Any) -> None:
        """What nothing can move from its place is weighed as MuJoCo's is (given_way)."""
        info = getattr(solver, "dyn_info", None)  # Genesis has no function for that, and not in every version this
        if info is None or not solver.links:
            return
        weights = info.links.invweight
        parents, dofs = zip(*((link.parent_idx, link.n_dofs) for link in solver.links))
        given = given_way(weights.to_numpy(), parents, dofs, _numpy(solver.get_links_mass()))
        weights.from_numpy(given.astype(np.float32))

    def _find_objects(self, gs: Any, roots: list[Body]) -> None:
        """Where world.yaml's objects are in the scene. The links and joints of a model file go by "<object>/<name>"."""
        self._links, self._parts, self._object_joints, self._springs = {}, {}, {}, []
        own = joints(roots)
        for root in roots:
            entity = self._bodies[root.name]
            file_parts = {part.name for body in root.tree() for part in body.parts if "file" in part.spec}
            for body in root.tree():
                link = 0 if body is root else entity.links[body.name]
                self._links[body.name] = entity, link
                self._parts.update({part.name: (entity, link, part.on) for part in body.parts})
            for joint in entity.entity.joints:
                kind = {gs.JOINT_TYPE.REVOLUTE: "hinge", gs.JOINT_TYPE.PRISMATIC: "slide"}.get(joint.type)
                if kind is None:
                    continue

                def named(name: str, root: Body = root, file_parts: set[str] = file_parts) -> str:
                    whole = f"{root.name}/{name}" if root.alone else name
                    return strip_model_prefix(whole, file_parts)

                name, dof = named(joint.name), int(joint.dofs_idx_local[0])
                limits = np.array([float(_numpy(x)[dof]) for x in entity.entity.get_dofs_limit()])
                start = own[name].start if name in own else 0.0
                bounded = tuple(limits.tolist()) if np.isfinite(limits).all() else None
                self._object_joints[name] = BuiltJoint((entity, dof), kind, bounded, start)
                if (spec := own.get(name)) is not None:
                    if spec.stiffness and spec.rest:
                        self._springs.append(((entity, dof), spec.stiffness * spec.rest))
                    if spec.friction:  # Genesis has one set of parameters for a joint's friction and its range
                        solref = _numpy(joint.get_sol_params()).reshape(-1)[:2]
                        joint.set_sol_params(np.array([*solref, *FRICTION_IMPEDANCE], dtype=np.float32))
                else:
                    self._parts.setdefault(named(joint.link.name), (entity, int(joint.link.idx_local), HERE))

    def _pull_springs(self) -> None:
        """The springs of a model pull to 0 in Genesis: to rest elsewhere they need a steady force more."""
        for (entity, dof), force in self._springs:
            entity.entity.control_dofs_force(np.array([force], dtype=np.float32), dofs_idx_local=[dof])

    def _joint_position(self, at: tuple[_Entity, int]) -> float:
        entity, dof = at
        return float(entity.read("dofs_position")[dof])

    def _put_joint(self, at: tuple[_Entity, int], position: float) -> None:
        entity, dof = at
        entity.entity.set_dofs_position(np.array([position], dtype=np.float32), dofs_idx_local=[dof])

    def _object_morph(self, gs: Any, o: dict[str, Any]) -> Any:
        pose = {"pos": tuple(o["position"]), "quat": tuple(quat_xyzw_to_wxyz(o["quat"]))}
        collision, scale = o.get("collision", "coacd"), o.get("scale", (1.0, 1.0, 1.0))
        body = {**pose, "fixed": bool(o.get("static", True)), "collision": collision not in (False, "none")}
        if "file" in o:
            prepared = prepare_genesis_asset(o["file"])
            if prepared["kind"] == "mjcf":
                import mujoco  # Genesis reads MJCF with it, so it is there

                model = object_model(mujoco, prepared["path"], o, lambda text: self.warn_once(text, text))
                return gs.morphs.MJCF(
                    file=written(model, default_cache_root() / "genesis" / "objects"), default_armature=0.0, **pose
                )
            if prepared["kind"] == "urdf":
                size = float(np.mean(scale))
                if any(s != size for s in scale):
                    self.warn_once(o["file"], f"Genesis scales a URDF alike along each axis: {o['file']} by {size:g}")
                return gs.morphs.URDF(file=prepared["path"], scale=size, default_armature=0.0, **body)
            convexify = body["collision"] and collision != "trimesh"
            return gs.morphs.Mesh(file=prepared["path"], scale=tuple(scale), convexify=convexify, decimate=True, **body)
        if "cylinder" in o:
            radius, height = o["cylinder"]["radius"] * max(scale[:2]), o["cylinder"]["height"] * scale[2]
            return gs.morphs.Cylinder(radius=radius, height=height, **body)
        if "sphere" in o:
            return gs.morphs.Sphere(radius=o["sphere"]["radius"] * max(scale), **body)
        if "plane" in o and body["fixed"]:
            return gs.morphs.Plane(**pose)
        size = o["box"] if "box" in o else [*o["plane"], PLANE_THICKNESS / scale[2]]
        return gs.morphs.Box(size=tuple(a * b for a, b in zip(size, scale)), **body)

    @staticmethod
    def _object_surface(gs: Any, o: dict[str, Any]) -> Any:
        if "file" in o and (not o.get("color") or not o["file"].lower().endswith((".obj", ".stl", ".ply"))):
            return None  # the model's own
        r, g, b, a = rgba_from_spec(o)
        return gs.surfaces.Default(color=(r, g, b), **({"opacity": a} if a < 1 else {}))

    def _robot_morph(self, gs: Any, inst: Instance) -> Any:
        model = inst.robot["model"]
        pose: dict[str, Any] = {
            "pos": tuple(inst.position),
            "quat": tuple(quat_xyzw_to_wxyz(object_quat({"yaw": inst.yaw}))),
            # Genesis gives joints a rotor inertia of 0.1 kg m^2 where the model says none: at the wheels of a 6 kg
            # rover that is as much as another 110 kg to get going
            "default_armature": 0.0,
        }
        if model.lower().endswith((".xml", ".mjcf")):
            return gs.morphs.MJCF(file=model, **pose)
        return gs.morphs.URDF(file=model, fixed=False, links_to_keep=self._links_asked_for(inst), **pose)

    def _links_asked_for(self, inst: Instance) -> list[str]:
        """Genesis merges a link fixed to its parent into it, and then does not know where it was: not those that the
        robot's sensors and truth, or the world's views, name."""
        links = {e.get("frame") or n for n, e in inst.robot["sensors"].items()} | set(inst.robot["truth"])
        links |= {v["link"] for v in self._world["views"].values() if v.get("follow") == inst.ns and v.get("link")}
        return sorted(links)

    def _add_sensor_cameras(self, scene: Any) -> dict[tuple[str, str], Any]:
        cams: dict[tuple[str, str], Any] = {}
        for ns, inst in self.instances.items():
            for name, e in inst.robot["sensors"].items():
                if e["kind"] in ("camera", "depth"):
                    m = robot_schema.camera_model(e)
                    size = int(m["width"]), int(m["height"])
                    cams[(ns, name)] = scene.add_camera(res=size, fov=m["vfov"], near=0.01, far=FAR, GUI=False)
        return cams

    def _set_intrinsics(self, cam: Any, name: str, m: dict[str, float]) -> None:
        """Genesis's own camera has square pixels and its axis in the middle of the image. The rasterizer's node of it
        gets the projection of the entry's pinhole `m`, which is what CameraInfo publishes."""
        if self._renderer_name == "raytracer":
            if m["fx"] != m["fy"] or (m["cx"], m["cy"]) != (m["width"] / 2, m["height"] / 2):
                self.warn_once(name, f"{name}: the ray tracer renders a centred square pinhole, not its intrinsics")
            return
        # the node keeps its camera, by which pyrender's scene knows it; only its projection becomes the pinhole's
        node = cam._rasterizer._camera_nodes[cam.uid]
        node.camera.get_projection_matrix = _pinhole(m, cam.near, cam.far).get_projection_matrix

    @staticmethod
    def _set_gains(r: _Entity, inst: Instance) -> None:
        for e in inst.robot["actuators"].values():
            dofs = [r.dofs[j] for j in e.get("joints") or () if j in r.dofs]
            if e["kind"] in DEFAULT_GAINS and dofs:
                stiffness, damping = DEFAULT_GAINS[e["kind"]]
                kp, kv = float(e.get("stiffness", stiffness)), float(e.get("damping", damping))
                r.entity.set_dofs_kp(np.full(len(dofs), kp, dtype=np.float32), dofs_idx_local=dofs)
                r.entity.set_dofs_kv(np.full(len(dofs), kv, dtype=np.float32), dofs_idx_local=dofs)

    def _moved(self) -> None:
        self._steps += 1
        if self._state is not None:
            self._state.moved()

    def _has_link(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].links

    def _has_joint(self, ns: str, name: str) -> bool:
        return name in self._robots[ns].dofs

    def _place_bodies(self, roots: list[Body]) -> None:
        for root in roots:
            self._displaced.add(root.name)
            self._place(root)
        self._lidars.changed()

    def _place(self, root: Body) -> None:
        entity, (p, q) = self._bodies[root.name].entity, root.home
        entity.set_pos(np.array(p, dtype=np.float32))
        entity.set_quat(np.array(quat_xyzw_to_wxyz(q), dtype=np.float32))

    # -- stepping ----------------------------------------------------------------------------------
    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        super().set_command(ns, actuator, payload)
        self._write_controls(ns, actuator)

    def _write_controls(self, ns: str, actuator: str) -> None:
        """A joint command: Genesis holds it from here on."""
        kind, r = self.instance(ns).actuator(actuator)["kind"], self._robots[ns]
        if kind == "base_twist":
            return
        control = {
            "joint_position": r.entity.control_dofs_position,
            "joint_velocity": r.entity.control_dofs_velocity,
            "joint_effort": r.entity.control_dofs_force,
        }[kind]
        told = self._held[ns][actuator]
        control(np.array(list(told.values()), dtype=np.float32), dofs_idx_local=[r.dofs[j] for j in told])

    def _drive_bases(self) -> None:
        """A base told a twist has that velocity at every step. Told to stop, it does once and is then free again."""
        for ns, held in self._held.items():
            for actuator in [a for a in held if self.instance(ns).actuator(a)["kind"] == "base_twist"]:
                v, w = held[actuator]
                r = self._robots[ns]
                # a free joint's angular velocity is in its body's own frame, its linear velocity in the world's
                twist = np.concatenate([km.rotate(r.pose(0)[1], v), w]).astype(np.float32)
                r.entity.set_dofs_velocity(twist, dofs_idx_local=range(6))
                if not any(v) and not any(w):
                    del held[actuator]

    def step(self, dt: float) -> None:
        self._drive_bases()
        self._scene.step()
        self._moved()

    def reset(self) -> None:
        self._held.clear()
        self._scene.reset()
        for root in assemble(self.objects) if self._displaced else ():
            if root.name in self._displaced:
                self._place(root)
        self._joints_to_start()
        self._pull_springs()
        self._moved()

    def shutdown(self) -> None:
        self._destroy_scene()
        self._lidars.close()
        self._ground = self._state = None
        self._bodies, self._links, self._parts, self._object_joints, self._robots = {}, {}, {}, {}, {}
        self._view_cams, self._sensor_cams = {}, {}

    # -- what it knows -----------------------------------------------------------------------------
    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> km.FrameState:
        r = self._robots[ns]
        link = r.links[frame] if frame else 0
        read = [*r.pose(link), r.read("links_vel")[link], r.read("links_ang")[link]]
        if acceleration:
            read.append(r.read("links_acc")[link])
        return km.FrameState(*(x.tolist() for x in read))

    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        r = self._robots[ns]
        dofs = [r.dofs[j] for j in joints]
        return r.read("dofs_position")[dofs].tolist(), r.read("dofs_velocity")[dofs].tolist()

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        r = self._robots.get(ns)
        at = None if r is None else r.links.get(link) if link else 0
        return None if r is None or at is None else r.pose(at)

    def _body_pose(self, name: str) -> Pose:
        entity, link = self._links[name]
        return entity.pose(link)

    def export_state(self, t_ns: int) -> SceneState:
        robots: dict[str, RobotState] = {}
        for ns, r in self._robots.items():
            s = self.frame_state(ns, None)
            positions, velocities = self.joint_state(ns, list(r.dofs))
            robots[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose([*s.p], [*s.q]),
                linear_vel=[*s.v],
                angular_vel=[*s.w],
                joint_positions=dict(zip(r.dofs, positions)),
                joint_velocities=dict(zip(r.dofs, velocities)),
                link_poses={n: BodyPose(*(x.tolist() for x in r.pose(link))) for n, link in r.links.items()},
            )
        objects = {}
        for name, (entity, link, on_link) in self._parts.items():
            p, q = placed(entity.pose(link), on_link)
            objects[name] = BodyPose(p.tolist(), q.tolist())
        return SceneState(t_ns, objects, robots, joints=self.joint_positions())

    # -- rays --------------------------------------------------------------------------------------
    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        pose = self.link_pose(ns, self.instance(ns).sensor(name).get("frame"))
        return None if pose is None else self._lidars.ranges(lidar, *pose, self._steps, rng)

    def _collision_shapes(self) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
        """The scene's collision geoms as RayScene.build takes them."""
        static = [rs.plane()] if self._ground is not None else []
        moving: rs.MovingParts = {ns: (_link_meshes(r.entity), r.entity) for ns, r in self._robots.items()}
        for name, body in self._bodies.items():
            entity = body.entity
            if entity.n_dofs == 0:
                poses = _link_poses(entity)
                static += [(rotate_many(poses[i, 3:], v) + poses[i, :3], t) for v, t, i in _link_meshes(entity)]
            else:
                moving[f"/{name}"] = (_link_meshes(entity), entity)  # a name no robot can have
        return static, {owner: (parts, partial(_link_poses, entity)) for owner, (parts, entity) in moving.items()}

    # -- pictures ----------------------------------------------------------------------------------
    def _aim(self, cam: Any, view_spec: dict[str, Any]) -> bool:
        """Point `cam` as a view (world_schema.view_spec) says; False: what it follows is not there."""
        pose = resolve_view_pose(self, view_spec)
        if pose is None:
            return False
        eye, target, up = pose
        cam.set_pose(pos=eye.tolist(), lookat=target.tolist(), up=up.tolist())
        return True

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        cam = self._view_cams.get((width, height)) or self._view_cams[SIZES[0]]
        # Genesis's fov is vertical, a view's horizontal; it is read at each render and has no setter
        cam._fov = vertical_fov(view_spec["fov"], *cam.res)
        if not self._aim(cam, view_spec):
            return None
        return ViewFrame(_rgb(cam.render(rgb=True)[0]), t_ns)

    def render_sensor(self, ns: str, name: str, entry: dict[str, Any], t_ns: int) -> SensorFrame | None:
        cam = self._sensor_cams[(ns, name)]
        if not self._aim(cam, camera_view_spec(ns, entry)):
            return None
        if entry["kind"] == "camera":
            return SensorFrame("camera", _rgb(cam.render(rgb=True)[0]), t_ns)
        depth = _numpy(cam.render(rgb=False, depth=True)[1]).astype(np.float32).reshape(cam.res[1], cam.res[0])
        depth[(depth <= 0) | (depth >= 0.999 * FAR)] = np.inf
        return SensorFrame("depth", depth, t_ns)


def _link_meshes(entity: Any) -> list[tuple[np.ndarray, np.ndarray, int]]:
    """(vertices, triangles, link) of each collision geom of an entity, in the frame _link_poses has of its link: from
    where both are now, as Genesis keeps the geoms of a free body in a frame at its centre of mass."""
    parts: list[tuple[np.ndarray, np.ndarray, int]] = []
    poses = _link_poses(entity).astype(float)
    for link in entity.links:
        i = int(link.idx_local)
        to_link = km.quat_conj(poses[i, 3:])
        for g in link.geoms:
            v = rotate_many(to_link, _numpy(g.get_verts()).astype(float) - poses[i, :3])
            parts.append((v, _numpy(g.init_faces).reshape(-1, 3), i))
    return parts


def _link_poses(entity: Any) -> np.ndarray:
    """(L, 7) [px, py, pz, qx, qy, qz, qw] of an entity's links now."""
    p, q = _numpy(entity.get_links_pos()), _numpy(entity.get_links_quat())
    return np.concatenate([p, q[:, [1, 2, 3, 0]]], axis=1).astype(np.float32)


def _pinhole(m: dict[str, float], near: float, far: float) -> Any:
    """pyrender's camera of pinhole `m` (robot_schema.camera_model)."""
    from genesis.ext import pyrender  # pyright: ignore[reportMissingImports]

    return pyrender.IntrinsicsCamera(m["fx"], m["fy"], m["cx"], m["cy"], znear=near, zfar=far)
