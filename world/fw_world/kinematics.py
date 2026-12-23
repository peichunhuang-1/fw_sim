"""Frame math for the sensors and the truth, on what PhysX reports (numpy only, tested on its own).

PhysX's tensor API gives, per articulation link: the link frame's world pose (position, quaternion
xyzw), and the velocity and acceleration of the link's centre of mass in the world frame (linear,
angular). robot.yaml's `frame` may be a link or any prim below one: it rides on that link at a
fixed offset. Everything here turns those into the frame's own pose, velocity and IMU reading.

It runs several times per sensor and step, on three or four numbers at a time: on plain floats, which numpy takes longer
to hand over than to compute with.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any

import numpy as np

Vec = Sequence[float]


def floats(v: Any) -> Vec:
    """`v` as plain floats."""
    return v.tolist() if isinstance(v, np.ndarray) else v


def _cross(a: Vec, b: Vec) -> tuple[float, float, float]:
    ax, ay, az = a
    bx, by, bz = b
    return ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx


def _rotate(q: Vec, v: Vec) -> tuple[float, float, float]:
    qx, qy, qz, w = q
    x, y, z = v
    tx, ty, tz = 2.0 * (qy * z - qz * y), 2.0 * (qz * x - qx * z), 2.0 * (qx * y - qy * x)
    return x + w * tx + (qy * tz - qz * ty), y + w * ty + (qz * tx - qx * tz), z + w * tz + (qx * ty - qy * tx)


def _unrotate(q: Vec, v: Vec) -> tuple[float, float, float]:
    x, y, z, w = q
    return _rotate((-x, -y, -z, w), v)


def yaw_of(q: Any) -> float:
    """The heading (rad, about z) of the rotation q (xyzw)."""
    x, y, z, w = q
    return math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))


def yaw_quat(yaw: float) -> np.ndarray:
    """Unit quaternion (xyzw) representing a pure yaw rotation about z (rad)."""
    return np.array([0.0, 0.0, math.sin(yaw / 2.0), math.cos(yaw / 2.0)])


def quat_mul(a: Any, b: Any) -> np.ndarray:
    """Hamilton product of quaternions in xyzw."""
    ax, ay, az, aw = floats(a)
    bx, by, bz, bw = floats(b)
    return np.array(
        [
            aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz,
        ]
    )


def quat_conj(q: Any) -> np.ndarray:
    return np.array([-q[0], -q[1], -q[2], q[3]])


def cross(a: Any, b: Any) -> np.ndarray:
    """a x b for 3-vectors."""
    return np.array(_cross(floats(a), floats(b)))


def rotate(q: Any, v: Any) -> np.ndarray:
    """v rotated by the unit quaternion q (xyzw)."""
    return np.array(_rotate(floats(q), floats(v)))


def unrotate(q: Any, v: Any) -> np.ndarray:
    """v expressed in the frame q: q^-1 v q."""
    return np.array(_unrotate(floats(q), floats(v)))


def compose(p1: Any, q1: Any, p2: Any, q2: Any) -> tuple[np.ndarray, np.ndarray]:
    """(p1, q1) * (p2, q2): the pose p2,q2 given in frame 1, in frame 1's parent."""
    return np.asarray(p1) + rotate(q1, p2), quat_mul(q1, q2)


def relative(p0: Any, q0: Any, p: Any, q: Any) -> tuple[np.ndarray, np.ndarray]:
    """The pose (p, q) expressed in the frame (p0, q0): inv(T0) * T."""
    qi = quat_conj(q0)
    return rotate(qi, np.asarray(p) - np.asarray(p0)), quat_mul(qi, q)


class FrameState:
    """One frame at one instant, in the world, in plain floats: its pose (q xyzw), the velocity of its origin and, when
    it was asked for, that origin's acceleration."""

    __slots__ = ("a", "p", "q", "v", "w")

    def __init__(self, p: Vec, q: Vec, v: Vec, w: Vec, a: Vec | None = None) -> None:
        self.p, self.q, self.v, self.w, self.a = p, q, v, w, a


def frame_state(
    link_tf: Any,
    link_vel: Any,
    com_local: Any,
    offset_p: Any,
    offset_q: Any,
    link_acc: Any | None = None,
) -> FrameState:
    """The state of a frame rigidly attached to a link.

    link_tf: [px, py, pz, qx, qy, qz, qw] of the link frame in the world.
    link_vel / link_acc: [vx, vy, vz, wx, wy, wz] of the link's centre of mass, world frame.
    com_local: the centre of mass in the link frame. offset_p, offset_q: the frame in the link frame.
    """
    tf, vel, offset, com = floats(link_tf), floats(link_vel), floats(offset_p), floats(com_local)
    lq, w = tf[3:7], vel[3:6]
    to_frame, to_com = _rotate(lq, offset), _rotate(lq, com)
    r = [a - b for a, b in zip(to_frame, to_com)]  # centre of mass -> the frame's origin, world
    v = [a + b for a, b in zip(vel[:3], _cross(w, r))]
    a = None
    if link_acc is not None:
        acc = floats(link_acc)
        a = [x + y + z for x, y, z in zip(acc[:3], _cross(acc[3:6], r), _cross(w, _cross(w, r)))]
    return FrameState([a + b for a, b in zip(tf[:3], to_frame)], quat_mul(lq, offset_q).tolist(), v, w, a)


def imu_reading(s: FrameState, gravity: Vec) -> tuple[Vec, Vec, Vec]:
    """What an ideal IMU at frame state `s` reads, in its own frame: orientation (world),
    angular velocity, and specific force (acceleration minus gravity: +g up when at rest)."""
    assert s.a is not None
    (ax, ay, az), (gx, gy, gz) = s.a, gravity
    return s.q, _unrotate(s.q, s.w), _unrotate(s.q, (ax - gx, ay - gy, az - gz))


def body_twist(s: FrameState) -> tuple[Vec, Vec]:
    """Linear and angular velocity in the frame itself (nav_msgs/Odometry's twist is in child_frame_id)."""
    return _unrotate(s.q, s.v), _unrotate(s.q, s.w)


EARTH_R = 6378137.0  # m: the gps conversion's radius (the protocol's formula, which fw inverts exactly)


def navsat(p: Sequence[float], origin: Sequence[float]) -> tuple[float, float, float]:
    """A world position (x east, y north, z up, m) as (lat, lon, alt) around `origin` (lat, lon in
    degrees, alt in m): lat = lat0 + deg(y / R), lon = lon0 + deg(x / (R cos(lat0))), alt = alt0 + z."""
    lat0, lon0, alt0 = origin
    return (
        lat0 + math.degrees(p[1] / EARTH_R),
        lon0 + math.degrees(p[0] / (EARTH_R * math.cos(math.radians(lat0)))),
        alt0 + p[2],
    )
