"""What every backend does alike (world/fw_world/core/interfaces.py), checked on the real engine:

    python3 tests/backend_contract.py mujoco|genesis|mock|isaac [-v] [Class.test ...]

test_backends.py runs it for the backends that are installed, check_genesis.sh and check_isaac.sh each in its image, and
test_hybrid_backend.py for two put together. A new backend is done when this passes.
"""

from __future__ import annotations

import functools
import importlib
import math
import os
import shutil
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "world"))
from fw_world import kinematics as km
from fw_world import world_schema
from fw_world.lidar import Lidar

ROVER = os.path.join(HERE, "..", "examples", "rover", "robot.yaml")
DT = 0.002
WALL_X = 2.9  # the near face of the wall

# A cube of 0.5 m that stands on its origin, as an imported asset has it: a picture and a collision shape
CUBE_OBJ = """
v -0.25 -0.25 0
v -0.25 -0.25 0.5
v -0.25 0.25 0
v -0.25 0.25 0.5
v 0.25 -0.25 0
v 0.25 -0.25 0.5
v 0.25 0.25 0
v 0.25 0.25 0.5
f 1 2 4 3
f 5 7 8 6
f 1 5 6 2
f 3 4 8 7
f 1 3 7 5
f 2 6 8 4
"""
CUBE_MJCF = """<mujoco model="cube">
  <compiler meshdir="."/>
  <asset><mesh name="visual" file="cube.obj" inertia="shell"/></asset>
  <worldbody>
    <geom name="visual" type="mesh" mesh="visual" rgba="0 1 0 1" contype="0" conaffinity="0" group="1" density="0"/>
    <geom name="collision" type="box" size="0.25 0.25 0.25" pos="0 0 0.25" rgba="1 0 0 0" group="3"/>
  </worldbody>
</mujoco>
"""
CUBE_USD = """#usda 1.0
(
    defaultPrim = "cube"
    metersPerUnit = 1
    upAxis = "Z"
)
def Xform "cube"
{
    def Mesh "mesh"
    {
        int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
        int[] faceVertexIndices = [0, 1, 3, 2, 4, 6, 7, 5, 0, 4, 5, 1, 2, 3, 7, 6, 0, 2, 6, 4, 1, 5, 7, 3]
        point3f[] points = [
            (-0.25, -0.25, 0), (-0.25, -0.25, 0.5), (-0.25, 0.25, 0), (-0.25, 0.25, 0.5),
            (0.25, -0.25, 0), (0.25, -0.25, 0.5), (0.25, 0.25, 0), (0.25, 0.25, 0.5)
        ]
    }
}
"""

# A lid hinged on a post, which falls from level to hanging: a model with a joint of its own, in each format
FLAP_MJCF = """<mujoco model="flap">
  <worldbody>
    <geom name="post" type="box" size="0.2 0.2 0.5" pos="0 0 0.5"/>
    <body name="lid" pos="0.2 0 0.9">
      <joint name="lid_hinge" type="hinge" axis="0 1 0" range="0 90" limited="true" damping="0.05"/>
      <geom name="lid" type="box" size="0.2 0.2 0.01" pos="0.25 0 0" mass="1"/>
    </body>
  </worldbody>
</mujoco>
"""
FLAP_URDF = """<robot name="flap">
  <link name="post">
    <inertial><origin xyz="0 0 0.5"/><mass value="10"/><inertia ixx="1" iyy="1" izz="0.2" ixy="0" ixz="0" iyz="0"/></inertial>
    <visual><origin xyz="0 0 0.5"/><geometry><box size="0.4 0.4 1"/></geometry></visual>
    <collision><origin xyz="0 0 0.5"/><geometry><box size="0.4 0.4 1"/></geometry></collision>
  </link>
  <link name="lid">
    <inertial><origin xyz="0.25 0 0"/><mass value="1"/><inertia ixx="0.0134" iyy="0.0134" izz="0.0267" ixy="0" ixz="0" iyz="0"/></inertial>
    <visual><origin xyz="0.25 0 0"/><geometry><box size="0.4 0.4 0.02"/></geometry></visual>
    <collision><origin xyz="0.25 0 0"/><geometry><box size="0.4 0.4 0.02"/></geometry></collision>
  </link>
  <joint name="lid_hinge" type="revolute">
    <parent link="post"/>
    <child link="lid"/>
    <origin xyz="0.2 0 0.9"/>
    <axis xyz="0 1 0"/>
    <limit lower="0" upper="1.5707963" effort="100" velocity="100"/>
    <dynamics damping="0.05"/>
  </joint>
</robot>
"""
FLAP_USD = """#usda 1.0
(
    defaultPrim = "flap"
    metersPerUnit = 1
    upAxis = "Z"
)
def Xform "flap"
{
    def Xform "post" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsArticulationRootAPI"]
    )
    {
        def Cube "shape" (
            prepend apiSchemas = ["PhysicsCollisionAPI"]
        )
        {
            double size = 1
            double3 xformOp:translate = (0, 0, 0.5)
            float3 xformOp:scale = (0.4, 0.4, 1)
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
        }
    }
    def Xform "lid" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        float physics:mass = 1
        double3 xformOp:translate = (0.2, 0, 0.9)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Cube "shape" (
            prepend apiSchemas = ["PhysicsCollisionAPI"]
        )
        {
            double size = 1
            double3 xformOp:translate = (0.25, 0, 0)
            float3 xformOp:scale = (0.4, 0.4, 0.02)
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
        }
    }
    def PhysicsFixedJoint "to_world"
    {
        rel physics:body1 = </flap/post>
    }
    def PhysicsRevoluteJoint "lid_hinge"
    {
        rel physics:body0 = </flap/post>
        rel physics:body1 = </flap/lid>
        uniform token physics:axis = "Y"
        point3f physics:localPos0 = (0.2, 0, 0.9)
        point3f physics:localPos1 = (0, 0, 0)
        float physics:lowerLimit = 0
        float physics:upperLimit = 90
    }
}
"""

# A robot whose model has a step of its own, 1/60 s
HURRIED_MJCF = """<mujoco model="hurried">
  <option timestep="0.016666667"/>
  <worldbody>
    <body name="base">
      <freejoint/>
      <geom type="box" size="0.1 0.1 0.1"/>
      <body name="lid" pos="0 0 0.3">
        <joint name="hinge" type="hinge" axis="1 0 0"/>
        <geom type="box" size="0.05 0.05 0.05"/>
      </body>
    </body>
  </worldbody>
</mujoco>
"""
HURRIED_USD = """#usda 1.0
(
    defaultPrim = "hurried"
    metersPerUnit = 1
    upAxis = "Z"
)
def Xform "hurried"
{
    def PhysicsScene "scene" (
        prepend apiSchemas = ["PhysxSceneAPI"]
    )
    {
        uint physxScene:timeStepsPerSecond = 60
    }
    def Cube "base" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsCollisionAPI", "PhysicsArticulationRootAPI"]
    )
    {
        double size = 0.2
    }
    def Cube "lid" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsCollisionAPI"]
    )
    {
        double size = 0.1
        double3 xformOp:translate = (0, 0, 0.3)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
    def PhysicsRevoluteJoint "hinge"
    {
        rel physics:body0 = </hurried/base>
        rel physics:body1 = </hurried/lid>
        uniform token physics:axis = "X"
        point3f physics:localPos0 = (0, 0, 0.3)
    }
}
"""


def write_hurried(folder: str, usd: bool) -> str:
    """The robot.yaml of the robot with a step of its own."""
    model = os.path.join(folder, "hurried.usda" if usd else "hurried.xml")
    with open(model, "w") as f:
        f.write(HURRIED_USD if usd else HURRIED_MJCF)
    robot_yaml = os.path.join(folder, "robot.yaml")
    with open(robot_yaml, "w") as f:
        f.write(f"fw_robot: 1\nname: hurried\nmodel: {model}\n")
    return robot_yaml


def write_flap(folder: str) -> dict[str, list[str]]:
    """The flap in the formats each kind of simulator reads."""
    paths = [os.path.join(folder, name) for name in ("flap.xml", "flap.urdf", "flap.usda")]
    for path, text in zip(paths, (FLAP_MJCF, FLAP_URDF, FLAP_USD)):
        with open(path, "w") as f:
            f.write(text)
    mjcf, urdf, usd = paths
    return {"mujoco": [mjcf, urdf], "genesis": [mjcf, urdf], "mock": [], "isaac": [usd, urdf]}


def write_model(folder: str, name: str, half: tuple, hits: tuple = ()) -> dict[str, str]:
    """A model as an import writes one, for each kind of simulator: a block that is only to be seen, stands on its origin and
    has these halves of its sides, and boxes that are only there to collide, each by its halves and its middle."""
    x, y, z = half
    corners = [(a * x, b * y, c * z + z) for a in (-1, 1) for b in (-1, 1) for c in (-1, 1)]
    only_seen = 'contype="0" conaffinity="0" group="1" density="0"'
    geoms = [f'<geom type="box" size="{x} {y} {z}" pos="0 0 {z}" {only_seen}/>']
    prims = [
        f"""def Mesh "look"
        {{
            point3f[] points = {corners}
            int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
            int[] faceVertexIndices = [0, 1, 3, 2, 4, 6, 7, 5, 0, 4, 5, 1, 2, 3, 7, 6, 0, 2, 6, 4, 1, 5, 7, 3]
        }}"""
    ]
    for i, (size, middle) in enumerate(hits):
        geoms.append(
            f'<geom type="box" size="{" ".join(map(str, size))}" pos="{" ".join(map(str, middle))}" group="3"/>'
        )
        prims.append(
            f"""def Cube "hit_{i}" (
            prepend apiSchemas = ["PhysicsCollisionAPI"]
        )
        {{
            uniform token purpose = "guide"
            double size = 2
            double3 xformOp:translate = {middle}
            float3 xformOp:scale = {size}
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
        }}"""
        )
    head = f'#usda 1.0\n(\n    defaultPrim = "{name}"\n    metersPerUnit = 1\n    upAxis = "Z"\n)\n'
    mjcf, usd = os.path.join(folder, f"{name}.xml"), os.path.join(folder, f"{name}.usda")
    with open(mjcf, "w") as f:
        f.write(f'<mujoco model="{name}"><worldbody>{"".join(geoms)}</worldbody></mujoco>')
    with open(usd, "w") as f:
        f.write(head + f'def Xform "{name}"\n{{\n' + "\n".join(prims) + "\n}\n")
    return {"mujoco": mjcf, "genesis": mjcf, "mock": mjcf, "isaac": usd}


