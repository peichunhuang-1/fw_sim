"""Frame math for the sensors and the truth, on what PhysX reports (numpy only, tested on its own).

PhysX's tensor API gives, per articulation link: the link frame's world pose (position, quaternion
xyzw), and the velocity and acceleration of the link's centre of mass in the world frame (linear,
angular). robot.yaml's `frame` may be a link or any prim below one: it rides on that link at a
fixed offset. Everything here turns those into the frame's own pose, velocity and IMU reading.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any

import numpy as np


def yaw_of(q: Any) -> float:
    """The heading (rad, about z) of the rotation q (xyzw)."""
    x, y, z, w = q
    return math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))


def yaw_quat(yaw: float) -> np.ndarray:
    """Unit quaternion (xyzw) representing a pure yaw rotation about z (rad)."""
    return np.array([0.0, 0.0, math.sin(yaw / 2.0), math.cos(yaw / 2.0)])


def quat_mul(a: Any, b: Any) -> np.ndarray:
    """Hamilton product of quaternions in xyzw."""
    ax, ay, az, aw = a
    bx, by, bz, bw = b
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
    """a x b for 3-vectors (np.cross costs ~20 us a call; this runs several times per sensor per step)."""
    return np.array([a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]])


def rotate(q: Any, v: Any) -> np.ndarray:
    """v rotated by the unit quaternion q (xyzw)."""
    w = q[3]
    v = np.asarray(v, dtype=float)
    t = 2.0 * cross(q, v)  # q's xyz
    return v + w * t + cross(q, t)


def unrotate(q: Any, v: Any) -> np.ndarray:
    """v expressed in the frame q: q^-1 v q."""
    return rotate(quat_conj(q), v)


def compose(p1: Any, q1: Any, p2: Any, q2: Any) -> tuple[np.ndarray, np.ndarray]:
    """(p1, q1) * (p2, q2): the pose p2,q2 given in frame 1, in frame 1's parent."""
    return np.asarray(p1) + rotate(q1, p2), quat_mul(q1, q2)


def relative(p0: Any, q0: Any, p: Any, q: Any) -> tuple[np.ndarray, np.ndarray]:
    """The pose (p, q) expressed in the frame (p0, q0): inv(T0) * T."""
    qi = quat_conj(q0)
    return rotate(qi, np.asarray(p) - np.asarray(p0)), quat_mul(qi, q)


class FrameState:
    """One frame at one instant, in the world: pose, velocity of the frame's origin, and (when
    accelerations were given) the origin's acceleration."""

    __slots__ = ("p", "q", "v", "w", "a", "alpha")

    def __init__(
        self,
        p: np.ndarray,
        q: np.ndarray,
        v: np.ndarray,
        w: np.ndarray,
        a: np.ndarray | None = None,
        alpha: np.ndarray | None = None,
    ) -> None:
        self.p, self.q, self.v, self.w, self.a, self.alpha = p, q, v, w, a, alpha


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
    lp, lq = np.asarray(link_tf[:3], dtype=float), np.asarray(link_tf[3:7], dtype=float)
    p, q = compose(lp, lq, offset_p, offset_q)
    w = np.asarray(link_vel[3:6], dtype=float)
    r = p - (lp + rotate(lq, com_local))  # centre of mass -> the frame's origin, world
    v = np.asarray(link_vel[:3], dtype=float) + cross(w, r)
    a = alpha = None
    if link_acc is not None:
        alpha = np.asarray(link_acc[3:6], dtype=float)
        a = np.asarray(link_acc[:3], dtype=float) + cross(alpha, r) + cross(w, cross(w, r))
    return FrameState(p, q, v, w, a, alpha)


def imu_reading(s: FrameState, gravity: Sequence[float]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """What an ideal IMU at frame state `s` reads, in its own frame: orientation (world),
    angular velocity, and specific force (acceleration minus gravity: +g up when at rest)."""
    assert s.a is not None
    return s.q, unrotate(s.q, s.w), unrotate(s.q, s.a - np.asarray(gravity, dtype=float))


def body_twist(s: FrameState) -> tuple[np.ndarray, np.ndarray]:
    """Linear and angular velocity in the frame itself (nav_msgs/Odometry's twist is in child_frame_id)."""
    return unrotate(s.q, s.v), unrotate(s.q, s.w)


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
