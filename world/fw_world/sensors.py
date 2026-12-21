"""S2: what an instance publishes from the physics: imu, joint_state, odometry and truth.

Everything is read from PhysX through one tensor-API articulation view per instance (PhysX does
not write poses back to USD, so USD is read only once, for each frame's fixed offset on its link).
Messages go out through the world's own rclpy node, at `protocol.due` steps, stamped with the
step's simulated time, before that step's /clock (the order lockstep needs).

camera, depth and lidar (S4) are made in perception.py and published from here; custom entries
have no source yet, so they are not built and not listed in /fw_sim/world (fw goes by that list).
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Callable, Sequence
from typing import Any

import numpy as np

from . import kinematics as km
from . import protocol
from .common import WarnOnceMixin
from .core.ros_msgs import (
    as_uint8,
    camera_info_msg,
    cloud_msg,
    image_msg,
    imu_msg,
    joint_msg,
    laser_msg,
    make_stamp,
    navsat_msg,
    odom_msg,
)
from .ros_io import msg_class

__all__ = [
    "BUILT_HERE",
    "Frame",
    "InstanceSensors",
    "as_uint8",
    "camera_info_msg",
    "cloud_msg",
    "image_msg",
    "imu_msg",
    "joint_msg",
    "laser_msg",
    "navsat_msg",
    "odom_msg",
]

BUILT_HERE = ("imu", "joint_state", "odometry", "camera", "depth", "lidar", "gps")


def _usd_pose(cache: Any, prim: Any) -> tuple[np.ndarray, np.ndarray]:
    m = cache.GetLocalToWorldTransform(prim)
    t = m.ExtractTranslation()
    r = m.RemoveScaleShear().ExtractRotationQuat()
    im = r.GetImaginary()
    return np.array([t[0], t[1], t[2]]), np.array([im[0], im[1], im[2], r.GetReal()])


class Frame:
    """robot.yaml's `frame`: a link of the articulation, or a prim fixed below one."""

    def __init__(self, name: str | None, link_index: int, offset_p: np.ndarray, offset_q: np.ndarray) -> None:
        self.name, self.link, self.offset_p, self.offset_q = name, link_index, offset_p, offset_q