TRAY = (  # what it collides as: five boards around what is hollow, open at the top
    ((0.2, 0.2, 0.01), (0, 0, 0.01)),
    ((0.01, 0.2, 0.1), (-0.19, 0, 0.1)),
    ((0.01, 0.2, 0.1), (0.19, 0, 0.1)),
    ((0.2, 0.01, 0.1), (0, -0.19, 0.1)),
    ((0.2, 0.01, 0.1), (0, 0.19, 0.1)),
)


def write_cube(folder: str) -> dict[str, str]:
    """The cube as a file for each kind of simulator: by asset.yaml's names for them."""
    for name, text in (("cube.obj", CUBE_OBJ), ("cube.xml", CUBE_MJCF), ("cube.usda", CUBE_USD)):
        with open(os.path.join(folder, name), "w") as f:
            f.write(text)
    mjcf, usd = os.path.join(folder, "cube.xml"), os.path.join(folder, "cube.usda")
    return {"mujoco": mjcf, "genesis": mjcf, "mock": mjcf, "isaac": usd}


@functools.lru_cache(maxsize=1)
def isaac_app():
    from isaacsim import SimulationApp

    from fw_world.backends.isaac import KIT_APP

    return SimulationApp({"headless": True, "limit_cpu_threads": 1}, experience=str(KIT_APP))


def make_backend(name: str):
    if name == "isaac":
        isaac_app()
        from fw_world.backends.isaac.physics import IsaacPhysics

        return IsaacPhysics(os.environ.get("FW_SIM_PHYSICS_DEVICE", "cpu"))
    package = importlib.import_module(f"fw_world.backends.{name}")
    return getattr(package, {"mock": "MockBackend", "mujoco": "MuJoCoBackend", "genesis": "GenesisBackend"}[name])()


MASS = {  # the mass an object has in the engine
    "mujoco": lambda b, name: float(b._model.body_mass[b._parts[name][0]]),
    "genesis": lambda b, name: float(b._parts[name][0].entity.get_mass()),
    "isaac": lambda b, name: float(b._bodies.get_masses()[b._body_paths.index(b._object_path(name))]),
}
WHOLE_MASS = {  # that of an object with all that hangs on it, by the name of a part of its own body
    "mujoco": lambda b, name: float(b._model.body_subtreemass[b._parts[name][0]]),
    "genesis": MASS["genesis"],
    "isaac": lambda b, name: float(
        sum(
            mass
            for path, mass in zip(b._body_paths, b._bodies.get_masses())
            if path.startswith(b._object_path(name.split("/")[0]) + "/")
        )
    ),
}


def off_in_fabric(b) -> float:
    """How far from where they are RTX draws the links of r1 (m)."""
    import usdrt
    from isaacsim.core.experimental.utils.stage import get_stage_id

    robot, fabric = b.robots["r1"], usdrt.Usd.Stage.Attach(get_stage_id(b.stage))
    drawn = [fabric.GetPrimAtPath(p).GetAttribute("omni:fabric:worldMatrix").Get() for p in robot.links]
    return float(np.abs(robot.link_transforms()[:, :3] - [m.ExtractTranslation() for m in drawn]).max())


def world(**spec):
    return world_schema.world_spec({"fw_world": 1, "physics_dt": DT, **spec})


def turned(q, v):
    return km.rotate(np.asarray(q, dtype=float), v)


