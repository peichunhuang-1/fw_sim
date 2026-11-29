"""S2: what an instance publishes from the physics: imu, joint_state, odometry and truth.

Everything is read from PhysX through one tensor-API articulation view per instance (PhysX does
not write poses back to USD, so USD is read only once, for each frame's fixed offset on its link).
Messages go out through the world's own rclpy node, at `protocol.due` steps, stamped with the
step's simulated time, before that step's /clock (the order lockstep needs).

camera, depth and lidar (S4) are made in perception.py and published from here; custom entries
have no source yet, so they are not built and not listed in /fw_sim/world (fw goes by that list).
"""

import array
import time

import numpy as np

from . import kinematics as km
from . import protocol
from .ros_io import msg_class

BUILT_HERE = ("imu", "joint_state", "odometry", "camera", "depth", "lidar", "gps")


def _usd_pose(cache, prim):
    m = cache.GetLocalToWorldTransform(prim)
    t = m.ExtractTranslation()
    r = m.RemoveScaleShear().ExtractRotationQuat()
    im = r.GetImaginary()
    return np.array([t[0], t[1], t[2]]), np.array([im[0], im[1], im[2], r.GetReal()])


class Frame:
    """robot.yaml's `frame`: a link of the articulation, or a prim fixed below one."""

    def __init__(self, name, link_index, offset_p, offset_q):
        self.name, self.link, self.offset_p, self.offset_q = name, link_index, offset_p, offset_q


