"""One robot in PhysX, through its tensor API: where its frames and joints are, and what drives them.

PhysX does not write poses back to USD, so USD is read only for what stays the same: where a frame sits on its link."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any, NamedTuple

import numpy as np
from pxr import Usd, UsdGeom, UsdPhysics

from ... import kinematics as km
from ...core.scene import Instance
from . import usd

# (stiffness, damping) of a joint's drive where robot.yaml gives none
DEFAULT_GAINS = {"joint_velocity": (0.0, 1000.0), "joint_position": (1000.0, 100.0), "joint_effort": (0.0, 0.0)}
ONLY = np.zeros(1, dtype=np.uint32)  # which of the view's articulations a value is for: it holds one


class Frame(NamedTuple):
    link: int  # which of the articulation's links it rides on
    p: np.ndarray  # and where on it
    q: np.ndarray


BASE = Frame(0, np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0]))


class Articulation:
    def __init__(self, inst: Instance, stage: Usd.Stage, warn_once: Callable[[Any, str], None]) -> None:
        self.inst, self.stage, self.warn_once = inst, stage, warn_once
        self.view: Any = None  # PhysX's, one articulation in it; None: PhysX does not have the robot
        self.links: list[str] = []  # their prims' paths, and
        self.joints: list[str] = []  # the joints' names, in the view's order
        self._frames: dict[str, Frame | None] = {}
        self._centres = np.zeros((0, 3))  # of the links' mass, in the links' frames
        self._read: dict[str, np.ndarray] = {}  # what was read of the view since the last step
        self._told: dict[str, dict[str, float]] = {}  # actuator kind -> {joint: what it was told last}
        self._twist: Any = None
        self._new: set[str] = set()  # kinds told something since the last step

    # -- finding it in PhysX -----------------------------------------------------------------------
    def bind(self, physics_view: Any) -> str | None:
        """Find the robot in `physics_view`. Returns why PhysX does not have all of it, if so."""
        self.view = None
        self.stepped()
        root = self.stage.GetPrimAtPath(self.inst.prim)
        roots = usd.with_api(root, UsdPhysics.ArticulationRootAPI)
        if not roots:
            self.warn_once(
                (self.inst.ns, "no articulation"),
                f"{self.inst.ns}: no articulation root under {self.inst.prim}: nothing of it is built "
                "(a robot that is not an articulation is not supported)",
            )
            return None
        try:
            view = physics_view.create_articulation_view(roots[0])
            has = view.shared_metatype if view is not None and view.count == 1 else None
        except Exception:
            view = has = None
        bodies = len(usd.with_api(root, UsdPhysics.RigidBodyAPI))
        joints = sum(p.GetTypeName() in ("PhysicsRevoluteJoint", "PhysicsPrismaticJoint") for p in Usd.PrimRange(root))
        if view is None or has is None or has.link_count < bodies or has.dof_count < joints:
            found = f"{has.link_count} links, {has.dof_count} dofs" if has else "nothing"
            return f"{self.inst.ns}: PhysX has {found}; USD has {bodies} bodies, {joints} moving joints"
        links = list(view.link_paths[0])
        if links != self.links:
            self._frames.clear()
        self.view, self.links, self.joints = view, links, list(has.dof_names)
        self._centres = np.array(view.get_coms())[0][:, :3]
        return None

    def find(self, name: str) -> Usd.Prim | None:
        """The prim of that name in the robot's model, a link or something fixed on one."""
        for prim in Usd.PrimRange(self.stage.GetPrimAtPath(self.inst.prim)):
            if prim.GetName() == name and prim.IsA(UsdGeom.Xformable):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                return prim
        return None

    def _frame(self, name: str | None) -> Frame | None:
        if name is None:
            return BASE
        if name not in self._frames:
            self._frames[name] = self._locate(name)
        return self._frames[name]

    def _locate(self, name: str) -> Frame | None:
        prim = self.find(name)
        link = prim
        while link is not None and link.IsValid() and str(link.GetPath()) not in self.links:
            link = link.GetParent()
        if prim is None or link is None or not link.IsValid():
            return None
        cache = UsdGeom.XformCache()
        p, q = km.relative(*usd.world_pose(cache, link), *usd.world_pose(cache, prim))
        return Frame(self.links.index(str(link.GetPath())), p, q)

    def put_back(self) -> None:
        """Exactly where the stage has it, at rest."""
        cache, base = UsdGeom.XformCache(), self.stage.GetPrimAtPath(self.links[0])
        self.view.set_root_transforms(np.concatenate(usd.world_pose(cache, base), dtype=np.float32)[None], ONLY)
        self.view.set_root_velocities(np.zeros((1, 6), dtype=np.float32), ONLY)
        joints = np.zeros((1, self.view.max_dofs), dtype=np.float32)
        self.view.set_dof_velocities(joints, ONLY)
        for i, path in enumerate(self.view.dof_paths[0]):
            joints[0, i] = usd.joint_position(self.stage.GetPrimAtPath(path))
        self.view.set_dof_positions(joints, ONLY)
        self.stepped()

    # -- where it is -------------------------------------------------------------------------------
    def stepped(self) -> None:
        """The physics went on: what was read before is old."""
        self._read.clear()

    def _get(self, what: str) -> np.ndarray:
        value = self._read.get(what)
        if value is None:
            value = self._read[what] = np.asarray(getattr(self.view, f"get_{what}")())[0]
        return value

    def link_transforms(self) -> np.ndarray:
        """(links, 7): position and quaternion (xyzw) of each in the world."""
        return self._get("link_transforms")

    def has_frame(self, name: str | None) -> bool:
        return self.view is not None and self._frame(name) is not None

    def has_joint(self, name: str) -> bool:
        return name in self.joints

    def pose(self, name: str | None) -> tuple[np.ndarray, np.ndarray]:
        f = self._frame(name)
        assert f is not None
        tf = self.link_transforms()[f.link]
        return km.compose(tf[:3], tf[3:7], f.p, f.q)

    def frame(self, name: str | None, acceleration: bool = False) -> km.FrameState:
        f = self._frame(name)
        assert f is not None
        return km.frame_state(
            self.link_transforms()[f.link],
            self._get("link_velocities")[f.link],
            self._centres[f.link],
            f.p,
            f.q,
            self._get("link_accelerations")[f.link] if acceleration else None,
        )

    def joint_state(self, names: Sequence[str]) -> tuple[list[float], list[float]]:
        at = [self.joints.index(n) for n in names]
        return self._get("dof_positions")[at].tolist(), self._get("dof_velocities")[at].tolist()

    # -- what drives it ----------------------------------------------------------------------------
    def set_drives(self) -> None:
        """The built actuators' gains, and again what they were told: PhysX has forgotten it when it loaded the robot
        anew."""
        stiffness = np.array(self.view.get_dof_stiffnesses(), dtype=np.float32)
        damping = np.array(self.view.get_dof_dampings(), dtype=np.float32)
        for name in self.inst.actuators:
            e = self.inst.actuator(name)
            if e["kind"] == "base_twist":
                continue
            ks, kd = DEFAULT_GAINS[e["kind"]]
            for joint in e["joints"]:
                i = self.joints.index(joint)
                stiffness[0, i], damping[0, i] = float(e.get("stiffness", ks)), float(e.get("damping", kd))
        self.view.set_dof_stiffnesses(stiffness, ONLY)
        self.view.set_dof_dampings(damping, ONLY)
        self._new = set(self._told)

    def tell(self, kind: str, payload: Any) -> None:
        """As PhysicsEngine.set_command: it applies from the next step on."""
        if kind == "base_twist":
            self._twist = payload
            return
        for joint in payload:
            if joint not in self.joints:
                raise ValueError(f"{self.inst.ns} has no joint {joint!r}")
        self._told.setdefault(kind, {}).update(payload)
        self._new.add(kind)

    def forget(self) -> None:
        """No command is held any more."""
        self._told.clear()
        self._new.clear()
        self._twist = None

    def apply(self) -> None:
        """Before a step: a drive's target is set once, an effort and the base's twist at every step."""
        if self.view is None:
            return
        for kind in self._new:
            if kind == "joint_position":
                self.view.set_dof_position_targets(self._targets(kind, self.view.get_dof_position_targets()), ONLY)
            elif kind == "joint_velocity":
                self.view.set_dof_velocity_targets(self._targets(kind, self.view.get_dof_velocity_targets()), ONLY)
        self._new.clear()
        if self._told.get("joint_effort"):
            zero = np.zeros((1, self.view.max_dofs), dtype=np.float32)
            self.view.set_dof_actuation_forces(self._targets("joint_effort", zero), ONLY)
        if self._twist is not None:
            v, w = self._twist
            q = np.asarray(self.view.get_root_transforms())[0][3:7]
            velocity = np.concatenate([km.rotate(q, v), km.rotate(q, w)]).astype(np.float32)[None, :]
            self.view.set_root_velocities(velocity, ONLY)
            if not any((*v, *w)):  # told to stop: it stops, and is the physics' again
                self._twist = None

    def _targets(self, kind: str, values: Any) -> np.ndarray:
        out = np.array(values, dtype=np.float32)
        for joint, value in self._told[kind].items():
            out[0, self.joints.index(joint)] = value
        return out