class BackendContract(unittest.TestCase):
    """One scene for all the tests, as building one takes some engines seconds; each test starts from a reset."""

    name = ""  # the backend
    dynamics = True  # it computes forces and contacts, and has the robot's links (the mock does not)
    renders = True  # it is a RenderEngine, too (Isaac's pictures are made by its own server)
    photographs = True  # its pictures show what stands before the camera (the mock draws a map)

    @classmethod
    def make(cls):
        return make_backend(cls.name)

    @classmethod
    def setUpClass(cls):
        if not cls.name:
            raise unittest.SkipTest("run for a backend")
        cls.b = cls.make()
        models = tempfile.TemporaryDirectory()
        cls.addClassCleanup(models.cleanup)
        cube = write_cube(models.name)[cls.b.capabilities().asset_model_key]
        cls.b.startup(
            world(
                name="contract",
                objects={
                    "wall": {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0], "color": [1.0, 0.0, 0.0]},
                    "ball": {"sphere": 0.1, "position": [0.0, 3.0, 1.0], "static": False},
                    "shelf": {
                        "position": [0.0, -5.0, 0.0],
                        "yaw": 90,
                        "group": {"board": {"box": [1.0, 0.2, 0.2], "position": [1.0, 0.0, 0.5]}},
                    },
                    "block": {"file": cube, "position": [-5.0, 0.0, 0.0], "scale": [2.0, 1.0, 1.0]},
                    "ghost": {"file": cube, "position": [0.0, 1.5, 0.0], "collision": "none"},
                    "crate": {
                        "file": cube,
                        "position": [0.0, 6.0, 0.5],
                        "static": False,
                        "mass": 3.0,
                        "scale": [2] * 3,
                    },
                    "pair": {
                        "position": [0.0, -9.0, 0.0],
                        "scale": [2.0, 2.0, 2.0],
                        "group": {"top": {"sphere": 0.1, "position": [0.0, 0.0, 0.5], "static": False}},
                    },
                },
                robots={
                    "r1": {"robot_yaml": ROVER, "position": [0.0, 0.0, 0.001]},
                    "r2": {"robot_yaml": ROVER, "position": [-3.0, 0.0, 2.0], "yaw": 90},
                },
            )
        )

    @classmethod
    def tearDownClass(cls):
        cls.b.shutdown()

    def setUp(self):
        self.b.reset()

    def mass(self, name: str) -> float:
        return MASS[self.name](self.b, name)

    def run_for(self, seconds: float) -> None:
        for _ in range(round(seconds / DT)):
            self.b.step(DT)

    def needs_dynamics(self):
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")

    def needs_rendering(self):
        if not self.renders:
            self.skipTest("this backend's pictures are not made one by one")

    # -- the robots' state -------------------------------------------------------------------------
    def test_everything_of_the_rover_is_built(self):
        inst = self.b.instance("r1")
        self.assertEqual(sorted(inst.sensors), ["front", "gps", "imu", "joints", "lidar", "odom"])
        self.assertEqual((sorted(inst.actuators), inst.truth), (["base", "wheels"], ["base_link"]))

    def test_a_reset_puts_a_robot_where_the_world_placed_it(self):
        self.b.set_command("r2", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 1.0)))
        self.run_for(0.2)
        self.b.reset()
        s = self.b.frame_state("r2", None)
        np.testing.assert_allclose(s.p, [-3.0, 0.0, 2.0], atol=1e-4)
        np.testing.assert_allclose(np.abs(s.q), [0.0, 0.0, math.sqrt(0.5), math.sqrt(0.5)], atol=1e-5)
        np.testing.assert_allclose([*s.v, *s.w], 0.0, atol=1e-6)
        self.b.step(DT)
        self.assertLess(np.abs(self.b.frame_state("r2", None).w).max(), 1e-3, "the command is no longer held")

    def test_a_robot_at_rest_stays_and_does_not_accelerate(self):
        self.needs_dynamics()
        self.run_for(1.0)
        before = self.b.frame_state("r1", None).p
        self.run_for(0.5)
        s = self.b.frame_state("r1", "imu_link", acceleration=True)
        np.testing.assert_allclose(self.b.frame_state("r1", None).p, before, rtol=0, atol=2e-3)
        self.assertLess(np.abs(s.v).max(), 0.02)
        np.testing.assert_allclose(s.a, 0.0, atol=0.3)
        _, _, specific = km.imu_reading(s, self.b.gravity)
        np.testing.assert_allclose(specific, [0.0, 0.0, 9.81], atol=0.3)  # an IMU at rest reads +g

    def test_a_falling_robot_accelerates_with_gravity(self):
        self.needs_dynamics()
        self.run_for(0.1)
        s = self.b.frame_state("r2", "imu_link", acceleration=True)
        np.testing.assert_allclose(s.a, self.b.gravity, atol=0.1)
        np.testing.assert_allclose(s.v, [0.0, 0.0, -0.981], atol=0.03)

    def test_a_link_is_where_the_model_puts_it(self):
        self.needs_dynamics()
        base, lidar = self.b.link_pose("r2"), self.b.link_pose("r2", "lidar_link")
        np.testing.assert_allclose(lidar[0], base[0] + turned(base[1], [0.05, 0.0, 0.20]), atol=1e-4)
        self.assertIsNone(self.b.link_pose("r2", "no_such_link"))
        self.assertIsNone(self.b.link_pose("nobody"))

    # -- commands ----------------------------------------------------------------------------------
    def test_a_base_drives_along_its_own_axes(self):
        self.b.set_command("r2", "base", ((0.5, 0.0, 0.0), (0.0, 0.0, 0.0)))  # r2 looks along +y
        self.run_for(0.4)
        x, y, _ = self.b.frame_state("r2", None).p
        self.assertAlmostEqual(y, 0.2, delta=0.01)
        self.assertAlmostEqual(x, -3.0, delta=0.01)

    def test_a_tilted_base_turns_about_its_own_axes(self):
        self.needs_dynamics()
        self.b.set_command("r2", "base", ((0.0, 0.0, 0.0), (2.0, 0.0, 0.0)))
        self.run_for(0.4)
        self.b.set_command("r2", "base", ((0.0, 0.0, 0.0), (0.0, 0.0, 1.0)))
        self.run_for(0.02)
        s = self.b.frame_state("r2", None)
        self.assertGreater(math.acos(np.clip(turned(s.q, [0, 0, 1])[2], -1, 1)), 0.6, "it leans over by now")
        np.testing.assert_allclose(km.body_twist(s)[1], [0.0, 0.0, 1.0], atol=0.03)

    def test_a_base_told_to_stop_is_free_again(self):
        self.needs_dynamics()
        self.b.set_command("r2", "base", ((0.0, 0.0, 1.0), (0.0, 0.0, 0.0)))
        self.run_for(0.1)
        self.b.set_command("r2", "base", ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.run_for(0.2)
        self.assertLess(self.b.frame_state("r2", None).v[2], -1.5, "it falls")

    def test_isaac_draws_a_robot_where_it_is(self):
        if self.name != "isaac":
            self.skipTest("this backend draws the engine's own state")
        self.b.set_command("r1", "base", ((0.5, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.run_for(0.4)
        self.b.render()
        self.assertLess(off_in_fabric(self.b), 1e-4)
        self.b.upsert_object("late", {"box": [0.2, 0.2, 0.2], "position": [5.0, 5.0, 1.0], "static": False})
        self.addCleanup(self.b.remove_object, "late")
        self.assertLess(off_in_fabric(self.b), 1e-4, "not where the world placed it, after an edit")

    def test_wheels_reach_the_speed_they_are_told_and_keep_it(self):
        self.b.set_command("r1", "wheels", {"fl": 5.0, "fr": 5.0, "rl": 5.0, "rr": 5.0})
        self.run_for(1.0)
        np.testing.assert_allclose(self.b.joint_state("r1", ["fl", "fr", "rl", "rr"])[1], 5.0, atol=0.3)
        self.b.set_command("r1", "wheels", {"fl": 4.0})  # the others hold what they were told
        self.run_for(0.5)
        np.testing.assert_allclose(self.b.joint_state("r1", ["rr", "fl"])[1], [5.0, 4.0], atol=0.3)
        if self.dynamics:
            self.assertGreater(self.b.frame_state("r1", None).p[0], 0.2, "and it drives")

    # -- objects -----------------------------------------------------------------------------------
    def around(self) -> list[float]:
        """How far r1's lidar sees along -x, -y, +x and +y."""
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 4}, "r1")
        return self.b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0)).tolist()

    def ahead(self) -> float:
        return self.around()[2]

    def test_a_moved_object_is_there_for_the_lidar_and_after_a_reset(self):
        self.needs_dynamics()
        x = float(self.b.link_pose("r1", "lidar_link")[0][0])
        self.assertAlmostEqual(self.ahead(), WALL_X - x, delta=0.01)
        self.b.update_object_pose("wall", [2.0, 0.0, 1.0])
        self.assertAlmostEqual(self.ahead(), 1.9 - x, delta=0.01)
        self.b.reset()
        self.assertAlmostEqual(self.ahead(), 1.9 - x, delta=0.01)
        self.b.update_object_pose("wall", [3.0, 0.0, 1.0])
        self.assertAlmostEqual(self.ahead(), WALL_X - x, delta=0.01)

    def test_a_group_moves_with_what_is_in_it(self):
        self.needs_dynamics()
        self.b.update_object_pose("shelf", [1.0, -1.0, 0.0], yaw=90)  # its board: 1 m along +y, across the x axis
        self.b.update_object_pose("shelf", [1.0, -1.0, -0.3], yaw=90)
        x = float(self.b.link_pose("r1", "lidar_link")[0][0])
        self.assertAlmostEqual(self.ahead(), 0.9 - x, delta=0.02)
        self.b.update_object_pose("shelf", [0.0, -5.0, 0.0], yaw=90)
        self.assertAlmostEqual(self.ahead(), WALL_X - x, delta=0.02)

    def test_a_ball_falls_and_a_reset_lifts_it_again(self):
        self.needs_dynamics()
        self.run_for(1.0)
        self.assertAlmostEqual(self.b.export_state(0).objects["ball"].position[2], 0.1, delta=0.03)
        self.b.update_object_pose("ball", [0.0, 3.0, 2.0])
        self.assertAlmostEqual(self.b.export_state(0).objects["ball"].position[2], 2.0, delta=1e-3)
        self.run_for(0.1)
        self.b.reset()
        self.assertAlmostEqual(self.b.export_state(0).objects["ball"].position[2], 2.0, delta=1e-3)
        self.b.update_object_pose("ball", [0.0, 3.0, 1.0])

    def test_a_model_file_has_the_objects_scale_and_collision(self):
        self.needs_dynamics()
        x = float(self.b.link_pose("r1", "lidar_link")[0][0])
        self.assertAlmostEqual(self.around()[0], 4.5 + x, delta=0.01)  # the block is 1 m long, its middle 5 m away
        self.assertEqual(self.around()[3], math.inf, "nothing collides with the ghost")

    def test_a_model_file_that_is_not_static_falls_and_has_its_mass(self):
        self.needs_dynamics()
        self.assertAlmostEqual(self.b.export_state(0).objects["crate"].position[2], 0.5, delta=1e-3)
        self.run_for(0.8)
        self.assertAlmostEqual(self.b.export_state(0).objects["crate"].position[2], 0.0, delta=0.02)
        self.assertAlmostEqual(self.mass("crate"), 3.0, delta=0.01)

    def test_the_lidar_sees_a_fallen_object_where_it_lies(self):
        self.needs_dynamics()
        self.assertEqual(self.around()[3], math.inf, "its beam passes under the crate")
        self.run_for(0.8)
        y = float(self.b.link_pose("r1", "lidar_link")[0][1])
        self.assertAlmostEqual(self.around()[3], 5.5 - y, delta=0.02)
        self.b.reset()
        self.assertEqual(self.around()[3], math.inf, "it is up again")

    def test_a_group_scales_what_is_in_it_and_lets_it_fall(self):
        self.needs_dynamics()
        self.assertAlmostEqual(self.b.export_state(0).objects["pair/top"].position[2], 1.0, delta=1e-3)
        self.run_for(1.0)
        self.assertAlmostEqual(self.b.export_state(0).objects["pair/top"].position[2], 0.2, delta=0.03)

    # -- sensors -----------------------------------------------------------------------------------
    def test_the_lidar_sees_through_its_own_robot(self):
        self.needs_dynamics()
        down = {"kind": "lidar", "samples": 4, "vertical_fov_min": -89.0, "vertical_fov_max": -88.0, "range_min": 0.0}
        z = float(self.b.link_pose("r1", "lidar_link")[0][2])
        for occluded, expected in ((False, z), (True, 0.07)):  # the ground, or the rover's own back
            lidar = Lidar("lidar", {**down, "self_occlusion": occluded}, "r1")
            ranges = self.b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0))
            np.testing.assert_allclose(ranges, expected, atol=0.01)

    def test_a_height_scanner_reads_the_ground(self):
        self.needs_dynamics()
        entry = {"kind": "lidar", "pattern": "height_scanner", "size": [1.0, 1.0], "resolution": 0.5, "height": 1.5}
        lidar = Lidar("lidar", entry, "r1")
        ranges = self.b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0))
        z = float(self.b.link_pose("r1", "lidar_link")[0][2])
        np.testing.assert_allclose(ranges, z + 1.5, atol=0.01)
        points = lidar.points(ranges)
        self.assertEqual(points.shape, (9, 3))
        np.testing.assert_allclose(points[:, 2], -z, atol=0.01)

    def test_a_camera_sees_the_wall(self):
        self.needs_rendering()
        entry = self.b.instance("r1").sensor("front")
        frame = self.b.render_sensor("r1", "front", entry, 7)
        self.assertEqual((frame.kind, frame.t_ns), ("camera", 7))
        self.assertEqual((frame.data.shape, frame.data.dtype), ((48, 64, 3), np.uint8))
        if self.photographs:
            r, g, b = (int(c) for c in frame.data[20, 32])
            self.assertGreater(r, 2 * max(g, b), f"the red wall ahead, not {(r, g, b)}")

    def test_a_view_from_anywhere(self):
        self.needs_rendering()
        spec = {"position": [0.0, -3.0, 1.0], "look_at": [3.0, 0.0, 1.0], "up": [0.0, 0.0, 1.0], "fov": 60.0}
        frame = self.b.render_view(spec, 640, 360, 5)
        self.assertEqual((frame.rgb.shape, frame.rgb.dtype, frame.t_ns), ((360, 640, 3), np.uint8, 5))
        self.assertGreater(int(frame.rgb.max()) - int(frame.rgb.min()), 20, "not one colour")
        self.assertIsNone(
            self.b.render_view(
                {"follow": "nobody", "mode": "yaw", "offset": [-1, 0, 1], "look_at": [0, 0, 0], "fov": 60.0},
                640,
                360,
                5,
            )
        )

    def test_a_view_is_turned_as_what_it_is_on(self):
        """At the wall's left end: that is right of it, and below for who looks with the left side up. And right of it
        again for one given in a frame that is elsewhere, and turned."""
        self.needs_rendering()
        if not self.photographs:
            self.skipTest("this backend draws a map")
        spec = {"position": [0.0, 0.0, 1.0], "look_at": [2.9, 2.0, 1.0], "fov": 60.0}
        frame = {"position": [1.0, 0.0, 0.5], "yaw": 90.0}
        there = {"position": [0.0, 1.0, 0.5], "look_at": [2.0, -1.9, 0.5], "frame": frame}
        for more, axis in (({"up": [0.0, 0.0, 1.0]}, 1), ({"up": [0.0, 1.0, 0.0]}, 0), (there, 1)):
            rgb = self.b.render_view({**spec, **more}, 640, 360, 5).rgb.astype(int)
            red = rgb[..., 0] > 2 * rgb[..., 1:].max(axis=-1)
            first, second = np.split(red, 2, axis=axis)
            self.assertLess(first.mean(), 0.02, more)
            self.assertGreater(second.mean(), 0.3, more)


