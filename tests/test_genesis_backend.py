"""Independent M3 verification suite for GenesisBackend (world/fw_world/backends/genesis/backend.py).

Uses a faithful in-memory Genesis API double so every code path (scene build, URDF/MJCF/Box/Mesh
morphs, DOF/PD gain binding, actuator commands, wxyz->xyzw conversion, in-place pose update vs
rebuild_on_pause, reset, and fixed/follow camera rendering) is verified deterministically without GPU.
"""

from __future__ import annotations

import math
import os
import sys
import types
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import protocol
from fw_world.backends.genesis import backend as genesis_mod
from fw_world.backends.genesis.backend import GenesisBackend

ROVER_YAML = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "examples", "rover", "robot.yaml"))


class _FakeJoint:
    def __init__(self, idx: int) -> None:
        self.dof_idx_local = idx


class _FakeEntity:
    def __init__(self, morph: dict) -> None:
        self.morph = morph
        self.pos = np.array(morph.get("pos", (0.0, 0.0, 0.0)), dtype=float)
        yaw = math.radians(float(morph.get("euler", (0.0, 0.0, 0.0))[2]))
        self.quat = np.array([math.cos(yaw / 2), 0.0, 0.0, math.sin(yaw / 2)], dtype=float)  # wxyz
        self.vel = np.zeros(3, dtype=float)
        self.ang = np.zeros(3, dtype=float)
        self.dofs_pos = np.zeros(10, dtype=float)
        self.dofs_vel = np.zeros(10, dtype=float)
        self.kp_calls: list[tuple] = []
        self.kv_calls: list[tuple] = []
        self.cmd_log: list[tuple] = []
        self._joints = {"fl": 6, "fr": 7, "rl": 8, "rr": 9}

    def get_joint(self, name: str):
        return _FakeJoint(self._joints[name]) if name in self._joints else None

    def set_dofs_kp(self, kp, dofs_idx_local=None):
        self.kp_calls.append((kp.tolist(), list(dofs_idx_local or [])))

    def set_dofs_kv(self, kv, dofs_idx_local=None):
        self.kv_calls.append((kv.tolist(), list(dofs_idx_local or [])))

    def control_dofs_velocity(self, vals, dofs_idx_local=None):
        self.cmd_log.append(("vel", vals.tolist(), list(dofs_idx_local or [])))
        for v, idx in zip(vals, dofs_idx_local or []):
            self.dofs_vel[idx] = float(v)

    def control_dofs_position(self, vals, dofs_idx_local=None):
        self.cmd_log.append(("pos", vals.tolist(), list(dofs_idx_local or [])))

    def control_dofs_force(self, vals, dofs_idx_local=None):
        self.cmd_log.append(("force", vals.tolist(), list(dofs_idx_local or [])))

    def set_dofs_velocity(self, vals, dofs_idx_local=None):
        self.cmd_log.append(("root_vel", vals.tolist(), list(dofs_idx_local or [])))
        self.vel = np.array(vals[:3], dtype=float)
        self.ang = np.array(vals[3:6], dtype=float)

    def set_pos(self, pos):
        self.pos = np.array(pos, dtype=float)

    def set_quat(self, quat):
        self.quat = np.array(quat, dtype=float)

    def get_pos(self):
        return self.pos

    def get_quat(self):
        return self.quat

    def get_vel(self):
        return self.vel

    def get_ang(self):
        return self.ang

    def get_dofs_position(self):
        return self.dofs_pos

    def get_dofs_velocity(self):
        return self.dofs_vel


