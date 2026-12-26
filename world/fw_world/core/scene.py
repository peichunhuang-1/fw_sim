"""What stands in the world: its objects and robots by name, how they are edited, and what is refused. The same for every
simulator; each adds what puts the things there."""

from __future__ import annotations

import math
from abc import ABC, abstractmethod
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

from .. import protocol, robot_schema, world_schema
from ..common import is_finite_number, parse_vec3
from .bodies import HERE, Body, Pose, object_quat, placed, places

TopologyEditMode = Literal["in_place", "rebuild_on_pause", "restart_required"]
StreamTransport = Literal["rtsp_h264", "h264_http", "mjpeg_http"]


@dataclass(frozen=True)
class BackendCapabilities:
    """What a simulator can do, as the extension is told (spec/control-protocol-v2.md)."""

    lockstep: bool = True
    hot_edit_pose: bool = True
    hot_edit_topology: TopologyEditMode = "in_place"
    views_stream: tuple[StreamTransport, ...] = ("mjpeg_http",)
    model_formats: tuple[str, ...] = (".urdf",)
    sensors: tuple[str, ...] = ("imu", "joint_state", "odometry", "gps", "camera", "depth", "lidar")
    particles: bool = False
    # what becomes of an asset's model (fw-sim spec backends; spec/backends.md): the asset.yaml model key it loads,
    # the mesh files it reads, whether colours and textures survive, how it makes collision shapes
    asset_model_key: str = "default"
    mesh_formats: tuple[str, ...] = ()
    keeps_colors: str = "yes"
    keeps_textures: str = "no"
    collision_approx: str = ""

    def assets_dict(self) -> dict[str, Any]:
        return {
            "asset_model_key": self.asset_model_key,
            "model_formats": list(self.model_formats),
            "mesh_formats": list(self.mesh_formats),
            "keeps_colors": self.keeps_colors,
            "keeps_textures": self.keeps_textures,
            "collision_approx": self.collision_approx,
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "lockstep": self.lockstep,
            "hot_edit_pose": self.hot_edit_pose,
            "hot_edit_topology": self.hot_edit_topology,
            "views_stream": list(self.views_stream),
            "model_formats": list(self.model_formats),
            "sensors": list(self.sensors),
            "particles": self.particles,
        }


@dataclass(frozen=True)
class ObjectJoint:
    """A joint of an object: `kind` hinge (rad) or slide (m), its range (None: it has none) and where it is now."""

    kind: str
    range: tuple[float, ...] | None
    position: float

    def describe(self) -> dict[str, Any]:
        """In world.yaml's units: degrees or metres."""

        def said(x: float) -> float:
            return round(math.degrees(x) if self.kind == "hinge" else x, 4)

        return {
            "type": self.kind,
            "range": [said(x) for x in self.range] if self.range else None,
            "position": said(self.position),
        }