OAK = {"color": [0.6, 0.4, 0.2]}
VANE = {
    "box": [0.5, 0.2, 0.02],
    "mass": 1.0,
    "joint": {"type": "hinge", "axis": [0, 1, 0], "at": [-0.2, 0, 0], "range": [0, 60], "damping": 0.05},
}
OPENS = {"stiffness": 1.0, "rest": 90, "damping": 0.05}
WHEEL = {"sphere": 0.05, "mass": 0.3, "joint": {"type": "hinge", "axis": [0, 1, 0], "range": [0, 90], **OPENS}}
MOVING = {
    # a door across r1's way, 1 m wide, on its hinge at y = -0.5
    "door": {
        "position": [2.0, -0.5, 0.0],
        "yaw": 90,
        "group": {
            "frame": {"box": [0.1, 0.1, 2.0], "position": [-0.05, 0.0, 1.0]},
            "leaf": {
                "box": [1.0, 0.04, 1.9],
                "position": [0.5, 0.0, 1.0],
                "mass": 8.0,
                "joint": {"type": "hinge", "at": [-0.5, 0.0, 0.0], "range": [-100, 100], "damping": 2.0},
                **OAK,
            },
        },
    },
    # one object alone on a hinge, a thin sheet, which falls until its range ends
    "hatch": {
        "box": [0.5, 1.0, 0.001],
        "position": [0.0, 5.0, 2.0],
        "mass": 1.0,
        "joint": {"type": "hinge", "axis": [0, 1, 0], "at": [-0.25, 0, 0], "range": [0, 60], "damping": 0.05},
    },
    # a slide that starts at its top
    "lift": {
        "cylinder": [0.2, 0.1],
        "position": [0.0, 7.0, 1.0],
        "joint": {"type": "slide", "axis": [0, 0, 2], "range": [0, 0.5], "start": 0.4},
    },
    # what is on wheels and has a drawer: it falls as one, and the drawer opens on it
    "cart": {
        "position": [0.0, -5.0, 1.0],
        "static": False,
        "mass": 12.0,
        "group": {
            "body": {"box": [0.6, 0.6, 0.4], "position": [0.0, 0.0, 0.2]},
            "top": {"box": [0.8, 0.8, 0.02], "position": [0.0, 0.0, 0.41]},
            "drawer": {
                "position": [0.0, 0.0, 0.2],
                "joint": {"type": "slide", "axis": [1, 0, 0], "range": [0, 0.4]},
                "group": {
                    "box": {"box": [0.5, 0.5, 0.1], "mass": 1.0},
                    "knob": {"sphere": 0.02, "position": [0.32, 0.0, 0.0], "mass": 0.1},
                    "tray": {
                        "position": [0.0, 0.0, 0.06],
                        "mass": 0.7,  # both of its halves together
                        "group": {
                            "a": {"box": [0.1, 0.1, 0.02], "position": [0.0, 0.1, 0.0]},
                            "b": {"box": [0.1, 0.1, 0.02], "position": [0.0, -0.1, 0.0]},
                        },
                    },
                },
            },
        },
    },
    "crate": {"box": [0.3, 0.3, 0.3], "position": [-3.0, 0.8, 0.15], "static": False, "mass": 1.0},
    # in the frames of those, and of a part of one: they go along
    "handle": {"parent": "door/leaf", "box": [0.1, 0.06, 0.04], "position": [0.4, -0.05, 0.0], "mass": 0.2},
    "lamp": {
        "parent": "cart",
        "position": [0.3, 0.3, 0.42],
        "yaw": 90,
        "mass": 2.0,
        "group": {
            "foot": {"cylinder": [0.05, 0.02], "position": [0.0, 0.0, 0.01]},
            "arm": {
                "box": [0.2, 0.02, 0.02],
                "position": [0.1, 0.0, 0.3],
                "mass": 0.5,
                "joint": {"type": "hinge", "at": [-0.1, 0.0, 0.0], "range": [-90, 90]},
            },
            # on two hinges, with nothing between them but what that weighs
            "neck": {
                "position": [0.0, 0.0, 0.1],
                "mass": 0.3,
                "joint": {"type": "hinge", "range": [-10, 10]},
                "group": {
                    "eye": {
                        "sphere": 0.02,
                        "mass": 0.2,
                        "position": [0.0, 0.0, 0.05],
                        "joint": {"type": "hinge", "axis": [1, 0, 0], "at": [0.0, 0.0, -0.05], "range": [-20, 20]},
                    },
                },
            },
        },
    },
    "bell": {"parent": "lamp/arm", "sphere": 0.03, "position": [0.1, 0.0, -0.05], "mass": 0.1},
    # on hinges on what stands still, and in it, and in each other: they fall until their range ends
    "post": {"position": [4.0, 6.0, 2.0], "group": {"a": {"box": [0.1, 0.4, 0.4]}, "b": {"box": [0.4, 0.4, 0.1]}}},
    "left": {**VANE, "parent": "post", "position": [-0.2, 0.0, 0.0], "yaw": 180},
    "right": {**VANE, "parent": "post", "position": [0.2, 0.0, 0.0]},
    # but not through what only stands in the same frame
    "wall": {"box": [0.1, 0.4, 0.4], "position": [4.0, 8.0, 2.0]},
    "flag": {**VANE, "parent": "wall", "position": [0.2, 0.0, 0.0]},
    "sill": {"parent": "wall", "box": [0.1, 0.4, 0.1], "position": [0.35, 0.0, -0.2]},
    # on joints of what stands still, and half a millimetre in the ground, but for one that is in it deeper: springs open them
    "van": {
        "position": [4.0, 3.0, 0.0],
        "group": {
            "bed": {"box": [0.3, 0.1, 0.04], "position": [0.0, 0.0, 0.08]},
            "wheel": {**WHEEL, "position": [0.0, 0.1, 0.0495]},
            "sunk": {**WHEEL, "position": [0.0, -0.1, 0.047]},
            "door": {
                "box": [0.4, 0.02, 0.6],
                "position": [0.4, 0.0, 0.2995],
                "mass": 2.0,
                "joint": {"type": "hinge", "at": [-0.2, 0.0, 0.0], "range": [0, 90], **OPENS},
            },
            "step": {
                "box": [0.2, 0.2, 0.05],
                "position": [-0.3, 0.0, 0.0245],
                "mass": 1.0,
                "joint": {
                    "type": "slide",
                    "axis": [-1, 0, 0],
                    "range": [0, 0.3],
                    "stiffness": 40,
                    "rest": 0.3,
                    "damping": 5,
                },
            },
        },
    },
}


