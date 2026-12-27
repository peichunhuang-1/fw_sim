"""Isaac Sim's physics: a USD stage that PhysX steps. Import it only in a running Kit app (SimulationApp).

The scene is edited in place, so nothing is built again and no robot moves when another comes or goes. What is new on
the stage reaches PhysX when it steps, and a robot in full sometimes only a few steps later. Until then the robot has no
sensors (`incomplete`), and an object that is not static is where it was placed (`_late`)."""

from __future__ import annotations

import contextlib
import os
import shutil
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import carb  # pyright: ignore[reportMissingImports]
import isaacsim.core.experimental.utils.app as app_utils  # pyright: ignore[reportMissingImports]
import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
import numpy as np
import omni.physics.tensors as tensors  # pyright: ignore[reportMissingImports]
from isaacsim.core.experimental.objects import GroundPlane  # pyright: ignore[reportMissingImports]
from isaacsim.core.rendering_manager import RenderingManager  # pyright: ignore[reportMissingImports]
from isaacsim.core.simulation_manager import SimulationManager  # pyright: ignore[reportMissingImports]
from omni.physics.core import get_physics_simulation_interface  # pyright: ignore[reportMissingImports]
from omni.physx import get_physx_benchmarks_interface, get_physx_interface  # pyright: ignore[reportMissingImports]
from omni.physxfabric import get_physx_fabric_interface  # pyright: ignore[reportMissingImports]
from pxr import UsdGeom, UsdLux, UsdPhysics

from ... import kinematics as km
from ... import rayscene as rs
from ...core.asset_cache import default_cache_root
from ...core.bodies import HERE, Pose, assemble, outermost, parents_first, placed, with_children
from ...core.interfaces import BodyPose, ObjectJoint, PhysicsEngine, RobotState, SceneState
from ...core.scene import BackendCapabilities, Instance
from ...core.usd_shapes import select_physx, triangles
from ..base import WarpLidars
from . import CAPABILITIES, usd
from .articulation import Articulation

OBJECTS = "/World/fw_sim_objects"  # the prim the objects are under
MOVING_OBJECTS = "/objects"  # the owner of the objects that are not static, in the lidars' scene: no robot's name
BIND_STEPS = 10  # steps a robot placed while the physics runs may take to reach PhysX in full


def _urdf_cache_dir() -> Path:
    """Process-scoped folder for URDF->USD conversion so concurrent Isaac worlds never collide."""
    return default_cache_root() / "isaac" / "urdf" / f"pid-{os.getpid()}"


