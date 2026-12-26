"""The physics of one engine and the pictures of another (docs/plans/2026-12-06-plan-sim-architecture-and-world-editor.md:
MuJoCo's robots before Isaac's or Genesis's cameras). There is no such backend yet. `Hybrid` is the least of one, on
MuJoCo and the mock, and passes the contract every backend is held to: so what interfaces.py asks of an engine is
enough to put two together, and stays so."""

from __future__ import annotations

import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import backend_contract
from fw_world.backends.base import configure_headless_gl
from fw_world.core.interfaces import SimBackend

try:
    configure_headless_gl("MUJOCO_GL")
    import mujoco
except ImportError:
    mujoco = None


class Hybrid(SimBackend):
    """Each engine has the whole scene: an edit goes to both, a step to the physics, whose state the pictures are of."""

    needs_render_state = True

    def __init__(self, physics: SimBackend, pictures: SimBackend) -> None:
        self.physics, self.pictures = physics, pictures
        super().__init__()
        self.backend_name, self.render_backend_name = physics.backend_name, pictures.render_backend_name
        pictures.log = lambda *_: None  # the physics has said it

    # -- the scene: the physics first, so what it refuses the pictures never hear of ---------------
    @property
    def objects(self):
        return self.physics.objects

    @property
    def instances(self):
        return self.physics.instances

    @property
    def log(self):
        return self.physics.log

    @objects.setter
    def objects(self, _):
        pass  # Scene.__init__ makes a record; this one's is the physics'

    @instances.setter
    def instances(self, _):
        pass

    @log.setter
    def log(self, log):
        self.physics.log = log

    def capabilities(self):
        return self.physics.capabilities()

    def startup(self, world_ir):
        self.physics.startup(world_ir)
        self.pictures.startup(world_ir)

    def reload_world(self, world_ir):
        self.physics.reload_world(world_ir)
        self.pictures.reload_world(world_ir)

    def upsert_object(self, name, spec):
        out = self.physics.upsert_object(name, spec)
        self.pictures.upsert_object(name, spec)
        return out

    def update_object_pose(self, name, position, yaw=None, rotation=None):
        out = self.physics.update_object_pose(name, position, yaw, rotation)
        self.pictures.update_object_pose(name, position, yaw, rotation)
        return out

    def remove_object(self, name):
        self.physics.remove_object(name)
        self.pictures.remove_object(name)

    def object_joints(self):
        return self.physics.object_joints()

    def _move_joint(self, name, position):
        self.physics._move_joint(name, position)

    def add_instance(self, robot_yaml, ns=None, position=None, yaw=0.0):
        out = self.physics.add_instance(robot_yaml, ns, position, yaw)
        self.pictures.add_instance(robot_yaml, out["ns"], out["position"], yaw)
        return out

    def remove_instance(self, ns):
        self.physics.remove_instance(ns)
        self.pictures.remove_instance(ns)

    def shutdown(self):
        self.physics.shutdown()
        self.pictures.shutdown()

    # -- the physics -------------------------------------------------------------------------------
    def step(self, dt):
        self.physics.step(dt)

    def reset(self):
        self.physics.reset()

    def export_state(self, t_ns):
        return self.physics.export_state(t_ns)

    def link_pose(self, ns, link=None):
        return self.physics.link_pose(ns, link)

    def _body_pose(self, name):
        return self.physics._body_pose(name)

    def frame_state(self, ns, frame, acceleration=False):
        return self.physics.frame_state(ns, frame, acceleration)

    def joint_state(self, ns, joints):
        return self.physics.joint_state(ns, joints)

    def set_command(self, ns, actuator, payload):
        self.physics.set_command(ns, actuator, payload)

    def lidar_ranges(self, ns, name, lidar, rng):
        return self.physics.lidar_ranges(ns, name, lidar, rng)

    # -- the pictures ------------------------------------------------------------------------------
    def apply_state(self, state):
        self.pictures.apply_state(state)

    def render_view(self, view_spec, width, height, t_ns):
        return self.pictures.render_view(view_spec, width, height, t_ns)

    def render_sensor(self, ns, name, entry, t_ns):
        return self.pictures.render_sensor(ns, name, entry, t_ns)


def make() -> Hybrid:
    return Hybrid(*(backend_contract.make_backend(name) for name in ("mujoco", "mock")))


@unittest.skipUnless(mujoco, "mujoco is not installed")
class Contract(backend_contract.BackendContract):
    name = "mujoco+mock"
    photographs = False
    make = staticmethod(make)

    def mass(self, name):
        return backend_contract.MASS["mujoco"](self.b.physics, name)

    def test_the_pictures_are_of_the_physics_scene(self):
        def orange() -> np.ndarray:
            """Where the map has r1, in pixels: the robots are its orange squares, r2 is left of the middle."""
            self.b.apply_state(self.b.export_state(0))
            spec = {"position": [0, 0, 9], "look_at": [0, 0, 0], "fov": 60.0}
            rgb = self.b.render_view(spec, 640, 480, 0).rgb.astype(int)
            rows, cols = np.nonzero((abs(rgb - (240, 145, 50)) < 3).all(-1))
            return np.array([cols[cols > 280].mean(), rows[cols > 280].mean()])

        before = orange()
        self.b.set_command("r1", "wheels", dict.fromkeys(("fl", "fr", "rl", "rr"), 8.0))
        self.run_for(2.0)
        x = self.b.frame_state("r1", None).p[0]
        self.assertGreater(x, 0.5)
        np.testing.assert_allclose(orange() - before, [x * 40, 0.0], atol=2.0)  # 40 pixels to a metre


@unittest.skipUnless(mujoco, "mujoco is not installed")
class Edits(backend_contract.EditContract):
    name = "mujoco+mock"
    make = staticmethod(make)

    def mass(self, name):
        return backend_contract.MASS["mujoco"](self.b.physics, name)


@unittest.skipUnless(mujoco, "mujoco is not installed")
class Moving(backend_contract.MovingContract):
    name = "mujoco+mock"
    make = staticmethod(make)

    def whole_mass(self, name):
        return backend_contract.WHOLE_MASS["mujoco"](self.b.physics, name)


if __name__ == "__main__":
    unittest.main()