@dataclass
class Instance:
    """A robot placed in the world. `sensors`, `actuators` and `truth` name what the world built of its robot.yaml: fw
    goes by /fw_sim/world, which lists these, and not by the file."""

    ns: str
    robot: dict[str, Any]
    prim: str
    position: list[float]
    yaw: float = 0.0
    sensors: list[str] = field(default_factory=list)
    actuators: list[str] = field(default_factory=list)
    truth: list[str] = field(default_factory=list)

    def sensor(self, name: str) -> dict[str, Any]:
        return self.robot["sensors"][name]

    def actuator(self, name: str) -> dict[str, Any]:
        return self.robot["actuators"][name]

    def build(
        self,
        kinds: Collection[str],
        has_frame: Callable[[str], bool],
        has_joint: Callable[[str], bool],
    ) -> list[str]:
        """Name as built what the simulator can give: the sensor `kinds` it has, each entry whose frame and joints are
        in the model. A sensor without a frame is on the link of its own name, which its messages have as their
        frame_id, or on the base when there is no such link. Returns why, for each entry left out."""
        problems: list[str] = []
        for n, e in self.robot["sensors"].items():
            if not e.get("frame") and has_frame(n):
                e["frame"] = n

        def fits(where: str, e: dict[str, Any], frames: Sequence[str]) -> bool:
            missing = [f"frame {f!r}" for f in frames if not has_frame(f)]
            missing += [f"joint {j!r}" for j in e.get("joints") or [] if not has_joint(j)]
            if missing:
                problems.append(f"{self.ns}/{where} is not built: the model has no {', no '.join(missing)}")
            return not missing

        self.sensors, self.actuators, self.truth = [], [], []
        for n, e in self.robot["sensors"].items():
            if e["kind"] not in kinds:
                problems.append(f"{self.ns}/{n} is not built: this simulator has no {e['kind']} sensor")
            elif fits(n, e, [e["frame"]] if e.get("frame") else []):
                self.sensors.append(n)
        for n, e in self.robot["actuators"].items():
            if e["kind"] == "custom":
                problems.append(f"{self.ns}/{n} is not built: a custom actuator is the robot's own")
            elif fits(n, e, []):
                self.actuators.append(n)
        for link in self.robot["truth"]:
            if fits(f"truth/{link}", {}, [link]):
                self.truth.append(link)
        return problems

    def describe(self) -> dict[str, Any]:
        return protocol.describe_instance(self.ns, self.robot, self.sensors, self.actuators, self.truth)

    def cameras(self) -> dict[str, dict[str, Any]]:
        """Its built cameras and depths, for the extension's viewer."""
        out: dict[str, dict[str, Any]] = {}
        for n in sorted(self.sensors):
            e = self.sensor(n)
            if e["kind"] not in ("camera", "depth"):
                continue
            m = robot_schema.camera_model(e)
            out[n] = {"kind": e["kind"], "width": int(m["width"]), "height": int(m["height"]), "rate": e.get("rate")}
        return out

    def summary(self) -> dict[str, Any]:
        r = self.robot
        return {
            "ns": self.ns,
            "robot": r["name"],
            "path": r["path"],
            "prim": self.prim,
            "position": list(self.position),
            "yaw": self.yaw,
            "built": {"sensors": list(self.sensors), "actuators": list(self.actuators), "truth": list(self.truth)},
            "topics": protocol.instance_topics(self.ns, r),
            "cameras": self.cameras(),
            "declared": {
                "sensors": sorted(r["sensors"]),
                "actuators": sorted(r["actuators"]),
                "truth": list(r["truth"]),
            },
        }