class InstanceSensors:
    """The S2 publishers of one instance. Publishers live as long as the instance; the physics
    binding (`bind`) is redone whenever the physics view is rebuilt (an instance added or removed)."""

    def __init__(self, inst, node, qos, log, link_path, scene=None):
        """link_path(name): the prim of the frame called `name` in this instance (Instances.link_path).
        scene(): the world's rayscene.RayScene, which its lidars cast their rays in."""
        self.inst, self.node, self.qos, self.log, self.link_path, self.scene = inst, node, qos, log, link_path, scene
        self.view = None
        self.pubs = {}  # sensor name -> (entry, publisher)
        self.truth_pubs = {}  # link -> publisher
        self.frames = {}  # frame name -> Frame
        self.dofs = {}  # sensor name -> dof indices
        self.odom_origin = {}  # sensor name -> (p, q) of its frame when first seen
        self.sent = {}  # topic -> messages published this epoch (lockstep's `sent`)
        self.warned = set()
        self.reuse = {}  # topic -> the message last published there: filled in again rather than made anew
        self.cameras = {}  # sensor name -> perception.Camera (made once: USD prims and render products)
        self.lidars = {}  # sensor name -> perception.Lidar
        self.info_pubs = {}  # camera name -> CameraInfo publisher
        self.geo_origin = protocol.GEO_ORIGIN  # the world's (lat, lon, alt) of (0, 0, 0): set by the world
        self.epoch = 0
        self.rngs = {}  # sensor name -> numpy Generator, restarted at every reset
        self.lidar_cost = [0.0, 0]
        self.last_shot = {}  # camera name -> t_ns of the frame it last published (a frame goes out once)  # wall seconds of lidar scans and how many, since the world last read it (status)

    # -- building ------------------------------------------------------------------------
    def warn_once(self, key, text):
        if key not in self.warned:
            self.warned.add(key)
            self.log(text, "warn")

    def articulation_root(self, stage):
        from pxr import Usd, UsdPhysics

        roots = [str(p.GetPath()) for p in Usd.PrimRange(stage.GetPrimAtPath(self.inst.prim))
                 if p.HasAPI(UsdPhysics.ArticulationRootAPI)]
        return roots[0] if roots else None

    def expected(self, stage):
        """(rigid bodies, joints) under the instance in USD: what a complete articulation holds."""
        from pxr import Usd, UsdPhysics

        bodies = joints = 0
        for p in Usd.PrimRange(stage.GetPrimAtPath(self.inst.prim)):
            if p.HasAPI(UsdPhysics.RigidBodyAPI):
                bodies += 1
            elif p.IsA(UsdPhysics.RevoluteJoint) or p.IsA(UsdPhysics.PrismaticJoint):
                joints += 1
        return bodies, joints

    def bind(self, sim_view, stage):
        """Make the articulation view and resolve frames and joints. Returns None when bound, or why
        the physics does not hold this instance completely (the caller reloads the physics once)."""
        self.view = None
        root = self.articulation_root(stage)
        if root is None:
            self.warn_once("noroot", f"{self.inst.ns}: no articulation root under {self.inst.prim}; "
                                     f"no sensors or truth (a robot that is not an articulation is not supported yet)")
            return None
        try:  # right after a robot is added, PhysX may not hold it yet: the view is empty (no backend)
            view = sim_view.create_articulation_view(root)
            meta = view.shared_metatype if view is not None and view.count == 1 else None
        except Exception:
            view = meta = None
        bodies, joints = self.expected(stage)
        if meta is None or meta.link_count < bodies or meta.dof_count < joints:
            have = f"{meta.link_count} links, {meta.dof_count} dofs" if meta else "nothing"
            return f"{self.inst.ns}: PhysX has {have}; USD has {bodies} bodies, {joints} moving joints"
        self.view = view
        self.link_paths = list(view.link_paths[0])
        self.dof_names = list(meta.dof_names)
        self.coms = np.asarray(view.get_coms())[0][:, :3]
        self.build(stage)
        return None

    def frame(self, name, stage, cache):
        """Resolve a frame by prim name (Instances.link_path) to its link and fixed offset."""
        if name in self.frames:
            return self.frames[name]
        from pxr import Sdf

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

    def frame_pose(self, name=None):
        """The world pose (p, q xyzw) of the frame `name` (a link, or a prim fixed below one; None: the articulation's
        root link) now, from the physics; None while the instance is not bound. A ValueError for a frame it has not."""
        if self.view is None:
            return None
        if name is None:
            f = Frame(None, 0, np.zeros(3), np.array([0.0, 0.0, 0.0, 1.0]))
        else:
            f = self.frames.get(name)
            if f is None:
                import isaacsim.core.experimental.utils.stage as stage_utils
                from pxr import UsdGeom

                f = self.frame(name, stage_utils.get_current_stage(), UsdGeom.XformCache())
        tf = np.asarray(self.view.get_link_transforms())[0][f.link]
        return km.compose(tf[:3], tf[3:7], f.offset_p, f.offset_q)

    def build(self, stage):
        from pxr import UsdGeom

        cache = UsdGeom.XformCache()
        robot, ns = self.inst.robot, self.inst.ns
        built = []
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
                    from .perception import Camera
                    from sensor_msgs.msg import CameraInfo

                    self.cameras[n] = Camera(n, e, self.link_path(e.get("frame") or n), stage)
                    self.info_pubs[n] = self.node.create_publisher(CameraInfo, protocol.sensor_topic(ns, n) + "/camera_info", self.qos)
                if kind == "lidar" and n not in self.lidars:
                    from .perception import Lidar

                    self.lidars[n] = Lidar(n, e, self.inst.ns, self.scene)
            except ValueError as err:
                self.warn_once(("bad", n), f"{ns}/{n}: not built: {err}")
                continue
            built.append(n)
            if n not in self.pubs:
                self.pubs[n] = (e, self.node.create_publisher(msg_class(protocol.sensor_type(e)), protocol.sensor_topic(ns, n), self.qos))
        truth = []
        for link in robot["truth"]:
            try:
                self.frame(link, stage, cache)
            except ValueError as err:
                self.warn_once(("truth", link), f"{ns}/truth/{link}: not built: {err}")
                continue
            truth.append(link)
            if link not in self.truth_pubs:
                from nav_msgs.msg import Odometry

                self.truth_pubs[link] = self.node.create_publisher(Odometry, protocol.truth_topic(ns, link), self.qos)
        self.inst.sensors, self.inst.truth = built, truth

    def reset(self, epoch=None):
        """A new epoch: odometry starts again where the robot is, counts start from 0, and each
        sensor's noise starts its sequence again (so every epoch draws the same noise)."""
        self.odom_origin.clear()
        self.sent.clear()
        self.last_shot.clear()
        self.rngs.clear()
        if epoch is not None:
            self.epoch = epoch

    def rng(self, n):
        """The noise source of sensor n, seeded from (ns, n) and restarted at every reset: in lockstep
        every epoch sees the same noise at the same step, so a graph that uses the sensor still gives
        the same result epoch after epoch (s7), and a new world run the same as the last."""
        if n not in self.rngs:
            import hashlib

            seed = int.from_bytes(hashlib.sha256(f"{self.inst.ns}/{n}".encode()).digest()[:8], "little")
            self.rngs[n] = np.random.default_rng(seed)
        return self.rngs[n]

    def close(self):
        for c in self.cameras.values():
            c.destroy()
        for pub in self.info_pubs.values():
            self.node.destroy_publisher(pub)
        self.cameras, self.lidars, self.info_pubs = {}, {}, {}
        for _, pub in self.pubs.values():
            self.node.destroy_publisher(pub)
        for pub in self.truth_pubs.values():
            self.node.destroy_publisher(pub)
        self.pubs, self.truth_pubs, self.view = {}, {}, None

    # -- publishing ----------------------------------------------------------------------
    def camera_rates(self):
        """The rates of this instance's built cameras (the world's render grid is the fastest of all)."""
        return [self.pubs[n][0].get("rate") for n in self.cameras if n in self.pubs] if self.view is not None else []

    def is_due(self, n, e, k, dt, grid):
        if n in self.cameras:
            return protocol.due_on_grid(e.get("rate"), k, dt, grid)
        return protocol.due(e.get("rate"), k, dt)

    def needs_render(self, k, dt, grid):
        """Whether a camera of this instance is due at step k (the world renders once for all)."""
        return self.view is not None and any(
            self.is_due(n, self.pubs[n][0], k, dt, grid) for n in self.cameras if n in self.pubs)

    def publish(self, k, dt, t_ns, gravity, grid=None, stamp_of=None):
        """This step's due messages, stamped t_ns. A camera's image is the latest frame the renderer finished, stamped
        with the step of its render (stamp_of(the frame's simulated time)); nothing when that is no render of this
        epoch, or the frame was published already."""
        if self.view is None:
            return
        due = [(n, e, pub) for n, (e, pub) in self.pubs.items() if self.is_due(n, e, k, dt, grid)]
        if not due and not self.truth_pubs:
            return
        from builtin_interfaces.msg import Time

        stamp = Time(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000)
        tf = np.asarray(self.view.get_link_transforms())[0]
        vel = np.asarray(self.view.get_link_velocities())[0]
        acc = None
        if any(e["kind"] == "imu" for _, e, _ in due):
            acc = np.asarray(self.view.get_link_accelerations())[0]
        q = qd = None
        if any(e["kind"] == "joint_state" for _, e, _ in due):
            q, qd = np.asarray(self.view.get_dof_positions())[0], np.asarray(self.view.get_dof_velocities())[0]

        def state(name, with_acc=False):
            f = self.frames[name]
            return km.frame_state(tf[f.link], vel[f.link], self.coms[f.link], f.offset_p, f.offset_q,
                                  acc[f.link] if with_acc else None)

        for n, e, pub in due:
            kind, frame = e["kind"], e.get("frame") or n
            topic = protocol.sensor_topic(self.inst.ns, n)
            if kind == "imu":
                m = imu_msg(stamp, frame, *km.imu_reading(state(frame, True), gravity), m=self.reuse.get(topic))
            elif kind == "odometry":
                s = state(frame)
                if n not in self.odom_origin:
                    self.odom_origin[n] = (s.p, s.q)
                p, qq = km.relative(*self.odom_origin[n], s.p, s.q)
                m = odom_msg(stamp, "odom", frame, p, qq, *km.body_twist(s), m=self.reuse.get(topic))
            elif kind in ("camera", "depth"):
                c = self.cameras[n]
                frame_data = c.read()
                shot_ns = stamp_of(c.frame_time()) if frame_data is not None and stamp_of else None
                if shot_ns is None or shot_ns <= self.last_shot.get(n, -1):
                    continue  # nothing rendered in this epoch yet, or this frame went out already
                self.last_shot[n] = shot_ns
                c.shot = shot_ns  # a view of the camera shows this frame (views.CameraView)
                shot = Time(sec=shot_ns // 1_000_000_000, nanosec=shot_ns % 1_000_000_000)
                m = image_msg(shot, frame, c.w, c.h, *frame_data)
                self.info_pubs[n].publish(camera_info_msg(shot, frame, c.w, c.h, c.k))
            elif kind == "gps":
                h, v = protocol.gps_noise(e)
                p = state(frame).p
                if h or v:
                    p = p + self.rng(n).normal(0.0, 1.0, 3) * np.array([h, h, v])
                m = navsat_msg(stamp, frame, *km.navsat(p, self.geo_origin), h, v, m=self.reuse.get(topic))
            elif kind == "lidar":
                s = state(frame)
                L = self.lidars[n]
                t0 = time.perf_counter()
                ranges = L.scan(s.p, s.q, k)
                self.lidar_cost[0] += time.perf_counter() - t0
                self.lidar_cost[1] += 1
                m = laser_msg(stamp, frame, L, ranges) if e.get("scan") else cloud_msg(stamp, frame, L, ranges)
            else:
                idx = self.dofs[n]
                m = joint_msg(stamp, frame, e["joints"], q[idx], qd[idx], m=self.reuse.get(topic))
            pub.publish(m)  # serialized here, so the message can be filled in again next time
            if kind in ("imu", "odometry", "joint_state", "gps"):
                self.reuse[topic] = m
            self.count(topic)
        for link, pub in self.truth_pubs.items():
            s = state(link)
            topic = protocol.truth_topic(self.inst.ns, link)
            m = odom_msg(stamp, "world", link, s.p, s.q, *km.body_twist(s), m=self.reuse.get(topic))
            pub.publish(m)
            self.reuse[topic] = m
            self.count(topic)

    def count(self, topic):
        self.sent[topic] = self.sent.get(topic, 0) + 1


def _header(m, stamp, frame):
    m.header.stamp = stamp
    m.header.frame_id = frame
    return m


def navsat_msg(stamp, frame, lat, lon, alt, h, v, m=None):
    """NavSatFix (the protocol's gps): a fix from GPS, the covariance diagonal and known."""
    if m is None:
        from sensor_msgs.msg import NavSatFix, NavSatStatus

        m = NavSatFix()
        m.status.status, m.status.service = NavSatStatus.STATUS_FIX, NavSatStatus.SERVICE_GPS
        m.position_covariance_type = NavSatFix.COVARIANCE_TYPE_DIAGONAL_KNOWN
    _header(m, stamp, frame)
    m.latitude, m.longitude, m.altitude = float(lat), float(lon), float(alt)
    m.position_covariance = [h * h, 0.0, 0.0, 0.0, h * h, 0.0, 0.0, 0.0, v * v]
    return m


def imu_msg(stamp, frame, q, w, a, m=None):
    """m: a message to fill in again (building a new one costs more than setting its fields)."""
    if m is None:
        from sensor_msgs.msg import Imu

        m = Imu()
    _header(m, stamp, frame)
    o = m.orientation
    o.x, o.y, o.z, o.w = (float(x) for x in q)
    av, la = m.angular_velocity, m.linear_acceleration
    av.x, av.y, av.z = (float(x) for x in w)
    la.x, la.y, la.z = (float(x) for x in a)
    return m


def odom_msg(stamp, frame, child, p, q, v, w, m=None):
    if m is None:
        from nav_msgs.msg import Odometry

        m = Odometry()
        m.child_frame_id = child
    _header(m, stamp, frame)
    pp, o = m.pose.pose.position, m.pose.pose.orientation
    pp.x, pp.y, pp.z = (float(x) for x in p)
    o.x, o.y, o.z, o.w = (float(x) for x in q)
    lin, ang = m.twist.twist.linear, m.twist.twist.angular
    lin.x, lin.y, lin.z = (float(x) for x in v)
    ang.x, ang.y, ang.z = (float(x) for x in w)
    return m


def joint_msg(stamp, frame, names, q, qd, m=None):
    if m is None:
        from sensor_msgs.msg import JointState

        m = JointState()
        m.name = list(names)
    _header(m, stamp, frame)
    m.position = [float(x) for x in q]
    m.velocity = [float(x) for x in qd]
    return m


def image_msg(stamp, frame, w, h, encoding, step, data):
    from sensor_msgs.msg import Image

    m = _header(Image(), stamp, frame)
    m.width, m.height, m.encoding, m.step = w, h, encoding, step
    m.data = as_uint8(data)
    return m


def camera_info_msg(stamp, frame, w, h, k):
    from sensor_msgs.msg import CameraInfo

    m = _header(CameraInfo(), stamp, frame)
    m.width, m.height = w, h
    m.distortion_model = "plumb_bob"
    m.d = [0.0] * 5
    m.k = k
    m.r = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
    m.p = [k[0], 0.0, k[2], 0.0, 0.0, k[4], k[5], 0.0, 0.0, 0.0, 1.0, 0.0]
    return m


def as_uint8(data):
    """Bytes for a uint8[] field (Image.data, PointCloud2.data) as an array.array('B'): rclpy takes that as it is,
    but checks bytes one element at a time when set and again when serialized (393 KB: 28 + 33 ms, against 0.03 +
    0.2 ms; plan, "lidar on the GPU")."""
    return array.array("B", data)


def laser_msg(stamp, frame, lidar, ranges):
    from sensor_msgs.msg import LaserScan

    m = _header(LaserScan(), stamp, frame)
    m.angle_min = lidar.angle_min
    m.angle_increment = lidar.angle_inc
    m.angle_max = lidar.angle_min + lidar.angle_inc * (lidar.n - 1)
    m.range_min, m.range_max = lidar.rmin, lidar.rmax
    m.ranges = ranges.tolist()
    return m


def cloud_msg(stamp, frame, lidar, ranges):
    from sensor_msgs.msg import PointCloud2, PointField

    hit = np.isfinite(ranges)
    pts = (lidar.dirs[hit] * ranges[hit, None]).astype(np.float32)
    m = _header(PointCloud2(), stamp, frame)
    m.height, m.width = 1, len(pts)
    m.fields = [PointField(name=c, offset=4 * i, datatype=PointField.FLOAT32, count=1) for i, c in enumerate("xyz")]
    m.is_bigendian, m.point_step, m.row_step, m.is_dense = False, 12, 12 * len(pts), True
    m.data = as_uint8(pts.tobytes())
    return m