class IsaacPhysics(PhysicsEngine):
    backend_name = "isaac"
    render_backend_name = "isaac"

    def __init__(self, device: str = "cpu") -> None:
        """device: cpu, or gpu for PhysX's GPU dynamics and broadphase."""
        super().__init__()
        self.device = device
        self.robots: dict[str, Articulation] = {}
        self.incomplete: list[str] = []  # why robots are not in PhysX in full yet
        # Whether the world steps on after an edit. It then finds a new robot at the next step; else the physics is
        # loaded again to find it at once, which puts everything back where it was placed.
        self.steps_on: Callable[[], bool] = lambda: False
        self._tries = 0
        self._view: Any = None  # of the whole physics, through the tensor API
        self._moving: dict[str, usd.Moving] = {}  # by object of world.yaml, with all that is in its frame
        self._bodies: Any = None  # the objects that are not static, in it
        self._body_paths: list[str] = []
        self._late = False  # some of them are not in it yet
        self._starts: dict[str, Pose] = {}  # where a reset puts those that a joint moved on the stage meanwhile
        self._k = 0  # counts every change of where things are
        self._dt = 0.0  # the world's physics_dt
        self._simulate: Callable[[float, float], None]  # one step of so many seconds, at this time of Isaac's
        self._warned: set[Any] = set()
        self._lidars = WarpLidars(self._lidar_shapes, self.warn_once, cpu_work=1 << 10)  # CUDA is in use anyway

    def capabilities(self) -> BackendCapabilities:
        return CAPABILITIES

    def about(self) -> str:
        return (
            f"physics on {SimulationManager.get_device()}, broadphase {SimulationManager.get_broadphase_type()}, "
            f"gpu dynamics {SimulationManager.is_gpu_dynamics_enabled()}"
        )

    def warn_once(self, key: Any, text: str) -> None:
        if key not in self._warned:
            self._warned.add(key)
            self.log(text, "warn")

    # -- the stage ---------------------------------------------------------------------------------
    @property
    def stage(self) -> Any:
        return stage_utils.get_current_stage(backend="usd")

    def startup(self, world_ir: dict[str, Any]) -> None:
        """A robot that cannot be placed is left out, and the log says why."""
        get_physx_benchmarks_interface().enable_profile(False)  # else it keeps the timings of every step, for good
        stage_utils.create_new_stage()
        if world_ir["ground"]:
            GroundPlane(f"{self.prim_root}/GroundPlane", positions=[0, 0, 0])
        UsdLux.DomeLight.Define(self.stage, f"{self.prim_root}/fw_sim_light").CreateIntensityAttr(world_ir["light"])
        self.objects = parents_first({name: self.check_object(name, o) for name, o in world_ir["objects"].items()})
        for name, o in self.objects.items():
            self._build(name)
            self.log(f"object {name} at {o['position']}")
        for ns, r in world_ir["robots"].items():
            try:
                self._place(self.new_instance(r["robot_yaml"], ns, r["position"], r["yaw"]))
            except Exception as e:
                self.log(f"world: robot {ns} ({r['robot_yaml']}) not placed: {type(e).__name__}: {e}", "error")
        self._dt = world_ir["physics_dt"]
        SimulationManager.set_physics_dt(self._dt)
        if self.device == "cpu":
            SimulationManager.enable_gpu_dynamics(False)
            SimulationManager.set_broadphase_type("MBP")
        carb.settings.get_settings().set_bool("/omni/replicator/captureOnPlay", True)
        self.reset()

    def shutdown(self) -> None:
        self._lidars.close()
        with contextlib.suppress(OSError):
            shutil.rmtree(_urdf_cache_dir(), ignore_errors=True)
        app_utils.stop()

    def _object_path(self, name: str) -> str:
        return f"{OBJECTS}/{name}"

    def _edit(self, name: str, objects: dict[str, dict[str, Any]]) -> None:
        """The record with another object `name`, or without it. All that hung or hangs together with that is built
        again; what is refused leaves everything as it was."""
        parents_first(objects)
        before = self.objects
        tops = dict.fromkeys(outermost(some, name) for some in (before, objects) if name in some)
        self.objects = objects
        try:
            for top in tops:
                self._build(top)
        except Exception:
            self.objects = before
            for top in tops:
                self._build(top)
            raise

    def _build(self, name: str) -> None:
        """An object with all that is in its frame, as the record has it: nothing for one that is not there, or that is
        in the frame of another itself."""
        stage, path = self.stage, self._object_path(name)
        stage.RemovePrim(path)
        self._moving.pop(name, None)
        self._starts = {at: pose for at, pose in self._starts.items() if not f"{at}/".startswith(f"{path}/")}
        if name not in self.objects or "parent" in self.objects[name]:
            return
        if self._nested(name):
            usd.build_object(stage, path, self.objects[name])
            leaves = [(self._object_path(root.name), root.parts[0]) for root in assemble({name: self.objects[name]})]
            moving = usd.Moving(
                parts={leaf.name: (at, HERE) for at, leaf in leaves},
                files={leaf.name: usd.ModelFile(at, leaf.spec) for at, leaf in leaves if "file" in leaf.spec},
            )
        else:
            moving = usd.build_bodies(stage, path, assemble(with_children(self.objects, name)))
        usd.adopt_models(stage, moving)
        self._moving[name] = moving

    def _nested(self, name: str) -> bool:
        """Whether an object is on the stage as world.yaml has it, group in group: no more than one thing in it moves
        as one, and nothing else is in its frame."""
        there = with_children(self.objects, name)
        return len(there) == 1 and all(root.alone for root in assemble(there))

    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        checked = self.check_object(name, spec)
        self._edit(name, {**self.objects, name: checked})
        self.log(f"object {name} at {checked['position']}")
        self._changed()
        return {"object": dict(checked)}

    def update_object_pose(
        self, name: str, position: list[float], yaw: float | None = None, rotation: list[float] | None = None
    ) -> dict[str, Any]:
        o = self.set_object_pose(name, position, yaw, rotation)
        if self._nested(name) and not self._moving[name].joints:
            usd.place(self.stage.GetPrimAtPath(self._object_path(name)), o["position"], usd.object_euler(o))
        else:
            self._build(name)  # what is jointed to the world is so at a place of the world
        self._changed()
        return {"object": dict(o)}

    def remove_object(self, name: str) -> None:
        self.object(name)
        self._edit(name, {other: o for other, o in self.objects.items() if other != name})
        self.log(f"object {name} removed")
        self._changed()

    def add_instance(
        self, robot_yaml: str, ns: str | None = None, position: Sequence[float] | None = None, yaw: float = 0.0
    ) -> dict[str, Any]:
        inst = self.new_instance(robot_yaml, ns, position, yaw)
        self._place(inst)
        self._changed()
        if self.device == "gpu":  # else PhysX fails at the next step, for good
            self.incomplete = [f"{inst.ns}: on the GPU PhysX takes a robot only as it loads"]
            self._load_again()
            self._attach_fabric()
        return inst.summary()

    def remove_instance(self, ns: str) -> None:
        inst = self.instance(ns)
        stage_utils.delete_prim(inst.prim)
        del self.instances[ns], self.robots[ns]
        self.log(f"removed {ns}")
        self._changed()

    def _place(self, inst: Instance) -> None:
        model = self._model_usd(inst)
        try:
            prim = stage_utils.add_reference_to_stage(usd_path=model, path=inst.prim)
        except Exception:
            self.stage.RemovePrim(inst.prim)
            raise
        select_physx(prim)
        usd.place(prim, inst.position, [0.0, 0.0, inst.yaw])
        self.instances[inst.ns] = inst
        self.robots[inst.ns] = Articulation(inst, self.stage, self.warn_once)
        x, y, z = inst.position
        self.log(f"placed {inst.robot['name']} as {inst.ns} at {inst.prim} ({x:g}, {y:g}, {z:g}), yaw {inst.yaw:g}°")

    def _model_usd(self, inst: Instance) -> str:
        model: str = inst.robot["model"]
        if not model.lower().endswith(".urdf"):
            return model
        path = str(usd.urdf_to_usd(Path(model), _urdf_cache_dir() / inst.ns))
        self.log(f"{inst.robot['name']}: imported {os.path.basename(model)} to {path}")
        return path

    def _changed(self) -> None:
        """The stage was edited. PhysX keeps edits until it steps, and while paused that is many: when a jointed object
        and others are placed, and it again under the same path, the next step aborts the process. So one by one."""
        get_physics_simulation_interface().flush_changes()
        RenderingManager.render()  # an update of the app: PhysX and Fabric see the new prims
        self.bind()

    # -- finding it all in PhysX -------------------------------------------------------------------
    def bind(self) -> None:
        """Find the robots and the moving objects in PhysX, and what of each robot is built."""
        if usd.scene_steps(self.stage, self._dt):
            self._simulate = get_physx_interface().update_simulation  # the faster, but it goes by the scene
        else:
            self._simulate = get_physics_simulation_interface().simulate  # steps as long as it is told
        self._tries = 0
        self._find()
        if self.incomplete and self.steps_on():
            self.log(f"{'; '.join(self.incomplete)}: looking again after the next physics step")
            return
        if self.incomplete:
            self._load_again()
        self._attach_fabric()

    def _load_again(self) -> None:
        self.log(f"{'; '.join(self.incomplete)}: loading the physics again", "warn")
        self._load()
        self._find()
        if self.incomplete:
            self.log(f"{'; '.join(self.incomplete)}: still not all of it: its sensors are not built", "error")
            self.incomplete = []

    def _load(self) -> None:
        """PhysX with everything where the stage has it, at rest."""
        app_utils.stop()
        RenderingManager.render()
        app_utils.play()
        RenderingManager.render()
        SimulationManager.step()

    def _find(self) -> None:
        if self._view is not None:
            self._view.invalidate()
        stage = self.stage
        self._view = tensors.create_simulation_view("numpy", stage_id=stage_utils.get_stage_id(stage))
        self._view.set_subspace_roots("/")
        g = self._view.get_gravity()
        x, y, z = (g.x, g.y, g.z) if hasattr(g, "x") else g
        self.gravity = float(x), float(y), float(z)

        self.incomplete = [why for r in self.robots.values() if (why := r.bind(self._view))]
        kinds = self.capabilities().sensors
        for robot in self.robots.values():
            if robot.view is None:
                continue
            for problem in robot.inst.build(kinds, robot.has_frame, robot.has_joint):
                self.warn_once(problem, problem)
            robot.set_drives()

        objects = stage.GetPrimAtPath(OBJECTS)
        paths = usd.with_api(objects, UsdPhysics.RigidBodyAPI) if objects else []
        self._bodies = self._view.create_rigid_body_view(paths) if paths else None
        try:
            self._body_paths = list(self._bodies.prim_paths) if paths else []
        except AttributeError:  # what a view raises that has found nothing
            self._bodies, self._body_paths = None, []
        self._late = len(self._body_paths) < len(paths)
        self._lidars.changed()

    def _attach_fabric(self) -> None:
        """Fabric is where RTX renders from; it follows only the robots that were there when it attached to the stage."""
        fabric = get_physx_fabric_interface()
        fabric.detach_stage()
        fabric.attach_stage(stage_utils.get_stage_id(self.stage))
        fabric.force_update(0.0, 0.0)  # attached, it has them where they were placed

    # -- stepping ----------------------------------------------------------------------------------
    def step(self, dt: float) -> None:
        for robot in self.robots.values():
            robot.apply()
        self._simulate(dt, SimulationManager.get_simulation_time())
        self._k += 1
        for robot in self.robots.values():
            robot.stepped()
        if self.incomplete or self._late:
            self._tries += 1
            self._find()
            if self._tries >= BIND_STEPS:
                if self.incomplete:
                    self._load_again()
                self._late = False
            if not (self.incomplete or self._late):
                self._attach_fabric()

    def render(self) -> None:
        """RTX draws what Fabric has. A step does not write that: it would take as long as the step itself."""
        get_physx_fabric_interface().force_update(0.0, 0.0)
        RenderingManager.render()

    def reset(self) -> None:
        for path, pose in self._starts.items():
            usd.move_prim(self.stage.GetPrimAtPath(path), pose)
        self._starts.clear()
        self._load()
        for robot in self.robots.values():
            robot.forget()
        self.bind()
        # PhysX makes a few steps of its own while it loads
        for robot in self.robots.values():
            if robot.view is not None:
                robot.put_back()
        if self._body_paths:
            cache, stage = UsdGeom.XformCache(), self.stage
            poses = [np.concatenate(usd.world_pose(cache, stage.GetPrimAtPath(p))) for p in self._body_paths]
            every = np.arange(len(poses), dtype=np.uint32)
            self._bodies.set_transforms(np.array(poses, dtype=np.float32), every)
            self._bodies.set_velocities(np.zeros((len(poses), 6), dtype=np.float32), every)

    # -- where everything is -----------------------------------------------------------------------
    def robot(self, ns: str) -> Articulation:
        self.instance(ns)
        robot = self.robots[ns]
        if robot.view is None:
            raise ValueError(f"{ns} is not in the physics")
        return robot

    def frame_state(self, ns: str, frame: str | None, acceleration: bool = False) -> km.FrameState:
        return self.robot(ns).frame(frame, acceleration)

    def joint_state(self, ns: str, joints: Sequence[str]) -> tuple[list[float], list[float]]:
        return self.robot(ns).joint_state(joints)

    def link_pose(self, ns: str, link: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        robot = self.robots.get(ns)
        return robot.pose(link) if robot is not None and robot.has_frame(link) else None

    def _body_pose(self, name: str) -> Pose:
        moving = next(m for m in self._moving.values() if name in m.bodies or name in m.parts)
        path, on = (moving.bodies[name], HERE) if name in moving.bodies else moving.parts[name]
        return placed(self._poses()(path), on)

    def set_command(self, ns: str, actuator: str, payload: Any) -> None:
        inst = self.instance(ns)
        if actuator not in inst.actuators:
            raise ValueError(f"{ns} has no actuator {actuator!r} built")
        self.robots[ns].tell(inst.actuator(actuator)["kind"], payload)

    def _body_poses(self) -> np.ndarray:
        """(bodies, 7) of the objects that are not static."""
        return np.asarray(self._bodies.get_transforms(), dtype=np.float32)

    def object_joints(self) -> dict[str, ObjectJoint]:
        pose = self._poses()
        return {
            name: ObjectJoint(j.kind, j.range, j.position(pose(j.parent), pose(j.child)))
            for moving in self._moving.values()
            for name, j in moving.joints.items()
        }

    def _poses(self) -> Callable[[str], Pose]:
        """Tells where a body is, or what stands still ("": the world), as everything is now."""
        rows = {path: i for i, path in enumerate(self._body_paths)}
        bodies = self._body_poses().astype(float) if rows else np.empty((0, 7))
        cache = UsdGeom.XformCache()

        def pose(path: str) -> Pose:
            if not path:
                return HERE
            if path in rows:
                return bodies[rows[path], :3], bodies[rows[path], 3:]
            return usd.world_pose(cache, self.stage.GetPrimAtPath(path))

        return pose

    def _move_joint(self, name: str, position: float) -> None:
        moving = next(m for m in self._moving.values() if name in m.joints)
        joint, pose = moving.joints[name], self._poses()
        was, now = pose(joint.child), joint.child_at(pose(joint.parent), position)
        carried = moving.carried(joint.child)
        self._put_bodies({path: km.compose(*now, *km.relative(*was, *pose(path))) for path in carried})
        self._k += 1
        self.render()

    def _put_bodies(self, where: dict[str, Pose]) -> None:
        """Bodies brought there, at rest; those PhysX does not have yet, on the stage, where it will find them."""
        now = self._poses()
        found = {self._body_paths.index(path): pose for path, pose in where.items() if path in self._body_paths}
        for path in where.keys() - set(self._body_paths):
            self._starts.setdefault(path, now(path))
            usd.move_prim(self.stage.GetPrimAtPath(path), where[path])
        if not found:
            return
        poses, velocities = self._body_poses(), np.array(self._bodies.get_velocities(), dtype=np.float32)
        for i, pose in found.items():
            poses[i], velocities[i] = np.concatenate(pose), 0.0
        at = np.array(list(found), dtype=np.uint32)
        self._bodies.set_transforms(poses, at)
        self._bodies.set_velocities(velocities, at)

    def export_state(self, t_ns: int) -> SceneState:
        state, pose = SceneState(t_ns), self._poses()
        for moving in self._moving.values():
            for name, (path, on_body) in moving.parts.items():
                p, q = placed(pose(path), on_body)
                state.objects[name] = BodyPose(p.tolist(), q.tolist())
        state.joints = self.joint_positions()
        for ns, robot in self.robots.items():
            if robot.view is None:
                continue
            base = robot.frame(None)
            q, qd = robot.joint_state(robot.joints)
            state.robots[ns] = RobotState(
                ns=ns,
                root_pose=BodyPose([*base.p], [*base.q]),
                linear_vel=[*base.v],
                angular_vel=[*base.w],
                joint_positions=dict(zip(robot.joints, q)),
                joint_velocities=dict(zip(robot.joints, qd)),
                link_poses={
                    path.rsplit("/", 1)[-1]: BodyPose(tf[:3], tf[3:])
                    for path, tf in zip(robot.links, robot.link_transforms().tolist())
                },
            )
        return state

    # -- lidars ------------------------------------------------------------------------------------
    def lidar_ranges(self, ns: str, name: str, lidar: Any, rng: np.random.Generator) -> np.ndarray | None:
        entry = self.instance(ns).sensor(name)
        p, q = self.robot(ns).pose(entry.get("frame"))
        return self._lidars.ranges(lidar, p, q, self._k, rng)

    def _lidar_shapes(self) -> tuple[list[tuple[np.ndarray, np.ndarray]], rs.MovingParts]:
        """The colliders on the stage, each with the link or object it moves with."""
        moves_with: dict[str, tuple[str, int]] = {}
        moving: rs.MovingParts = {}
        for ns, robot in self.robots.items():
            if robot.view is not None:
                moving[ns] = ([], robot.link_transforms)
                moves_with.update({path: (ns, i) for i, path in enumerate(robot.links)})
        if self._body_paths:
            moving[MOVING_OBJECTS] = ([], self._body_poses)
            moves_with.update({path: (MOVING_OBJECTS, i) for i, path in enumerate(self._body_paths)})

        static: list[tuple[np.ndarray, np.ndarray]] = []
        cache = UsdGeom.XformCache()
        for prim, body in usd.colliders(self.stage):
            shape = triangles(prim)
            if shape is None:
                path = str(prim.GetPath())
                self.warn_once(path, f"lidar: the collider {path} ({prim.GetTypeName()}) is not a shape the lidar sees")
                continue
            vertices, faces = shape
            in_world = rs.transform(vertices, usd.world_matrix(cache, prim))
            owner = moves_with.get(str(body.GetPath())) if body is not None else None
            if body is None or owner is None:
                static.append((in_world, faces))
            else:
                on_body = rs.transform(in_world, np.linalg.inv(usd.body_matrix(cache, body)))
                moving[owner[0]][0].append((on_body, faces, owner[1]))
        return static, moving

    # -- for debugging -----------------------------------------------------------------------------
    def inspect(self, ns: str) -> dict[str, Any]:
        """What USD and PhysX have of a robot."""
        robot = self.robots[self.instance(ns).ns]
        root = self.stage.GetPrimAtPath(robot.inst.prim)
        links = zip(robot.links, robot.link_transforms().tolist()) if robot.view is not None else ()
        return {
            "scenes": [str(scene.GetPath()) for scene in usd.scenes(self.stage)],
            "articulation_roots": usd.with_api(root, UsdPhysics.ArticulationRootAPI),
            "bodies": usd.with_api(root, UsdPhysics.RigidBodyAPI),
            "joints": robot.joints,
            "links": {path: [round(x, 4) for x in tf[:3]] for path, tf in links},
        }

    def prim_pose(self, path: str) -> dict[str, Any]:
        """Where the stage has a prim, whatever it is: PhysX's motion is not in it."""
        prim = self.stage.GetPrimAtPath(path)
        if not prim or not prim.IsValid():
            raise ValueError(f"no prim at {path}")
        p, _ = usd.world_pose(UsdGeom.XformCache(), prim)
        return {"path": path, "position": [round(float(x), 4) for x in p]}