class Scene(ABC):
    """The objects and robots in the world. Every edit is made while the world is paused."""

    backend_name = "unknown"
    render_backend_name = "unknown"
    prim_root = "/World"  # where the simulator keeps the robots: the extension shows it

    def __init__(self) -> None:
        self.objects: dict[str, dict[str, Any]] = {}  # a change makes another dict of it
        self.instances: dict[str, Instance] = {}
        self.log: Callable[..., None] = lambda text, level="info": print(f"[fw_sim] {text}", flush=True)
        self._places: tuple[object, dict[str, tuple[Body | None, Pose]]] = None, {}  # bodies.places of which objects

    # -- what the simulator does -----------------------------------------------------------------
    @abstractmethod
    def capabilities(self) -> BackendCapabilities: ...

    @abstractmethod
    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        """Add an object, or replace the one of that name."""

    @abstractmethod
    def update_object_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        """Move an object; never rebuilds the scene."""

    @abstractmethod
    def remove_object(self, name: str) -> None: ...

    @abstractmethod
    def object_joints(self) -> dict[str, ObjectJoint]:
        """The joints of world.yaml's objects: one that world.yaml gives by the name of the object on it, one of a model
        file as "<object>/<joint>"."""

    @abstractmethod
    def _move_joint(self, name: str, position: float) -> None:
        """Bring a joint there (rad or m), at rest, with what hangs on it."""

    @abstractmethod
    def add_instance(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: Sequence[float] | None = None,
        yaw: float = 0.0,
    ) -> dict[str, Any]:
        """Place a robot; returns its summary."""

    @abstractmethod
    def remove_instance(self, ns: str) -> None: ...

    @abstractmethod
    def link_pose(self, ns: str, link: str | None = None) -> Pose | None:
        """World pose (position, quaternion xyzw) of robot `ns`'s link (None: its base); None: there is no such link."""

    @abstractmethod
    def _body_pose(self, name: str) -> Pose:
        """Where a moving body of world.yaml's objects (bodies.places) is now."""

    def object_pose(self, name: str) -> Pose | None:
        """Where an object of world.yaml is now, a group too, or a part of one ("door/leaf"); None: there is no such."""
        if self._places[0] is not self.objects:
            self._places = self.objects, places(self.objects)
        if name not in self._places[1]:
            return None
        body, on = self._places[1][name]
        return on if body is None else placed(self._body_pose(body.name), on)

    def frame_of(self, view: Mapping[str, Any]) -> Pose | None:
        """Where the frame that a view (world_schema.view_spec) is given in is now: that of a robot's link, or one on an
        object or in the world, which stands still; None: what it goes along with is not there."""
        if view.get("follow") is not None:
            return self.link_pose(view["follow"], view.get("link"))
        on = HERE if view.get("parent") is None else self.object_pose(view["parent"])
        within = view.get("frame")
        return on if on is None or within is None else placed(on, (np.array(within["position"]), object_quat(within)))

    def set_object_joint(self, name: str, position: float) -> dict[str, Any]:
        """Open a door: a joint brought to `position` (degrees or m), at rest. A reset puts it back to its start."""
        joint = self.object_joints().get(name)
        if joint is None:
            raise ValueError(f"no joint {name!r} (there are: {', '.join(sorted(self.object_joints())) or 'none'})")
        if not is_finite_number(position):
            raise ValueError(f"{name}: position must be a number, got {position!r}")
        value = math.radians(position) if joint.kind == "hinge" else float(position)
        if joint.range and not joint.range[0] - 1e-6 <= value <= joint.range[1] + 1e-6:
            raise ValueError(f"{name}: {position:g} is outside its range {joint.describe()['range']}")
        self._move_joint(name, value)
        return self.object_joints()[name].describe()

    def joint_positions(self) -> dict[str, float]:
        return {name: joint.position for name, joint in self.object_joints().items()}

    # -- the record --------------------------------------------------------------------------------
    def objects_spec(self) -> dict[str, Any]:
        return {name: dict(o) for name, o in self.objects.items()}

    def namespaces(self) -> set[str]:
        return set(self.instances)

    def instances_describe(self) -> list[dict[str, Any]]:
        return [self.instances[ns].describe() for ns in sorted(self.instances)]

    def instances_summary(self) -> list[dict[str, Any]]:
        return [self.instances[ns].summary() for ns in sorted(self.instances)]

    def instance(self, ns: str) -> Instance:
        inst = self.instances.get(ns)
        if inst is None:
            raise ValueError(f"no instance {ns!r} (there are: {', '.join(sorted(self.instances)) or 'none'})")
        return inst

    def object(self, name: str) -> dict[str, Any]:
        o = self.objects.get(name)
        if o is None:
            raise ValueError(f"no object {name!r} (there are: {', '.join(sorted(self.objects)) or 'none'})")
        return o

    def check_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        """`spec` as world.yaml's rules read it, or a refusal."""
        if not robot_schema.NAME.match(name):
            raise ValueError(f"object name '{name}': {robot_schema.NAME_RULE}")
        return world_schema.object_spec(name, spec)

    def set_object_pose(
        self, name: str, position: list[float], yaw: float | None, rotation: list[float] | None
    ) -> dict[str, Any]:
        """The object's record moved; what is not given stays as it was."""
        o = dict(self.object(name))
        if "parent" in o:
            raise ValueError(f"{name} is held by {o['parent']}: to be elsewhere on that, it is to be built again")
        where = parse_vec3(position, f"objects.{name}.position")
        if rotation is not None:
            o["rotation"] = parse_vec3(rotation, f"objects.{name}.rotation")
        elif yaw is not None:
            o["yaw"] = float(yaw)
            o.pop("rotation", None)  # it would win over the yaw
        o["position"] = where
        self.objects = {**self.objects, name: o}
        return o

    def new_instance(
        self, robot_yaml: str, ns: str | None = None, position: Sequence[float] | None = None, yaw: float = 0.0
    ) -> Instance:
        """The record of a robot to place: its robot.yaml read and its name checked. Not placed yet."""
        suffixes = tuple(dict.fromkeys((*robot_schema.MODEL_SUFFIXES, *self.capabilities().model_formats)))
        robot = robot_schema.load_robot(robot_yaml, model_suffixes=suffixes)
        ns = ns or protocol.next_ns(self.instances)
        if not robot_schema.NAME.match(ns):
            raise ValueError(f"instance name '{ns}': {robot_schema.ROBOT_NAME_RULE}")
        if ns in self.instances:
            raise ValueError(f"instance {ns!r} is already in the world")
        where = [float(x) for x in position] if position is not None else [0.0, float(len(self.instances)), 0.0]
        return Instance(ns, robot, f"{self.prim_root}/{ns}", where, float(yaw))