class InstanceSensors(WarnOnceMixin):
    """The S2 publishers of one instance. Publishers live as long as the instance; the physics
    binding (`bind`) is redone whenever the physics view is rebuilt (an instance added or removed)."""

    def __init__(
        self,
        inst: Any,
        node: Any,
        qos: Any,
        log: Callable[..., None],
        link_path: Callable[[str], str],
        scene: Callable[[], Any] | None = None,
    ) -> None:
        self.inst, self.node, self.qos, self.log, self.link_path, self.scene = inst, node, qos, log, link_path, scene
        self.view: Any = None
        self.link_paths: list[str] = []
        self.dof_names: list[str] = []
        self.coms: np.ndarray = np.zeros((0, 3))
        self.pubs: dict[str, tuple[dict[str, Any], Any]] = {}
        self.truth_pubs: dict[str, Any] = {}
        self.frames: dict[str, Frame] = {}
        self.dofs: dict[str, np.ndarray] = {}
        self.odom_origin: dict[str, tuple[np.ndarray, np.ndarray]] = {}
        self.sent: dict[str, int] = {}
        self.warned: set[Any] = set()
        self.reuse: dict[str, Any] = {}
        self.cameras: dict[str, Any] = {}
        self.camera_targets: dict[tuple[Any, ...], Any] = {}
        self.lidars: dict[str, Any] = {}
        self.info_pubs: dict[str, Any] = {}
        self.geo_origin: tuple[float, float, float] = protocol.GEO_ORIGIN
        self.epoch = 0
        self.rngs: dict[str, np.random.Generator] = {}
        self.lidar_cost: list[Any] = [0.0, 0]
        self.last_shot: dict[str, int] = {}

    # -- building ------------------------------------------------------------------------
    def articulation_root(self, stage: Any) -> str | None:
        from pxr import Usd, UsdPhysics  # pyright: ignore[reportMissingImports]

        roots = [
            str(p.GetPath())
            for p in Usd.PrimRange(stage.GetPrimAtPath(self.inst.prim))
            if p.HasAPI(UsdPhysics.ArticulationRootAPI)  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
        ]
        return roots[0] if roots else None

    def expected(self, stage: Any) -> tuple[int, int]:
        """(rigid bodies, joints) under the instance in USD: what a complete articulation holds."""
        from pxr import Usd, UsdPhysics  # pyright: ignore[reportMissingImports]

        bodies = joints = 0
        for p in Usd.PrimRange(stage.GetPrimAtPath(self.inst.prim)):
            if p.HasAPI(UsdPhysics.RigidBodyAPI):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                bodies += 1
            elif p.IsA(UsdPhysics.RevoluteJoint) or p.IsA(UsdPhysics.PrismaticJoint):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                joints += 1
        return bodies, joints

    def bind(self, sim_view: Any, stage: Any) -> str | None:
        """Make the articulation view and resolve frames and joints. Returns None when bound, or why
        the physics does not hold this instance completely (the caller reloads the physics once)."""
        self.view = None
        root = self.articulation_root(stage)
        if root is None:
            self.warn_once(
                "noroot",
                f"{self.inst.ns}: no articulation root under {self.inst.prim}; "
                "no sensors or truth (a robot that is not an articulation is not supported yet)",
            )
            return None
        try:
            view = sim_view.create_articulation_view(root)
            meta = view.shared_metatype if view is not None and view.count == 1 else None
        except Exception:
            view = meta = None
        bodies, joints = self.expected(stage)
        if view is None or meta is None or meta.link_count < bodies or meta.dof_count < joints:
            have = f"{meta.link_count} links, {meta.dof_count} dofs" if meta else "nothing"
            return f"{self.inst.ns}: PhysX has {have}; USD has {bodies} bodies, {joints} moving joints"
        self.view = view
        self.link_paths = list(view.link_paths[0])
        self.dof_names = list(meta.dof_names)
        self.coms = np.asarray(view.get_coms())[0][:, :3]
        self.build(stage)
        return None

    def frame(self, name: str, stage: Any, cache: Any) -> Frame:
        """Resolve a frame by prim name (Instances.link_path) to its link and fixed offset."""
        if name in self.frames:
            return self.frames[name]
        from pxr import Sdf  # pyright: ignore[reportMissingImports]

        path = self.link_path(name)
        p = Sdf.Path(path)
        while p != Sdf.Path.absoluteRootPath and str(p) not in self.link_paths:
            p = p.GetParentPath()
        if str(p) not in self.link_paths:
            raise ValueError(f"frame {name!r} ({path}) is not on any link of the articulation")
        lp, lq = _usd_pose(cache, stage.GetPrimAtPath(p))
        fp, fq = _usd_pose(cache, stage.GetPrimAtPath(path))
        op, oq = km.relative(lp, lq, fp, fq)
        f = Frame(name, self.link_paths.index(str(p)), op, oq)
        self.frames[name] = f
        return f

    def frame_pose(self, name: str | None = None) -> tuple[np.ndarray, np.ndarray] | None:
        """The world pose (p, q xyzw) of the frame `name` (None: articulation root link) now, from physics."""
        if self.view is None:
            return None
        if name is None:
            f = Frame(None, 0, np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0]))
        else:
            existing = self.frames.get(name)
            if existing is None:
                import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
                from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

                f = self.frame(name, stage_utils.get_current_stage(), UsdGeom.XformCache())
            else:
                f = existing
        tf = np.asarray(self.view.get_link_transforms())[0][f.link]
        return km.compose(tf[:3], tf[3:7], f.offset_p, f.offset_q)

    def build(self, stage: Any) -> None:
        from pxr import UsdGeom  # pyright: ignore[reportMissingImports]

        cache = UsdGeom.XformCache()
        robot, ns = self.inst.robot, self.inst.ns
        built: list[str] = []
        for n, e in robot["sensors"].items():
            kind = e["kind"]
            if kind not in BUILT_HERE:
                self.warn_once(("later", n), f"{ns}/{n}: {kind} is not built yet (custom: later)")
                continue
            try:
                if kind == "joint_state":
                    missing = [j for j in e["joints"] if j not in self.dof_names]
                    if missing:
                        raise ValueError(f"joints {missing} are not in the model (it has {self.dof_names})")
                    self.dofs[n] = np.array([self.dof_names.index(j) for j in e["joints"]])
                else:
                    self.frame(e.get("frame") or n, stage, cache)
                if kind in ("camera", "depth") and n not in self.cameras:
                    from sensor_msgs.msg import CameraInfo  # pyright: ignore[reportMissingImports]

                    from .perception import Camera

                    self.cameras[n] = Camera(
                        n, e, self.link_path(e.get("frame") or n), stage, targets=self.camera_targets
                    )
                    self.info_pubs[n] = self.node.create_publisher(
                        CameraInfo, protocol.sensor_topic(ns, n) + "/camera_info", self.qos
                    )
                if kind == "lidar" and n not in self.lidars:
                    from .perception import Lidar

                    self.lidars[n] = Lidar(n, e, self.inst.ns, self.scene)
            except ValueError as err:
                self.warn_once(("bad", n), f"{ns}/{n}: not built: {err}")
                continue
            built.append(n)
            if n not in self.pubs:
                self.pubs[n] = (
                    e,
                    self.node.create_publisher(
                        msg_class(protocol.sensor_type(e)), protocol.sensor_topic(ns, n), self.qos
                    ),
                )
        truth: list[str] = []
        for link in robot["truth"]:
            try:
                self.frame(link, stage, cache)
            except ValueError as err:
                self.warn_once(("truth", link), f"{ns}/truth/{link}: not built: {err}")
                continue
            truth.append(link)
            if link not in self.truth_pubs:
                from nav_msgs.msg import Odometry  # pyright: ignore[reportMissingImports]

                self.truth_pubs[link] = self.node.create_publisher(Odometry, protocol.truth_topic(ns, link), self.qos)
        self.inst.sensors, self.inst.truth = built, truth

    def reset(self, epoch: int | None = None) -> None:
        self.odom_origin.clear()
        self.sent.clear()
        self.last_shot.clear()
        self.rngs.clear()
        for lidar in self.lidars.values():
            if hasattr(lidar, "reset"):
                lidar.reset()
        if epoch is not None:
            self.epoch = epoch

    def rng(self, n: str) -> np.random.Generator:
        if n not in self.rngs:
            seed = int.from_bytes(hashlib.sha256(f"{self.epoch}:{self.inst.ns}/{n}".encode()).digest()[:8], "little")
            self.rngs[n] = np.random.default_rng(seed)
        return self.rngs[n]

    def close(self) -> None:
        for c in self.cameras.values():
            c.destroy()
        for pub in self.info_pubs.values():
            self.node.destroy_publisher(pub)
        self.cameras, self.camera_targets, self.lidars, self.info_pubs = {}, {}, {}, {}
        for _, pub in self.pubs.values():
            self.node.destroy_publisher(pub)
        for pub in self.truth_pubs.values():
            self.node.destroy_publisher(pub)
        self.pubs, self.truth_pubs, self.view = {}, {}, None

    # -- publishing ----------------------------------------------------------------------
    def camera_rates(self) -> list[Any]:
        return [self.pubs[n][0].get("rate") for n in self.cameras if n in self.pubs] if self.view is not None else []

    def is_due(self, n: str, e: dict[str, Any], k: int, dt: float, grid: float | None) -> bool:
        if n in self.cameras:
            return protocol.due_on_grid(e.get("rate"), k, dt, grid)
        return protocol.due(e.get("rate"), k, dt)

    def needs_render(self, k: int, dt: float, grid: float | None) -> bool:
        return self.view is not None and any(
            self.is_due(n, self.pubs[n][0], k, dt, grid) for n in self.cameras if n in self.pubs
        )

    def _build_sensor_msg(
        self,
        n: str,
        e: dict[str, Any],
        topic: str,
        stamp: Any,
        state: Callable[[str, bool], km.FrameState],
        q: np.ndarray | None,
        qd: np.ndarray | None,
        gravity: Sequence[float],
        k: int,
        stamp_of: Callable[[float | None], int | None] | None,
        shot_due: Callable[[str, dict[str, Any], int], bool] | None = None,
    ) -> Any | None:
        kind = e["kind"]
        frame = e.get("frame") or n
        if kind == "imu":
            return imu_msg(stamp, frame, *km.imu_reading(state(frame, True), gravity), m=self.reuse.get(topic))
        if kind == "odometry":
            s = state(frame, False)
            if n not in self.odom_origin:
                self.odom_origin[n] = (s.p, s.q)
            p, qq = km.relative(*self.odom_origin[n], s.p, s.q)
            return odom_msg(stamp, "odom", frame, p, qq, *km.body_twist(s), m=self.reuse.get(topic))
        if kind in ("camera", "depth"):
            # the frame the annotators hold is of a render before (one behind): published once it is the camera's,
            # stamped with its render's time. A view's render in between (40 Hz beside a 20 Hz camera) is not one.
            c = self.cameras[n]
            shot_ns = stamp_of(c.frame_time()) if stamp_of else None
            if shot_ns is None or shot_ns <= self.last_shot.get(n, -1) or (shot_due and not shot_due(n, e, shot_ns)):
                return None
            frame_data = c.read(rng=self.rng(n) if kind == "depth" else None)
            if frame_data is None:
                return None
            self.last_shot[n] = shot_ns
            c.shot = shot_ns
            shot = make_stamp(shot_ns)
            self.info_pubs[n].publish(camera_info_msg(shot, frame, c.w, c.h, c.k))
            return image_msg(shot, frame, c.w, c.h, *frame_data)
        if kind == "gps":
            h, v = protocol.gps_noise(e)
            p = state(frame, False).p
            if h or v:
                p = p + self.rng(n).normal(0.0, 1.0, 3) * np.array([h, h, v])
            return navsat_msg(stamp, frame, *km.navsat(p.tolist(), self.geo_origin), h, v, m=self.reuse.get(topic))
        if kind == "lidar":
            s = state(frame, False)
            lidar = self.lidars[n]
            t0 = time.perf_counter()
            ranges = lidar.scan(s.p, s.q, k, rng=self.rng(n))
            self.lidar_cost[0] += time.perf_counter() - t0
            self.lidar_cost[1] += 1
            return laser_msg(stamp, frame, lidar, ranges) if e.get("scan") else cloud_msg(stamp, frame, lidar, ranges)
        idx = self.dofs[n]
        assert q is not None and qd is not None
        return joint_msg(stamp, frame, e["joints"], q[idx], qd[idx], m=self.reuse.get(topic))

    def stage_cameras(
        self,
        dt: float,
        grid: float | None,
        stamp_of: Callable[[float | None], int | None] | None,
        rendered: bool,
    ) -> list[tuple[str, dict[str, Any], Any, int]]:
        """Launch GPU kernels and async pinned DMA for every camera with a fresh due frame (no sync yet)."""
        if not rendered or self.view is None or not self.cameras:
            return []
        dt_ns = round(dt * 1e9)
        staged: list[tuple[str, dict[str, Any], Any, int]] = []
        for n, c in self.cameras.items():
            entry_pub = self.pubs.get(n)
            if entry_pub is None:
                continue
            e, pub = entry_pub
            shot_ns = stamp_of(c.frame_time()) if stamp_of else None
            if shot_ns is None or shot_ns <= self.last_shot.get(n, -1):
                continue
            if not self.is_due(n, e, round(shot_ns / dt_ns), dt, grid):
                continue
            rng = self.rng(n) if e["kind"] == "depth" else None
            if c.stage_kernel(rng=rng):
                staged.append((n, e, pub, shot_ns))
        return staged

    def enqueue_camera_dmas(self, staged: list[tuple[str, dict[str, Any], Any, int]]) -> None:
        """Enqueue async pinned host DMAs for cameras staged in `stage_cameras()`."""
        for n, _, _, _ in staged:
            self.cameras[n].stage_dma()

    def publish(
        self,
        k: int,
        dt: float,
        t_ns: int,
        gravity: Sequence[float],
        grid: float | None = None,
        stamp_of: Callable[[float | None], int | None] | None = None,
        rendered: bool = False,
        staged_cameras: list[tuple[str, dict[str, Any], Any, int]] | None = None,
    ) -> None:
        """The sensors due at step k. A camera's frame comes after a render (`rendered`): the one its annotators
        hold, when it is of a step the camera is due at (stamp_of maps its render's time to that step's t_ns)."""
        if self.view is None:
            return

        if staged_cameras is None and rendered and self.cameras:
            staged_cameras = self.stage_cameras(dt, grid, stamp_of, rendered)
            if staged_cameras:
                from .perception import sync_cameras

                self.enqueue_camera_dmas(staged_cameras)
                sync_cameras()

        non_cam_due = [
            (n, e, pub) for n, (e, pub) in self.pubs.items() if n not in self.cameras and self.is_due(n, e, k, dt, grid)
        ]

        if staged_cameras:
            for n, e, pub, shot_ns in staged_cameras:
                c = self.cameras[n]
                frame = e.get("frame") or n
                topic = protocol.sensor_topic(self.inst.ns, n)
                self.last_shot[n] = shot_ns
                c.shot = shot_ns
                shot = make_stamp(shot_ns)
                info_msg, img_msg = c.finish_ros_msgs(shot, frame)
                self.info_pubs[n].publish(info_msg)
                pub.publish(img_msg)
                self.count(topic)

        if not non_cam_due and not self.truth_pubs:
            return
        stamp = make_stamp(t_ns)
        needs_pose = bool(self.truth_pubs) or any(e["kind"] != "joint_state" for _, e, _ in non_cam_due)
        tf = np.asarray(self.view.get_link_transforms())[0] if needs_pose else None
        vel = np.asarray(self.view.get_link_velocities())[0] if needs_pose else None
        acc = (
            np.asarray(self.view.get_link_accelerations())[0]
            if any(e["kind"] == "imu" for _, e, _ in non_cam_due)
            else None
        )
        q = qd = None
        if any(e["kind"] == "joint_state" for _, e, _ in non_cam_due):
            q = np.asarray(self.view.get_dof_positions())[0]
            qd = np.asarray(self.view.get_dof_velocities())[0]

        def state(name: str, with_acc: bool = False) -> km.FrameState:
            assert tf is not None and vel is not None
            f = self.frames[name]
            return km.frame_state(
                tf[f.link],
                vel[f.link],
                self.coms[f.link],
                f.offset_p,
                f.offset_q,
                acc[f.link] if (with_acc and acc is not None) else None,
            )

        for n, e, pub in non_cam_due:
            topic = protocol.sensor_topic(self.inst.ns, n)
            m = self._build_sensor_msg(n, e, topic, stamp, state, q, qd, gravity, k, stamp_of)
            if m is None:
                continue
            pub.publish(m)
            if e["kind"] in ("imu", "odometry", "joint_state", "gps"):
                self.reuse[topic] = m
            self.count(topic)

        for link, pub in self.truth_pubs.items():
            s = state(link)
            topic = protocol.truth_topic(self.inst.ns, link)
            m = odom_msg(stamp, "world", link, s.p, s.q, *km.body_twist(s), m=self.reuse.get(topic))
            pub.publish(m)
            self.reuse[topic] = m
            self.count(topic)

    def count(self, topic: str) -> None:
        self.sent[topic] = self.sent.get(topic, 0) + 1

    def take_lidar_cost(self) -> tuple[float, int]:
        """Return and reset accumulated `(wall_seconds, scan_count)` for LiDAR scans."""
        sec, n = float(self.lidar_cost[0]), int(self.lidar_cost[1])
        self.lidar_cost = [0.0, 0]
        return sec, n