class MovingContract(unittest.TestCase):
    """World.yaml's objects that move: pushed, as a group in one piece, on hinges and on slides."""

    name = ""
    dynamics = True

    @classmethod
    def make(cls):
        return make_backend(cls.name)

    @classmethod
    def setUpClass(cls):
        if not cls.name:
            raise unittest.SkipTest("run for a backend")
        cls.b = cls.make()
        models = tempfile.TemporaryDirectory()
        cls.addClassCleanup(models.cleanup)
        cls.flaps, cls.carts = {}, {}  # the model with a joint of its own: alone, and as a part of what moves
        for i, path in enumerate(write_flap(models.name)[cls.b.capabilities().asset_model_key]):
            kind = path.rsplit(".", 1)[-1]
            cls.flaps[f"fixed_{kind}"] = {"file": path, "position": [-6.0, 3.0 * i, 0.5], "yaw": 90}
            cls.flaps[f"loose_{kind}"] = {**cls.flaps[f"fixed_{kind}"], "position": [-9.0, 3.0 * i, 0.5], "yaw": 0}
            cls.flaps[f"loose_{kind}"].update(static=False, mass=5.0)
            flap, bed = {"file": path, "position": [0.0, 0.0, 0.1]}, {"box": [1.0, 1.0, 0.2], "mass": 20.0}
            cls.carts[f"trolley_{kind}"] = {
                "position": [-12.0, 3.0 * i, 0.5],
                "static": False,
                "mass": 30.0,
                "group": {"bed": bed, "flap": flap},
            }
            cls.carts[f"turntable_{kind}"] = {
                "position": [-15.0, 3.0 * i, 0.5],
                "joint": {"type": "hinge", "range": [-180, 180]},
                "group": {"bed": bed, "flap": flap},
            }
        robots = {
            "r1": {"robot_yaml": ROVER, "position": [0.0, 0.0, 0.001]},
            "r2": {"robot_yaml": ROVER, "position": [-3.0, 0.0, 0.001], "yaw": 90},
        }
        cls.b.startup(world(name="moving", objects={**MOVING, **cls.flaps, **cls.carts}, robots=robots))
        cls.addClassCleanup(cls.b.shutdown)

    def setUp(self):
        self.b.reset()

    def needs_dynamics(self):
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")

    def run_for(self, seconds: float) -> None:
        for _ in range(round(seconds / DT)):
            self.b.step(DT)

    def joint(self, name: str) -> float:
        """Degrees or metres."""
        return self.b.object_joints()[name].describe()["position"]

    def whole_mass(self, name: str) -> float:
        return WHOLE_MASS[self.name](self.b, name)

    def where(self, name: str) -> list[float]:
        return self.b.export_state(0).objects[name].position

    def ahead(self) -> float:
        """The x of what r1's lidar sees along +x."""
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 4}, "r1")
        ranges = self.b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0))
        return float(self.b.link_pose("r1", "lidar_link")[0][0] + ranges[2])

    def test_every_joint_is_known_with_its_range_and_start(self):
        said = {name: joint.describe() for name, joint in self.b.object_joints().items()}
        own = {name: said[name] for name in said if name.split("/")[0] in MOVING}
        self.assertEqual(
            {name: (j["type"], [round(x, 3) for x in j["range"]]) for name, j in own.items()},
            {
                "door/leaf": ("hinge", [-100, 100]),
                "hatch": ("hinge", [0, 60]),
                "lift": ("slide", [0, 0.5]),
                "cart/drawer": ("slide", [0, 0.4]),
                "lamp/arm": ("hinge", [-90, 90]),
                "lamp/neck": ("hinge", [-10, 10]),
                "lamp/neck/eye": ("hinge", [-20, 20]),
                "left": ("hinge", [0, 60]),
                "right": ("hinge", [0, 60]),
                "flag": ("hinge", [0, 60]),
                "van/wheel": ("hinge", [0, 90]),
                "van/sunk": ("hinge", [0, 90]),
                "van/door": ("hinge", [0, 90]),
                "van/step": ("slide", [0, 0.3]),
            },
        )
        starts = [own[name]["position"] for name in ("door/leaf", "hatch", "lift", "cart/drawer")]
        np.testing.assert_allclose(starts, [0.0, 0.0, 0.4, 0.0], atol=1e-2)
        np.testing.assert_allclose(self.where("lift"), [0.0, 7.0, 1.4], atol=1e-3)
        for name in (*self.flaps, *(f"{cart}/flap" for cart in self.carts)):
            hinge = said[f"{name}/lid_hinge"]
            self.assertEqual((hinge["type"], [round(x) for x in hinge["range"]]), ("hinge", [0, 90]))

    def test_a_door_opens_as_told_and_a_reset_shuts_it(self):
        np.testing.assert_allclose(self.where("door/leaf"), [2.0, 0.0, 1.0], atol=1e-3)
        if self.dynamics:
            self.assertAlmostEqual(self.ahead(), 1.98, delta=0.01)
        said = self.b.set_object_joint("door/leaf", -90)
        self.assertAlmostEqual(said["position"], -90, delta=0.1)
        s = self.b.export_state(0)
        np.testing.assert_allclose(s.objects["door/leaf"].position, [2.5, -0.5, 1.0], atol=1e-3)
        np.testing.assert_allclose(s.objects["door/frame"].position, [2.0, -0.55, 1.0], atol=1e-3)
        self.assertAlmostEqual(s.joints["door/leaf"], -math.pi / 2, delta=2e-3)
        self.b.step(DT)
        if self.dynamics:
            self.assertEqual(self.ahead(), math.inf, "the way is free")
            self.run_for(0.5)
            self.assertAlmostEqual(self.joint("door/leaf"), -90, delta=0.5, msg="it stays where it is")
        self.b.reset()
        np.testing.assert_allclose(self.where("door/leaf"), [2.0, 0.0, 1.0], atol=1e-3)
        self.assertAlmostEqual(self.joint("door/leaf"), 0.0, delta=0.05)

    def test_a_joint_goes_nowhere_it_cannot(self):
        for name, position, why in (
            ("door/leaf", 101, "outside its range"),
            ("door/leaf", "open", "must be a number"),
            ("door/frame", 0, "no joint 'door/frame'"),
        ):
            with self.assertRaisesRegex(ValueError, why):
                self.b.set_object_joint(name, position)
        self.assertAlmostEqual(self.joint("door/leaf"), 0.0, delta=0.05)

    def test_a_robot_pushes_a_door_open(self):
        self.needs_dynamics()
        self.b.set_command("r1", "base", ((0.8, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.run_for(3.2)
        self.assertGreater(self.b.frame_state("r1", None).p[0], 2.1, "it is through")
        self.assertLess(self.joint("door/leaf"), -25)
        np.testing.assert_allclose(self.where("door/frame"), [2.0, -0.55, 1.0], atol=1e-3)
        leaf = self.b.export_state(0).objects["door/leaf"]
        hinge = np.array(leaf.position) + turned(leaf.orientation, [-0.5, 0.0, 0.0])
        np.testing.assert_allclose(hinge, [2.0, -0.5, 1.0], atol=0.01, err_msg="the hinge holds")

    def test_a_robot_pushes_a_crate(self):
        self.needs_dynamics()
        self.b.set_command("r2", "base", ((0.5, 0.0, 0.0), (0.0, 0.0, 0.0)))
        self.run_for(2.5)
        self.assertGreater(self.where("crate")[1], 1.2)
        self.b.reset()
        np.testing.assert_allclose(self.where("crate"), [-3.0, 0.8, 0.15], atol=1e-3)

    def test_what_hangs_on_a_joint_falls_as_far_as_its_range(self):
        self.needs_dynamics()
        self.run_for(2.5)
        self.assertAlmostEqual(self.joint("hatch"), 60, delta=1.5)
        c, s = math.cos(math.radians(60)), math.sin(math.radians(60))
        np.testing.assert_allclose(self.where("hatch"), [-0.25 + 0.25 * c, 5.0, 2.0 - 0.25 * s], atol=0.02)
        self.assertAlmostEqual(self.joint("lift"), 0.0, delta=0.01)

    def test_what_is_on_a_joint_goes_through_what_that_is_on_and_through_nothing_else(self):
        np.testing.assert_allclose(self.where("left"), [3.8, 6.0, 2.0], atol=2e-3)
        np.testing.assert_allclose(self.where("right"), [4.2, 6.0, 2.0], atol=2e-3)
        self.b.update_object_pose("post", [5.0, 6.0, 2.0])
        self.addCleanup(self.b.update_object_pose, "post", [4.0, 6.0, 2.0])
        np.testing.assert_allclose(self.where("right"), [5.2, 6.0, 2.0], atol=2e-3, err_msg="it goes along")
        if self.dynamics:
            self.run_for(2.5)
            for name in ("left", "right"):
                self.assertAlmostEqual(self.joint(name), 60, delta=1.5, msg=name)
            half = 0.2 * math.cos(math.radians(60))
            np.testing.assert_allclose(self.where("left")[0], 5.0 - half, atol=0.02)
            self.assertGreater(self.joint("flag"), 5)
            self.assertLess(self.joint("flag"), 40, "the sill holds it")

    def test_what_is_on_a_joint_of_what_stands_still_is_not_held_by_what_it_only_just_touches(self):
        self.needs_dynamics()
        self.run_for(1.5)
        at = {name: self.joint(f"van/{name}") for name in ("wheel", "door", "step", "sunk")}
        self.assertGreater(at["wheel"], 85, at)
        self.assertGreater(at["door"], 75, at)
        self.assertGreater(at["step"], 0.28, at)
        if self.name != "isaac":  # PhysX jams it; the others would, or throw it about, without core/mjcf.py's given_way
            self.assertGreater(at["sunk"], 40, "what is in the ground is braked by it, and no more")

    def test_a_group_that_is_not_static_moves_in_one_piece(self):
        self.needs_dynamics()
        self.run_for(1.5)
        at = {name: self.where(f"cart/{name}") for name in ("body", "top", "drawer/box", "drawer/knob")}
        z = at["body"][2]
        self.assertAlmostEqual(z, 0.2, delta=0.03, msg="it fell on the ground")
        self.assertAlmostEqual(at["top"][2] - z, 0.21, delta=0.005)
        self.assertAlmostEqual(at["drawer/box"][2] - z, 0.0, delta=0.01)
        self.assertAlmostEqual(at["drawer/knob"][0] - at["drawer/box"][0], 0.32, delta=0.005)

    def test_a_drawer_opens_on_its_cart_wherever_that_is(self):
        self.b.set_object_joint("cart/drawer", 0.3)
        np.testing.assert_allclose(self.where("cart/drawer/knob"), [0.62, -5.0, 1.2], atol=2e-3)
        np.testing.assert_allclose(self.where("cart/body"), [0.0, -5.0, 1.2], atol=2e-3)
        self.b.update_object_pose("cart", [0.0, -7.0, 0.5], yaw=90)
        np.testing.assert_allclose(self.where("cart/drawer/knob"), [0.0, -6.68, 0.7], atol=2e-3)
        self.assertAlmostEqual(self.joint("cart/drawer"), 0.0, delta=2e-3, msg="placed anew, it is shut")
        self.b.reset()
        np.testing.assert_allclose(self.where("cart/body"), [0.0, -7.0, 0.7], atol=2e-3)
        self.b.update_object_pose("cart", [0.0, -5.0, 1.0], yaw=0)

    def test_what_is_in_the_frame_of_a_door_opens_with_it(self):
        np.testing.assert_allclose(self.where("handle"), [2.05, 0.4, 1.0], atol=2e-3)
        self.b.set_object_joint("door/leaf", -90)
        np.testing.assert_allclose(self.where("handle"), [2.9, -0.55, 1.0], atol=2e-3)
        self.run_for(0.2)
        np.testing.assert_allclose(self.where("handle"), [2.9, -0.55, 1.0], atol=0.01)
        self.b.reset()
        np.testing.assert_allclose(self.where("handle"), [2.05, 0.4, 1.0], atol=2e-3)

    def test_what_is_in_the_frame_of_a_cart_goes_with_it_and_weighs_what_it_does(self):
        np.testing.assert_allclose(self.where("lamp/foot"), [0.3, -4.7, 1.43], atol=2e-3)
        np.testing.assert_allclose(self.where("bell"), [0.3, -4.5, 1.67], atol=2e-3)
        self.b.set_object_joint("lamp/arm", 90)
        np.testing.assert_allclose(self.where("bell"), [0.1, -4.7, 1.67], atol=2e-3)
        self.b.update_object_pose("cart", [0.0, -7.0, 0.5], yaw=90)
        self.addCleanup(self.b.update_object_pose, "cart", [0.0, -5.0, 1.0], yaw=0)
        np.testing.assert_allclose(self.where("lamp/foot"), [-0.3, -6.7, 0.93], atol=2e-3)
        np.testing.assert_allclose(self.where("bell"), [-0.5, -6.7, 1.17], atol=2e-3, err_msg="and shut again")
        if self.dynamics:
            weights = {
                "cart": 12.0,
                "drawer": 1.1,
                "tray": 0.7,
                "lamp": 2.0,
                "arm": 0.5,
                "bell": 0.1,
                "neck": 0.3,
                "eye": 0.2,
            }
            self.assertAlmostEqual(self.whole_mass("cart/body"), sum(weights.values()), delta=0.01)
            self.run_for(1.5)
            fell = 0.5 - (self.where("cart/body")[2] - 0.2)
            self.assertAlmostEqual(fell, 0.5, delta=0.03, msg="it stands on the ground")
            np.testing.assert_allclose(self.where("lamp/foot"), [-0.3, -6.7, 0.93 - fell], atol=0.02)
            np.testing.assert_allclose(self.where("bell"), [-0.5, -6.7, 1.17 - fell], atol=0.05)

    def test_every_object_says_where_it_is_now(self):
        """A group too, and what is in it: a view may be in the frame of any."""

        def check(**expected: list[float]) -> None:
            state = self.b.export_state(0).objects
            own = {name: self.b.object_pose(name) for name in state if name.split("/")[0] in MOVING}
            for name, pose in own.items():
                np.testing.assert_allclose(pose[0], state[name].position, atol=2e-3, err_msg=name)
                same = abs(float(np.dot(pose[1], state[name].orientation)))
                self.assertAlmostEqual(same, 1.0, delta=1e-4, msg=name)
            for name, position in expected.items():
                np.testing.assert_allclose(self.b.object_pose(name)[0], position, atol=2e-3, err_msg=name)

        check(door=[2.0, -0.5, 0.0], cart=[0.0, -5.0, 1.0], lamp=[0.3, -4.7, 1.42], hatch=[0.0, 5.0, 2.0])
        self.b.set_object_joint("cart/drawer", 0.3)
        check(**{"cart/drawer": [0.3, -5.0, 1.2], "cart/drawer/knob": [0.62, -5.0, 1.2], "cart": [0.0, -5.0, 1.0]})
        self.b.update_object_pose("cart", [0.0, -7.0, 0.5], yaw=90)
        self.addCleanup(self.b.update_object_pose, "cart", [0.0, -5.0, 1.0], yaw=0)
        check(cart=[0.0, -7.0, 0.5], lamp=[-0.3, -6.7, 0.92])
        self.b.update_object_pose("post", [5.0, 6.0, 2.0])
        self.addCleanup(self.b.update_object_pose, "post", [4.0, 6.0, 2.0])
        check(post=[5.0, 6.0, 2.0], right=[5.2, 6.0, 2.0])
        if self.dynamics:
            self.run_for(1.0)
            check(door=[2.0, -0.5, 0.0], cart=[0.0, -7.0, 0.0])
        for name in (*self.flaps, *self.carts):
            np.testing.assert_allclose(self.b.object_pose(name)[0], self.flap_at(name), atol=2e-3, err_msg=name)
        for name in ("nothing", "door/handle", "door/leaf/handle"):
            self.assertIsNone(self.b.object_pose(name))

    def flap_at(self, name: str) -> list[float]:
        """Of a group what its part has that stands on its origin."""
        return self.where(name if name in self.flaps else f"{name}/bed")

    def test_a_door_is_moved_with_its_hinge(self):
        self.b.update_object_pose("door", [3.0, -0.5, 0.0], yaw=90)
        self.addCleanup(self.b.update_object_pose, "door", [2.0, -0.5, 0.0], yaw=90)
        self.b.set_object_joint("door/leaf", 45)
        half = 0.5 * math.sqrt(0.5)
        np.testing.assert_allclose(self.where("door/leaf"), [3.0 - half, -0.5 + half, 1.0], atol=2e-3)
        self.run_for(0.3)
        np.testing.assert_allclose(self.where("door/leaf"), [3.0 - half, -0.5 + half, 1.0], atol=0.02)
        self.assertAlmostEqual(self.joint("door/leaf"), 45, delta=1)
        self.b.reset()
        np.testing.assert_allclose(self.where("door/leaf"), [3.0, 0.0, 1.0], atol=2e-3)

    def test_a_paused_world_takes_edits_one_after_another(self):
        """PhysX keeps them until it steps: these, all at once, made it abort."""
        door, box = MOVING["door"], {"box": [0.4, 0.4, 0.4], "static": False}
        self.addCleanup(self.b.upsert_object, "door", door)
        for name, x in (("early", 6.0), ("late", 8.0)):
            self.b.upsert_object(name, {**box, "position": [x, 5.0, 1.0]})
            self.addCleanup(self.b.remove_object, name)
            self.b.reset()
            self.b.upsert_object("door", {**door, "position": [x, 0.0, 0.0]})
        self.b.upsert_object("late", {**box, "position": [9.0, 5.0, 1.0]})
        self.b.upsert_object("door", {**door, "position": [5.0, -0.5, 0.0]})
        self.b.step(DT)
        np.testing.assert_allclose(self.where("door/leaf"), [5.0, 0.0, 1.0], atol=2e-3)
        np.testing.assert_allclose(self.where("late"), [9.0, 5.0, 1.0], atol=2e-3)

    def test_a_model_file_keeps_its_own_joints(self):
        self.needs_dynamics()
        for name, spec in self.flaps.items():
            with self.subTest(name):
                self.b.reset()
                x, y, z = spec["position"]
                hinge = [0.0, 0.2] if spec["yaw"] else [0.2, 0.0]
                np.testing.assert_allclose(self.where(name), [x, y, z], atol=2e-3)
                np.testing.assert_allclose(self.where(f"{name}/lid"), [x + hinge[0], y + hinge[1], z + 0.9], atol=2e-3)
                self.assertAlmostEqual(self.joint(f"{name}/lid_hinge"), 0.0, delta=0.05)
                self.run_for(2.0)
                self.assertGreater(self.joint(f"{name}/lid_hinge"), 80, "the lid hangs")
                stands = self.where(name)
                np.testing.assert_allclose(stands[:2], [x, y], atol=0.05)
                self.assertAlmostEqual(stands[2], z if spec["yaw"] else 0.0, delta=0.01)
                self.b.set_object_joint(f"{name}/lid_hinge", 30)
                self.assertAlmostEqual(self.joint(f"{name}/lid_hinge"), 30, delta=0.1)

    def test_a_model_with_joints_weighs_what_its_object_says(self):
        """Without what hangs on it: the lid is 1 kg more."""
        self.needs_dynamics()
        for name in self.flaps:
            if name.startswith("loose"):
                self.assertAlmostEqual(self.whole_mass(name), 6.0, delta=0.01, msg=name)
        for name in self.carts:
            if name.startswith("trolley"):
                self.assertAlmostEqual(self.whole_mass(f"{name}/bed"), 31.0, delta=0.01, msg=name)

    def test_a_model_with_joints_of_its_own_is_part_of_what_moves(self):
        self.needs_dynamics()
        for name, spec in self.carts.items():
            with self.subTest(name):
                self.b.reset()
                x, y, z = spec["position"]
                flap, lid, hinge = f"{name}/flap", f"{name}/flap/lid", f"{name}/flap/lid_hinge"
                np.testing.assert_allclose(self.where(flap), [x, y, z + 0.1], atol=2e-3)
                np.testing.assert_allclose(self.where(lid), [x + 0.2, y, z + 1.0], atol=2e-3)
                self.run_for(2.0)
                self.assertGreater(self.joint(hinge), 80, "the lid hangs")
                z = z if "joint" in spec else 0.1
                np.testing.assert_allclose(self.where(f"{name}/bed"), [x, y, z], atol=0.02)
                np.testing.assert_allclose(self.where(flap), [x, y, z + 0.1], atol=0.02)
                np.testing.assert_allclose(self.where(lid), [x + 0.2, y, z + 1.0], atol=0.02)
                if "joint" in spec:
                    self.b.set_object_joint(name, 90)
                    np.testing.assert_allclose(self.where(lid), [x, y + 0.2, z + 1.0], atol=0.02)
                    self.assertGreater(self.joint(hinge), 80, "it is carried along")
                self.b.set_object_joint(hinge, 30)
                self.assertAlmostEqual(self.joint(hinge), 30, delta=0.1)
                np.testing.assert_allclose(self.where(f"{name}/bed"), [x, y, z], atol=0.02)
                self.run_for(0.1)
                self.assertGreater(self.joint(hinge), 30, "it falls on")
                np.testing.assert_allclose(self.where(flap), [x, y, z + 0.1], atol=0.02)


class EditContract(unittest.TestCase):
    """Edits that build the scene again: a scene of its own, small."""

    name = ""
    dynamics = True

    @classmethod
    def make(cls):
        return make_backend(cls.name)

    def setUp(self):
        if not self.name:
            self.skipTest("run for a backend")
        self.start(robots={"r1": {"robot_yaml": ROVER}})

    def start(self, **spec):
        self.b = self.make()
        self.said: list = []
        self.b.log = lambda text, level="info": self.said.append((level, text))
        self.b.startup(world(name="edit", **spec))
        self.addCleanup(self.b.shutdown)

    def mass(self, name: str) -> float:
        return MASS[self.name](self.b, name)

    def model(self, *about) -> str:
        """The file that this backend takes of a model (write_model)."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return write_model(folder.name, *about)[self.b.capabilities().asset_model_key]

    def test_add_and_remove(self):
        self.b.set_command("r1", "wheels", {"fl": 1.0})
        self.b.upsert_object("box", {"box": [1, 1, 1], "position": [5, 0, 0.5]})
        self.b.add_instance(ROVER, position=[0.0, 2.0, 0.0])
        self.assertEqual((set(self.b.objects), self.b.namespaces()), ({"box"}, {"r1", "r2"}))
        np.testing.assert_allclose(self.b.link_pose("r2")[0], [0.0, 2.0, 0.0], atol=1e-4)
        self.b.remove_instance("r1")
        self.b.remove_object("box")
        self.b.step(DT)
        self.assertEqual((set(self.b.objects), self.b.namespaces()), (set(), {"r2"}))
        self.assertIsNone(self.b.link_pose("r1"))

    def test_an_object_placed_again_is_what_it_is_now(self):
        """As from the World Editor, where a box gets another place, or is to stand still no longer."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 4}, "r1")

        def seen() -> tuple[dict[str, float], float]:
            for _ in range(round(0.8 / DT)):
                self.b.step(DT)
            ahead = float(self.b.lidar_ranges("r1", "lidar", lidar, np.random.default_rng(0))[2])
            x = float(self.b.link_pose("r1", "lidar_link")[0][0])
            return {n: round(o.position[2], 1) for n, o in self.b.export_state(0).objects.items()}, round(x + ahead, 1)

        box = {"box": [0.4, 0.4, 0.4], "position": [2.2, 0.0, 1.0]}
        self.b.upsert_object("a", box)
        self.assertEqual(seen(), ({"a": 1.0}, math.inf), "it stands still, above the beam")
        self.b.upsert_object("a", {**box, "static": False})
        self.b.upsert_object("b", {**box, "static": False, "position": [3.2, 0.0, 1.0]})
        self.assertEqual(seen(), ({"a": 0.2, "b": 0.2}, 2.0), "both fell")
        self.b.upsert_object("a", {**box, "static": False, "position": [2.2, 2.0, 1.0]})
        self.assertEqual(seen(), ({"a": 0.2, "b": 0.2}, 3.0), "a is out of the way")
        self.b.upsert_object("b", box)
        self.assertEqual(seen(), ({"a": 0.2, "b": 1.0}, math.inf), "b stands still, above the beam")

    def test_a_door_given_another_start_is_there_at_once_and_after_a_reset(self):
        """As from the World Editor's slider."""

        def door(start: float) -> dict:
            hinge = {"type": "hinge", "at": [-0.5, 0, 0], "range": [0, 110], "start": start}
            return {"box": [1.0, 0.04, 2.0], "position": [3.0, 3.0, 1.0], "joint": hinge}

        def at() -> tuple[float, list[float]]:
            joint = self.b.object_joints()["door"].describe()["position"]
            return round(joint, 1), [round(x, 2) + 0.0 for x in self.b.export_state(0).objects["door"].position]

        self.b.upsert_object("door", door(0))
        self.assertEqual(at(), (0.0, [3.0, 3.0, 1.0]))
        self.b.set_object_joint("door", 40)
        self.b.upsert_object("door", door(90))
        self.assertEqual(at(), (90.0, [2.5, 3.5, 1.0]))
        self.b.set_object_joint("door", 20)
        self.b.reset()
        self.assertEqual(at(), (90.0, [2.5, 3.5, 1.0]))

    def test_what_is_held_is_given_another_place_and_another_parent(self):
        """As from the World Editor. What would leave a parent out is refused, and changes nothing."""
        leaf = {"box": [1.0, 0.04, 2.0], "joint": {"type": "hinge", "at": [-0.5, 0, 0], "range": [0, 110], "start": 90}}
        door = {"position": [3.0, 3.0, 1.0], "group": {"leaf": leaf, "post": {"box": [0.1, 0.1, 2.0]}}}
        cart = {"box": [1.0, 1.0, 0.2], "position": [6.0, 0.0, 1.0], "static": False}
        knob = {"box": [0.1, 0.1, 0.1], "position": [0.4, 0.0, 0.0], "parent": "door/leaf"}

        def at(name: str) -> list[float]:
            return [round(x, 2) + 0.0 for x in self.b.export_state(0).objects[name].position]

        self.b.upsert_object("door", door)
        self.b.upsert_object("cart", cart)
        self.b.upsert_object("knob", knob)
        self.b.upsert_object("key", {**knob, "position": [0.0, 0.0, 0.1], "parent": "knob"})
        self.assertEqual((at("door/leaf"), at("knob")), ([2.5, 3.5, 1.0], [2.5, 3.9, 1.0]))
        self.b.upsert_object("knob", {**knob, "position": [-0.4, 0.0, 0.0]})
        self.assertEqual((at("knob"), at("key")), ([2.5, 3.1, 1.0], [2.5, 3.1, 1.1]))
        for edit in (
            lambda: self.b.remove_object("door"),
            lambda: self.b.upsert_object("door", {**door, "group": {"post": door["group"]["post"]}}),
            lambda: self.b.upsert_object("knob", {**knob, "parent": "key"}),
            lambda: self.b.upsert_object("cart", {**cart, "parent": "door/leaf"}),
            lambda: self.b.update_object_pose("knob", [0.0, 0.0, 0.0]),
        ):
            with self.assertRaises(ValueError):
                edit()
        self.b.set_object_joint("door/leaf", 0)
        self.assertEqual((at("door/leaf"), at("knob"), at("key")), ([3.0, 3.0, 1.0], [2.6, 3.0, 1.0], [2.6, 3.0, 1.1]))
        self.b.upsert_object("knob", {**knob, "parent": "cart"})
        self.assertEqual((at("knob"), at("key")), ([6.4, 0.0, 1.0], [6.4, 0.0, 1.1]))
        self.b.update_object_pose("cart", [6.0, 2.0, 1.0])
        self.assertEqual((at("cart"), at("knob"), at("key")), ([6.0, 2.0, 1.0], [6.4, 2.0, 1.0], [6.4, 2.0, 1.1]))
        self.b.upsert_object("knob", {"box": [0.1, 0.1, 0.1], "position": [0.0, 5.0, 1.0]})
        self.b.remove_object("cart")
        self.b.remove_object("door")
        self.b.step(DT)
        self.assertEqual((set(self.b.export_state(0).objects), at("key")), ({"knob", "key"}, [0.0, 5.0, 1.1]))

    def test_a_sensor_without_a_frame_is_on_the_link_of_its_name_or_on_the_base(self):
        if not self.dynamics:
            self.skipTest("this backend has no links")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        shutil.copytree(os.path.dirname(ROVER), folder.name, dirs_exist_ok=True)
        robot_yaml = os.path.join(folder.name, "robot.yaml")
        with open(robot_yaml, "w") as f:
            f.write("fw_robot: 1\nname: rover\nmodel: urdf/rover.urdf\nsensors:\n")
            f.write("  lidar_link: { kind: lidar, rate: 10 }\n  scanner: { kind: lidar, rate: 10 }\n")
        self.b.add_instance(robot_yaml, ns="r2", position=[0.0, 2.0, 0.0])
        self.b.step(DT)
        self.assertEqual(self.b.instance("r2").sensors, ["lidar_link", "scanner"])
        entry = {"kind": "lidar", "pattern": "height_scanner", "size": [1.0, 1.0], "resolution": 0.5, "height": 1.5}
        for name, height in (("lidar_link", 0.2), ("scanner", 0.0)):
            ranges = self.b.lidar_ranges("r2", name, Lidar(name, entry, "r2"), np.random.default_rng(0))
            np.testing.assert_allclose(ranges, height + 1.5, atol=0.01, err_msg=name)

    def test_a_step_is_as_long_as_the_world_says(self):
        """Also of 0.007 s, though PhysX has a whole number of steps a second; of 1/82 s, though it skips the first of
        those it counts itself; and with a robot whose model has a step of its own."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        folder = tempfile.TemporaryDirectory()
        self.addClassCleanup(folder.cleanup)
        hurried = write_hurried(folder.name, usd=".usda" in self.b.capabilities().model_formats)
        for dt, robot in ((0.007, None), (1 / 82, None), (DT, hurried)):
            with self.subTest(dt=dt, robot=robot):
                self.doCleanups()
                self.start(physics_dt=dt, objects={"ball": {"sphere": 0.1, "position": [0, 0, 9], "static": False}})
                if robot is not None:
                    self.b.add_instance(robot, position=[2.0, 0.0, 9.0])
                    self.b.reset()
                n = round(0.9 / dt)
                for _ in range(n):
                    self.b.step(dt)
                fell = 9.81 * dt**2 * n * (n + 1) / 2
                self.assertAlmostEqual(self.b.export_state(0).objects["ball"].position[2], 9 - fell, delta=5e-3)

    def test_a_rerun_after_a_reset_is_exactly_the_same(self):
        """A rover drives into a heap: were the smallest thing left from the run before, they would end far apart."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        self.doCleanups()
        shapes = ({"box": [0.2, 0.2, 0.2]}, {"sphere": 0.1}, {"cylinder": [0.1, 0.2]})
        heap = {}
        for i in range(27):
            x, y, z = i % 3, i // 3 % 3, i // 9
            place = [0.75 + 0.21 * x + 0.01 * z, -0.21 + 0.21 * y + 0.013 * (z % 2), 0.15 + 0.23 * z]
            heap[f"o{i}"] = {**shapes[(i + z) % 3], "static": False, "mass": 0.5, "position": place}
        self.start(robots={"r1": {"robot_yaml": ROVER, "position": [0, 0, 0.001]}}, objects=heap)

        def run() -> np.ndarray:
            self.b.reset()
            said = []
            for step in range(750):
                if step % 10 == 0:
                    self.b.set_command("r1", "wheels", dict.fromkeys(("fl", "fr", "rl", "rr"), 8.0))
                self.b.step(DT)
                if step % 50 == 49:
                    objects = self.b.export_state(0).objects
                    rows = [[*objects[name].position, *objects[name].orientation] for name in heap]
                    p, q = self.b.link_pose("r1")[:2]
                    said.append([*rows, [*p, *q]])
            return np.array(said, dtype=float)

        first = run()
        moved = np.linalg.norm(first[-1, :-1, :3] - [o["position"] for o in heap.values()], axis=1)
        self.assertGreater(int((moved > 0.1).sum()), 9, "the heap is driven apart")
        for _ in range(2):
            np.testing.assert_array_equal(run(), first)

    def test_a_joint_has_the_friction_and_the_spring_it_says(self):
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        self.doCleanups()

        def arm(y: float, axis: list[float], **joint) -> dict:
            """1 kg, 0.25 m from the hinge: its weight turns it by 2.45 N m where it is level."""
            hinge = {"type": "hinge", "axis": axis, "at": [-0.25, 0, 0], **joint}
            return {"box": [0.5, 0.1, 0.1], "mass": 1.0, "position": [0.0, y, 2.0], "joint": hinge}

        def lift(y: float, **joint) -> dict:
            slide = {"type": "slide", "damping": 0, **joint}
            return {"box": [0.2, 0.2, 0.2], "mass": 1.0, "position": [3.0, y, 9.0], "joint": slide}

        level, upright = [0, 1, 0], [0, 0, 1]
        objects = {
            "held": arm(0, level, friction=3.0),
            "door": arm(6, upright, friction=0.5),
            "falls": arm(1, level, friction=2.0),
            "closer": arm(2, upright, stiffness=5.0, damping=1.5, range=[0, 90]),
            "opener": arm(3, upright, stiffness=5.0, damping=1.5, start=60, rest=-20),
            "shut": arm(4, level, stiffness=20.0, rest=-30, range=[0, 90]),
            "scale": arm(5, level, stiffness=5.0, damping=0.5),
            "lift_held": lift(0, friction=12.0),
            "lift_falls": lift(1, friction=8.0),
            "lift_spring": lift(2, stiffness=98.1, damping=15.0),
        }
        self.start(objects=objects)
        self.b.reset()

        def joint(name: str) -> float:
            return self.b.object_joints()[name].describe()["position"]

        def run_for(seconds: float) -> None:
            for _ in range(round(seconds / DT)):
                self.b.step(DT)

        self.b.set_object_joint("closer", 70)
        run_for(0.5)
        self.assertAlmostEqual(joint("lift_falls"), -0.5 * (9.81 - 8.0) * 0.5**2, delta=0.01)
        run_for(3.5)
        creep = 1.0 if self.name == "isaac" else 0.05  # degrees/s, of what its weight turns (usd.py _add_friction)
        self.assertAlmostEqual(joint("held"), 0, delta=4 * creep)
        held_at = math.degrees(math.acos(2.0 / (9.81 * 0.25)))
        self.assertAlmostEqual(joint("falls"), held_at, delta=1.5, msg="until its friction holds it")
        self.assertAlmostEqual(joint("closer"), 0, delta=1, msg="it shuts by itself")
        self.assertAlmostEqual(joint("opener"), -20, delta=1)
        self.assertAlmostEqual(joint("shut"), 0, delta=1, msg="the spring holds more than the weight")
        angle = math.radians(joint("scale"))
        self.assertAlmostEqual(5.0 * angle, 9.81 * 0.25 * math.cos(angle), delta=0.05, msg="weighed by the spring")
        self.assertAlmostEqual(joint("lift_held"), 0, delta=0.005)
        self.assertAlmostEqual(joint("lift_spring"), -0.1, delta=0.005)
        for name in ("door", "held"):
            self.b.set_object_joint(name, 45)
        run_for(1.0)
        self.assertAlmostEqual(joint("door"), 45, delta=0.05, msg="it stays where it is left")
        self.assertAlmostEqual(joint("held"), 45, delta=creep)
        self.b.reset()
        run_for(4.0)
        self.assertAlmostEqual(joint("opener"), -20, delta=1, msg="after a reset, too")

    def test_a_mechanism_of_many_parts_collides_with_others_and_not_with_itself(self):
        """Each drawer slides between the next two, on which it lies. The last runs into the bar of another mechanism."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        self.doCleanups()
        boards = {
            "floor": {"box": [0.4, 0.4, 0.02], "position": [0, 0, 0.01]},
            "front": {"box": [0.4, 0.02, 0.1], "position": [0, -0.19, 0.05]},
            "back": {"box": [0.4, 0.02, 0.1], "position": [0, 0.19, 0.05]},
        }
        rails = {"type": "slide", "axis": [0, -1, 0], "range": [0, 0.3], "stiffness": 200, "rest": 0.3, "damping": 20}
        drawers = {
            f"drawer_{i}": {"group": boards, "mass": 1.0, "position": [0, 0, 0.1 * i + 0.01], "joint": rails}
            for i in range(10)
        }
        sides = {
            side: {"box": [0.02, 0.4, 1.0], "position": [x, 0, 0.5]} for side, x in (("left", -0.2), ("right", 0.2))
        }
        held = {"type": "slide", "axis": [0, 1, 0], "range": [-0.1, 0.1], "stiffness": 5000, "damping": 200}
        bar = {"box": [0.4, 0.02, 0.05], "mass": 1.0, "position": [0, 0, 0.96], "joint": held}
        objects = {
            "chest": {"group": {**sides, **drawers}, "position": [3, 0, 0]},
            "barrier": {
                "group": {"post": {"box": [0.05, 0.05, 0.9], "position": [0.3, 0, 0.45]}, "bar": bar},
                "position": [3, -0.31, 0],
            },
        }
        self.start(objects=objects)
        self.b.reset()
        for _ in range(round(1.5 / DT)):
            self.b.step(DT)
        at = {name: joint.describe()["position"] for name, joint in self.b.object_joints().items()}
        for i in range(9):
            self.assertAlmostEqual(at[f"chest/drawer_{i}"], 0.3, delta=0.01, msg=at)
        self.assertAlmostEqual(at["chest/drawer_9"], 0.107, delta=0.01, msg=f"0.1 m away, on a spring: {at}")

    def test_a_model_is_as_hollow_as_its_own_colliders(self):
        """What it looks like is a block: it is the boxes in its file that hold a ball, whether it stands still or not."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        self.doCleanups()
        tray = {"file": self.model("tray", (0.2, 0.2, 0.1), TRAY), "collision": "pieces"}
        ball = {"sphere": 0.05, "static": False, "mass": 0.2}
        objects = {
            "tray": {**tray, "position": [2, 0, 0.5]},
            "in_it": {**ball, "position": [2.1, 0.05, 0.59]},
            "loose": {**tray, "position": [2, 2, 0.01], "static": False, "mass": 1.0},
            "in_that": {**ball, "position": [2.1, 2.05, 0.1]},
            "ghost": {**tray, "position": [2, 4, 0.5], "collision": "none"},
            "through": {**ball, "position": [2.1, 4.05, 0.59]},
        }
        self.start(objects=objects)
        self.b.reset()
        self.assertAlmostEqual(self.mass("loose"), 1.0, places=4)
        for _ in range(round(1.0 / DT)):
            self.b.step(DT)
        is_at = {name: pose.position for name, pose in self.b.export_state(0).objects.items()}
        for name, wanted in (
            ("in_it", [2.1, 0.05, 0.57]),
            ("loose", [2, 2, 0]),
            ("in_that", [2.1, 2.05, 0.07]),
            ("through", [2.1, 4.05, 0.05]),
        ):
            np.testing.assert_allclose(is_at[name], wanted, atol=0.01, err_msg=name)

    def test_what_collides_as_nothing_turns_by_its_size_and_its_mass(self):
        """As a pendulum on a spring does, whose period says how hard it is to turn: be it a shape or a model."""
        if not self.dynamics:
            self.skipTest("this backend has no dynamics")
        self.doCleanups()
        about_the_hinge = 3 / 12 * (1.0**2 + 0.1**2) + 3 * 0.5**2
        hinge = {"type": "hinge", "at": [-0.5, 0, 0], "start": 30, "damping": 0}
        hinge["stiffness"] = about_the_hinge * (2 * math.pi) ** 2
        swings = {"mass": 3.0, "joint": hinge, "collision": "none"}
        objects = {
            "shape": {**swings, "box": [1.0, 0.1, 1.0], "position": [2, 0, 1]},
            "model": {**swings, "file": self.model("sign", (0.5, 0.05, 0.5)), "position": [2, 3, 1]},
        }
        self.start(objects=objects)
        self.b.reset()
        for quarter, wanted in enumerate((0, -30, 0, 30), 1):
            for _ in range(round(0.25 / DT)):
                self.b.step(DT)
            for name, joint in self.b.object_joints().items():
                self.assertAlmostEqual(joint.describe()["position"], wanted, delta=2, msg=f"{name}, {quarter}/4 s")

    def test_what_is_refused_changes_nothing(self):
        for edit in (
            lambda: self.b.upsert_object("bad", {"file": "/no/such/model.glb"}),
            lambda: self.b.upsert_object("bad name!", {"box": [1, 1, 1]}),
            lambda: self.b.upsert_object("flat", {"box": [1, 1, 0]}),
            lambda: self.b.add_instance("/no/such/robot.yaml"),
            lambda: self.b.add_instance(ROVER, ns="r1"),
            lambda: self.b.remove_object("nothing"),
            lambda: self.b.remove_instance("nobody"),
            lambda: self.b.update_object_pose("nothing", [0.0, 0.0, 0.0]),
            lambda: self.b.set_command("r1", "no_such_actuator", {"fl": 1.0}),
        ):
            with self.assertRaises((ValueError, OSError)):
                edit()
        self.assertEqual((set(self.b.objects), self.b.namespaces()), (set(), {"r1"}))
        self.b.step(DT)
        self.assertIsNotNone(self.b.link_pose("r1"))

    def test_a_robot_that_cannot_be_placed_is_left_out_and_the_world_starts(self):
        self.doCleanups()
        self.start(robots={"r1": {"robot_yaml": ROVER}, "r2": {"robot_yaml": "/no/such/robot.yaml"}})
        self.b.step(DT)
        self.assertEqual(self.b.namespaces(), {"r1"})
        errors = [text for level, text in self.said if level == "error"]
        self.assertTrue(len(errors) == 1 and "r2" in errors[0] and "/no/such/robot.yaml" in errors[0], self.said)

    def test_a_reload_keeps_the_robots_that_stay(self):
        if self.b.capabilities().hot_edit_topology == "in_place":
            self.skipTest("this backend takes each edit in place")
        inst = self.b.instance("r1")
        robots = {
            "r1": {"robot_yaml": ROVER, "position": [1, 0, 0]},
            "r3": {"robot_yaml": ROVER, "position": [0, 3, 0]},
        }
        self.b.reload_world(world(name="edit", robots=robots))
        self.assertIs(self.b.instance("r1"), inst, "its topics go on")
        self.assertEqual(inst.position, [1.0, 0.0, 0.0])
        np.testing.assert_allclose(self.b.link_pose("r1")[0], [1.0, 0.0, 0.0], atol=1e-4)
        self.assertEqual(self.b.namespaces(), {"r1", "r3"})


def cases(name: str) -> tuple[type, ...]:
    """The contract's test cases for backend `name`."""
    about = {"name": name, "dynamics": name != "mock", "renders": name != "isaac", "photographs": name != "mock"}
    return tuple(
        type(f"{base.__name__}_{name}", (base,), about) for base in (BackendContract, EditContract, MovingContract)
    )


if __name__ == "__main__":
    globals().update({case.__name__: case for case in cases(sys.argv.pop(1))})
    del BackendContract, EditContract, MovingContract  # those of no backend
    ok = unittest.main(exit=False).result.wasSuccessful()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0 if ok else 1)  # Isaac's app ends the process with a status of its own