class _FakeCamera:
    def __init__(self, res, pos, lookat, fov, GUI=False, near=0.1, far=20.0) -> None:
        self.res = res
        self.fov, self.near, self.far = fov, near, far
        self.last_pose = (pos, lookat, (0, 0, 1))

    def set_pose(self, pos, lookat, up):
        self.last_pose = (pos, lookat, up)

    def render(self, rgb=True, depth=False):
        w, h = self.res
        frame = np.full((h, w, 3), (30, 80, 140), dtype=np.uint8) if rgb else None
        d = None
        if depth:  # a wall 2 m ahead in the left half; nothing (the far plane) in the right
            d = np.full((h, w), self.far, dtype=np.float32)
            d[:, : w // 2] = 2.0
        return (frame, d, None, None)


class _FakeRaycaster:
    def __init__(self, options: dict) -> None:
        self.options = options
        n = len(options["pattern"])
        self.distances = np.full(n, options["no_hit_value"], dtype=np.float32)

    def read(self):
        return types.SimpleNamespace(points=None, distances=self.distances)


class _FakeScene:
    def __init__(self, **kwargs) -> None:
        self.kwargs = kwargs
        self.entities: list[_FakeEntity] = []
        self.built = False
        self.steps = 0
        self.resets = 0
        self.cameras: list[_FakeCamera] = []
        self.sensors: list[_FakeRaycaster] = []

    def add_entity(self, morph):
        if self.built:
            raise RuntimeError("Scene is already built")
        ent = _FakeEntity(morph)
        ent.idx = len(self.entities)
        self.entities.append(ent)
        return ent

    def add_camera(self, **kwargs):
        if self.built:
            raise RuntimeError("Scene is already built")
        cam = _FakeCamera(**kwargs)
        self.cameras.append(cam)
        return cam

    def add_sensor(self, options):
        if self.built:
            raise RuntimeError("Scene is already built")
        sensor = _FakeRaycaster(options)
        self.sensors.append(sensor)
        return sensor

    def build(self):
        self.built = True

    def step(self):
        self.steps += 1
        dt = float(self.kwargs["sim_options"]["dt"])
        for ent in self.entities:
            ent.pos = ent.pos + ent.vel * dt

    def reset(self):
        self.resets += 1
        for ent in self.entities:
            ent.vel[:] = 0.0
            ent.ang[:] = 0.0


def _make_fake_genesis():
    gs = types.SimpleNamespace()
    gs.cpu = "cpu"
    gs.cuda = "cuda"
    gs.metal = "metal"
    gs.gpu = "gpu"
    gs.init_calls = []
    gs.init_kwargs = []
    gs.scenes = []

    def _init(backend=None, **kwargs):
        gs.init_calls.append(backend)
        gs.init_kwargs.append({"backend": backend, **kwargs})

    def _scene(**kwargs):
        s = _FakeScene(**kwargs)
        gs.scenes.append(s)
        return s

    gs.init = _init
    gs.Scene = _scene
    gs.options = types.SimpleNamespace(
        SimOptions=lambda **kw: kw,
        ProfilingOptions=lambda **kw: kw,
    )
    gs.renderers = types.SimpleNamespace(Rasterizer=lambda: "rasterizer", RayTracer=lambda: "raytracer")
    gs.morphs = types.SimpleNamespace(
        Plane=lambda **kw: {"kind": "plane", **kw},
        Box=lambda **kw: {"kind": "box", **kw},
        Mesh=lambda **kw: {"kind": "mesh", **kw},
        URDF=lambda **kw: {"kind": "urdf", **kw},
        MJCF=lambda **kw: {"kind": "mjcf", **kw},
    )
    return gs


class GenesisBackendTest(unittest.TestCase):
    def setUp(self) -> None:
        genesis_mod._GS_INITIALIZED = False
        self.gs = _make_fake_genesis()

    def _world_ir(self):
        return protocol.world_spec(
            {
                "fw_world": 1,
                "name": "gen_yard",
                "physics_dt": 0.01,
                "objects": {"wall": {"box": [0.2, 2.0, 1.0], "position": [2.0, 0.0, 0.5]}},
                "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0.0, 0.0, 0.0], "yaw": 90.0}},
                "views": {
                    "overview": {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5]},
                    "chase": {"follow": "r1", "mode": "yaw", "offset": [-2.0, 0.0, 1.0], "look_at": [0.0, 0.0, 0.0]},
                },
            }
        )

    def test_capabilities_and_startup(self):
        b = GenesisBackend(device="cpu", gs_module=self.gs)
        caps = b.capabilities()
        self.assertEqual(caps.hot_edit_topology, "rebuild_on_pause")
        self.assertTrue(caps.hot_edit_pose)
        self.assertTrue(caps.particles)
        self.assertIn(".urdf", caps.model_formats)
        self.assertIn(".glb", caps.model_formats)

        b.startup(self._world_ir())
        self.assertEqual(self.gs.init_calls, ["cpu"])
        self.assertEqual(self.gs.init_kwargs[0].get("theme"), "raw")
        self.assertEqual(len(self.gs.scenes), 1)
        scene = self.gs.scenes[0]
        self.assertTrue(scene.built)
        self.assertEqual(scene.kwargs.get("profiling_options"), {"show_FPS": False})
        kinds = [e.morph["kind"] for e in scene.entities]
        self.assertEqual(kinds, ["plane", "box", "urdf"])

        # PD gains configured for rover wheels
        rover_ent = scene.entities[2]
        self.assertEqual(len(rover_ent.kp_calls), 1)
        self.assertEqual(len(rover_ent.kv_calls), 1)

    def test_commands_stepping_wxyz_conversion_and_reset(self):
        b = GenesisBackend(device="cpu", gs_module=self.gs)
        b.startup(self._world_ir())

        # Yaw = 90 deg -> body +X points along world +Y
        b.set_command("r1", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        b.set_command("r1", "wheels", {"fl": 3.0, "fr": 3.0})
        for _ in range(10):
            b.step(0.01)

        state = b.export_state(100_000_000)
        r1 = state.robots["r1"]
        self.assertAlmostEqual(r1.root_pose.position[0], 0.0, places=5)
        self.assertAlmostEqual(r1.root_pose.position[1], 0.1, places=5)
        # Orientation exported as xyzw for 90 deg yaw: [0, 0, sin(45), cos(45)]
        self.assertAlmostEqual(r1.root_pose.orientation[2], math.sin(math.pi / 4), places=5)
        self.assertAlmostEqual(r1.root_pose.orientation[3], math.cos(math.pi / 4), places=5)
        self.assertAlmostEqual(r1.joint_velocities["fl"], 3.0, places=5)

        b.reset()
        state2 = b.export_state(0)
        self.assertAlmostEqual(state2.robots["r1"].root_pose.position[1], 0.0, places=6)

    def test_in_place_pose_update_vs_rebuild_and_render(self):
        b = GenesisBackend(device="cpu", gs_module=self.gs)
        ir = self._world_ir()
        b.startup(ir)
        self.assertEqual(len(self.gs.scenes), 1)

        # Pose-only update must NOT rebuild scene
        b.update_object_pose("wall", [3.0, 1.0, 0.5], yaw=45.0)
        self.assertEqual(len(self.gs.scenes), 1)
        self.assertEqual(b.objects_spec()["wall"]["position"], [3.0, 1.0, 0.5])

        # Topology edit (upsert new mesh object) rebuilds scene cleanly without re-calling gs.init
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            chair_glb = Path(tmp) / "chair.glb"
            chair_glb.write_bytes(b"glTF")
            b.upsert_object("chair", {"file": str(chair_glb), "position": [1.0, 2.0, 0.0]})
        self.assertEqual(len(self.gs.scenes), 2)
        self.assertEqual(len(self.gs.init_calls), 1)
        mesh_ents = [e for e in self.gs.scenes[-1].entities if e.morph["kind"] == "mesh"]
        self.assertEqual(len(mesh_ents), 1)
        self.assertTrue(mesh_ents[0].morph["convexify"])

        # Fixed and follow view rendering (including multi-resolution spectator SIZES)
        self.assertIn("h264_http", b.capabilities().views_stream)
        f_fixed = b.render_view(ir["views"]["overview"], 640, 360, 10)
        self.assertIsNotNone(f_fixed)
        assert f_fixed is not None
        self.assertEqual(f_fixed.rgb.shape, (360, 640, 3))
        f_hd = b.render_view(ir["views"]["overview"], 1280, 720, 15)
        self.assertIsNotNone(f_hd)
        assert f_hd is not None
        self.assertEqual(f_hd.rgb.shape, (720, 1280, 3))
        f_follow = b.render_view(ir["views"]["chase"], 960, 540, 20)
        self.assertIsNotNone(f_follow)
        assert f_follow is not None
        self.assertEqual(f_follow.rgb.shape, (540, 960, 3))

    def test_headless_gl_gpu_tensor_render_and_missing_link_fallback(self):
        from unittest import mock

        # Headless Linux selects PYOPENGL_PLATFORM=egl / osmesa without overriding explicit values
        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
            mock.patch(
                "fw_world.backends.base.ctypes.util.find_library",
                side_effect=lambda n: "libEGL.so.1" if n == "EGL" else None,
            ),
        ):
            self.assertEqual(genesis_mod.configure_headless_gl(), "egl")
            self.assertEqual(os.environ.get("PYOPENGL_PLATFORM"), "egl")

        with (
            mock.patch.dict(os.environ, {"PYOPENGL_PLATFORM": "osmesa"}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
        ):
            self.assertEqual(genesis_mod.configure_headless_gl(), "osmesa")

        # GPU-style batched float RGBA tensor converts cleanly to HxWx3 uint8
        class _FakeCudaTensor:
            def __init__(self, arr: np.ndarray) -> None:
                self._arr = arr

            def detach(self):
                return self

            def cpu(self):
                return self

            def numpy(self):
                return self._arr

            def __array__(self, *args, **kwargs):
                raise TypeError("can't convert cuda:0 device type tensor to numpy")

        b = GenesisBackend(device="cpu", gs_module=self.gs)
        ir = self._world_ir()
        b.startup(ir)
        raw = np.full((1, 48, 64, 4), (0.5, 0.25, 1.0, 1.0), dtype=np.float32)
        b._view_cam.render = lambda rgb=True: (_FakeCudaTensor(raw), None, None, None)
        frame = b.render_view(ir["views"]["overview"], 64, 48, 30)
        self.assertIsNotNone(frame)
        assert frame is not None
        self.assertEqual(frame.rgb.shape, (48, 64, 3))
        self.assertEqual(frame.rgb.dtype, np.uint8)
        self.assertEqual(int(frame.rgb[0, 0, 2]), 255)

        # Missing link that raises ValueError in entity.get_link falls back to root pose
        rover_ent = self.gs.scenes[0].entities[2]
        rover_ent.get_link = lambda _name: (_ for _ in ()).throw(ValueError("unknown link"))
        pose = b.link_pose("r1", "nonexistent_cam_link")
        self.assertIsNotNone(pose)


class GenesisSensorsTest(unittest.TestCase):
    """Robot cameras / depths get cameras of their own; lidars are Genesis raycasters on their frame."""

    def setUp(self) -> None:
        genesis_mod._GS_INITIALIZED = False
        self.gs = _make_fake_genesis()
        self.gs.sensors = types.SimpleNamespace(Raycaster=lambda **kw: kw)  # Genesis >= 0.3: gs.sensors
        self._pattern = genesis_mod._ray_pattern
        genesis_mod._ray_pattern = lambda _gs, dirs: dirs  # the real one needs torch and genesis

    def tearDown(self) -> None:
        genesis_mod._ray_pattern = self._pattern

    def test_cameras_depth_and_lidar(self):
        b = GenesisBackend(device="cpu", gs_module=self.gs)
        b.startup(
            protocol.world_spec(
                {
                    "fw_world": 1,
                    "name": "g",
                    "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0.0, 0.0, 0.0], "yaw": 0.0}},
                }
            )
        )
        scene = self.gs.scenes[-1]
        cam = b._sensor_cams[("r1", "front")]
        self.assertEqual(cam.res, (64, 48))
        self.assertAlmostEqual(cam.fov, 2 * math.degrees(math.atan(48 / 64)), places=6)  # 90 horizontal
        entry = b.sensor_entries("r1")["front"]
        rgb = b.render_sensor("r1", "front", entry, 5)
        assert rgb is not None
        self.assertEqual((rgb.kind, rgb.data.shape, rgb.t_ns), ("camera", (48, 64, 3), 5))

        b._sensor_cams[("r1", "range")] = cam  # a depth on the same fake camera
        depth = b.render_sensor("r1", "range", {**entry, "kind": "depth"}, 6)
        assert depth is not None
        self.assertEqual(float(depth.data[0, 0]), 2.0)
        self.assertTrue(np.isinf(depth.data[0, -1]), "the far plane is nothing seen")

        self.assertEqual(len(scene.sensors), 1)
        ray = scene.sensors[0]
        self.assertEqual(ray.options["entity_idx"], 1)  # after the ground plane
        self.assertFalse(ray.options["return_points"])
        lidar = b._lidars[("r1", "lidar")][1]
        ray.distances[:] = ray.options["no_hit_value"]
        ray.distances[0] = 4.0
        ranges = b.lidar_ranges("r1", "lidar", lidar)
        assert ranges is not None
        self.assertEqual(float(ranges[0]), 4.0)
        self.assertTrue(np.isinf(ranges[1:]).all())
        self.assertIsNone(b.lidar_ranges("r1", "nope", lidar))

    def test_genesis_warp_mesh_extraction_and_rayscene_delegation(self):
        from fw_world.perception import Lidar

        # Verify Genesis entity link mesh & transform extractors (geom init_pos/init_quat + wxyz->xyzw)
        geom = types.SimpleNamespace(
            init_verts=np.array([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float32),
            init_faces=np.array([[0, 1, 2]], dtype=np.int32),
            init_pos=np.array([0.5, 0.0, 0.0], dtype=np.float32),
            init_quat=np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32),
        )
        link = types.SimpleNamespace(idx_local=0, geoms=[geom])
        ent = types.SimpleNamespace(
            links=[link],
            get_links_pos=lambda: np.array([[1.0, 2.0, 3.0]], dtype=np.float32),
            get_links_quat=lambda: np.array([[0.0, 0.0, 0.0, 1.0]], dtype=np.float32),  # wxyz -> (0,0,1,0) xyzw
        )
        parts = genesis_mod._genesis_entity_link_meshes(ent)
        self.assertEqual(len(parts), 1)
        np.testing.assert_allclose(parts[0][0][0], [0.5, 0.0, 0.0])
        tf = genesis_mod._genesis_link_transforms(ent)
        assert tf is not None
        np.testing.assert_allclose(tf[0], [1.0, 2.0, 3.0, 0.0, 0.0, 1.0, 0.0])

        # Verify GenesisBackend delegates lidar_ranges to _rayscene when present and marks dirty on pose move
        b = GenesisBackend(device="cpu", gs_module=self.gs)
        b.startup(
            protocol.world_spec(
                {
                    "fw_world": 1,
                    "name": "g",
                    "objects": {"wall": {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0]}},
                    "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0.0, 0.0, 0.0], "yaw": 0.0}},
                }
            )
        )
        calls: list[dict] = []

        class _FakeRayScene:
            device = "fake:0"

            def move(self, k):
                calls.append({"move": k})

            def cast(self, rays, p, q, rmin, rmax, own, **kw):
                calls.append({"own": own, **kw})
                return np.full(rays.n, 2.5, dtype=np.float32)

        b._rayscene = _FakeRayScene()
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 16, "self_occlusion": True}, "r1", None)
        lidar.rays = types.SimpleNamespace(n=16)
        lidar._rays_device = "fake:0"
        out = b.lidar_ranges("r1", "lidar", lidar)
        assert out is not None
        np.testing.assert_allclose(out, 2.5)
        self.assertTrue(calls[-1]["self_occlusion"])

        b._move_object_in_place("wall", [2.0, 0.0, 1.0])
        self.assertTrue(b._rayscene_dirty)


class KeptLinksTest(unittest.TestCase):
    """Genesis merges fixed links: the ones sensors and truth name are kept, or a camera sits at the base."""

    def test_sensor_frames_and_truth(self):
        robot = {
            "sensors": {"cam_left": {"frame": "cam_left_link"}, "imu": {"frame": "imu_link"}, "odom": {}},
            "truth": ["base_link", "cam_left_link"],
        }
        self.assertEqual(genesis_mod.kept_links(robot), ["base_link", "cam_left_link", "imu_link"])
        self.assertEqual(genesis_mod.kept_links({}), [])

    def test_takes(self):
        def urdf(file, links_to_keep=()):
            return file

        self.assertTrue(genesis_mod._takes(urdf, "links_to_keep"))
        self.assertFalse(genesis_mod._takes(urdf, "merge_fixed_links"))


if __name__ == "__main__":
    unittest.main()
