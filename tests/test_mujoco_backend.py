"""Independent M4 verification suite for MuJoCoBackend against real MuJoCo (MjSpec + mj_step + mj_multiRay)."""

from __future__ import annotations

import math
import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))
from fw_world import protocol
from fw_world.backends.mujoco.backend import MuJoCoBackend, configure_headless_gl

ROVER_YAML = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "examples", "rover", "robot.yaml"))

configure_headless_gl()
try:
    import mujoco  # noqa: F401  # pyright: ignore[reportMissingImports]

    HAS_MUJOCO = True
except ImportError:
    HAS_MUJOCO = False


@unittest.skipUnless(HAS_MUJOCO, "mujoco package not installed")
class MuJoCoBackendRealTest(unittest.TestCase):
    def _world_ir(self):
        return protocol.world_spec(
            {
                "fw_world": 1,
                "name": "mj_yard",
                "physics_dt": 0.002,
                "objects": {"wall": {"box": [0.2, 4.0, 2.0], "position": [3.0, 0.0, 1.0]}},
                "robots": {"r1": {"robot_yaml": ROVER_YAML, "position": [0.0, 0.0, 0.15], "yaw": 0.0}},
                "views": {
                    "overview": {"position": [-4.0, -4.0, 3.0], "look_at": [0.0, 0.0, 0.5]},
                    "chase": {"follow": "r1", "mode": "yaw", "offset": [-2.0, 0.0, 1.0], "look_at": [0.0, 0.0, 0.0]},
                },
            }
        )

    def test_real_rover_physics_commands_and_reset(self):
        b = MuJoCoBackend()
        caps = b.capabilities()
        self.assertEqual(caps.hot_edit_topology, "rebuild_on_pause")
        self.assertTrue(caps.hot_edit_pose)
        self.assertIn(".urdf", caps.model_formats)
        self.assertIn(".xml", caps.model_formats)

        ir = self._world_ir()
        b.startup(ir)
        self.assertEqual(b.namespaces(), {"r1"})
        self.assertIn("wall", b.objects_spec())

        # Let rover settle briefly, then drive forward with base_twist
        for _ in range(25):
            b.step(0.002)
        s0 = b.export_state(50_000_000)
        x0 = s0.robots["r1"].root_pose.position[0]

        b.set_command("r1", "base", ((1.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        for _ in range(100):
            b.step(0.002)
        s1 = b.export_state(250_000_000)
        x1 = s1.robots["r1"].root_pose.position[0]
        self.assertGreater(x1 - x0, 0.1, f"expected rover to advance along +X, got dx={x1 - x0}")
        # Verify wheel joints are indexed and reported
        self.assertTrue({"fl", "fr", "rl", "rr"} <= set(s1.robots["r1"].joint_positions))

        # Wheel velocity actuator command works cleanly
        b.set_command("r1", "base", ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0)))
        b.set_command("r1", "wheels", {"fl": 5.0, "fr": 5.0, "rl": 5.0, "rr": 5.0})
        for _ in range(50):
            b.step(0.002)
        s2 = b.export_state(350_000_000)
        self.assertGreater(abs(s2.robots["r1"].joint_velocities["fl"]), 0.1)

        # Reset puts rover back near x = 0
        b.reset()
        sr = b.export_state(0)
        self.assertAlmostEqual(sr.robots["r1"].root_pose.position[0], 0.0, places=3)
        b.shutdown()

    def test_real_objects_in_place_move_reload_and_lidar(self):
        b = MuJoCoBackend()
        ir = self._world_ir()
        b.startup(ir)

        # Cast ray from (0, 0, 1.0) along +X toward wall at x=3.0 (thickness 0.2 -> front face at x=2.9)
        dirs = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float64)
        dist = b.cast_lidar([0.0, 0.0, 1.0], dirs)
        self.assertAlmostEqual(float(dist[0]), 2.9, places=2)
        self.assertEqual(float(dist[1]), -1.0)

        # Fast in-place object move (no model recompile): move wall to x=2.0 -> front face at x=1.9
        model_before = b._model
        b.update_object_pose("wall", [2.0, 0.0, 1.0])
        self.assertIs(b._model, model_before, "update_object_pose must not recompile MjModel")
        dist_moved = b.cast_lidar([0.0, 0.0, 1.0], dirs)
        self.assertAlmostEqual(float(dist_moved[0]), 1.9, places=2)

        # Topology edit (upsert + reload_world) compiles a fresh model cleanly
        b.upsert_object("crate", {"box": [0.5, 0.5, 0.5], "position": [0.0, 2.0, 1.0]})
        self.assertIsNot(b._model, model_before)
        dist_crate = b.cast_lidar([0.0, 0.0, 1.0], dirs)
        self.assertAlmostEqual(float(dist_crate[1]), 1.75, places=2)

        # Multi-robot placement with distinct namespaces (no name collision in MjSpec.attach!)
        b.add_instance(ROVER_YAML, ns="r2", position=[0.0, -1.5, 0.15], yaw=90.0)
        self.assertEqual(b.namespaces(), {"r1", "r2"})
        p2, q2 = b.link_pose("r2")
        self.assertAlmostEqual(float(p2[1]), -1.5, places=3)
        self.assertAlmostEqual(float(q2[2]), math.sin(math.pi / 4), places=3)
        b.shutdown()

    def test_real_lidar_ranges_from_its_frame(self):
        from fw_world.perception import Lidar

        b = MuJoCoBackend()
        b.startup(self._world_ir())
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 360, "range_max": 10.0}, "r1", None)
        ranges = b.lidar_ranges("r1", "lidar", lidar)
        assert ranges is not None
        self.assertEqual(ranges.shape, (360,))
        p, _ = b.link_pose("r1", "lidar_link")
        ahead = 180  # angle_min is -pi: ray 180 looks along +x, at the wall's face (x = 2.9)
        self.assertAlmostEqual(float(ranges[ahead]), 2.9 - float(p[0]), places=2)
        self.assertTrue(np.isinf(ranges[0]), "behind: nothing within range")
        self.assertGreater(float(np.min(ranges)), 0.3, "the rover itself is left out")
        # a lidar inside its own body still sees the wall: rays go on through the robot
        lidar_in = Lidar("lidar", {"kind": "lidar", "samples": 4, "range_min": 0.0}, "r1", None)
        b._robots_meta["r1"]["robot"]["sensors"]["lidar"] = {**b.sensor_entries("r1")["lidar"], "frame": "base_link"}
        r_in = b.lidar_ranges("r1", "lidar", lidar_in)
        assert r_in is not None
        base, _ = b.link_pose("r1", "base_link")
        self.assertAlmostEqual(float(r_in[2]), 2.9 - float(base[0]), places=2)  # ray 2 of 4 from -pi: +x

        # self_occlusion: true stops a downward ray from lidar_link (z=0.20) on the rover's chassis top (z=0.13),
        # whereas self_occlusion: false passes through the rover to hit the ground plane below
        b._robots_meta["r1"]["robot"]["sensors"]["lidar"] = {**b.sensor_entries("r1")["lidar"], "frame": "lidar_link"}
        down_cfg = {
            "kind": "lidar",
            "samples": 4,
            "channels": 1,
            "vertical_fov_min": -89.0,
            "vertical_fov_max": -85.0,
            "range_min": 0.0,
        }
        r_pass = b.lidar_ranges("r1", "lidar", Lidar("lidar", {**down_cfg, "self_occlusion": False}, "r1", None))
        r_occ = b.lidar_ranges("r1", "lidar", Lidar("lidar", {**down_cfg, "self_occlusion": True}, "r1", None))
        assert r_pass is not None and r_occ is not None
        self.assertAlmostEqual(float(r_occ[0]), 0.07, delta=0.02, msg="self_occlusion: true hits rover chassis top")
        self.assertGreater(
            float(r_pass[0]), float(r_occ[0]) + 0.10, "self_occlusion: false passes through chassis to ground"
        )
        b.shutdown()

    def test_real_lidar_patterns_vlp32_height_scanner_and_rolling_livox(self):
        from pathlib import Path

        from fw_world.perception import Lidar

        b = MuJoCoBackend()
        b.startup(self._world_ir())

        # Spinning VLP-32 preset hits the wall ahead at x = 2.9
        vlp = Lidar("lidar", {"kind": "lidar", "pattern": "vlp32", "samples": 72, "range_max": 10.0}, "r1", None)
        r_vlp = b.lidar_ranges("r1", "lidar", vlp)
        assert r_vlp is not None
        self.assertEqual(r_vlp.shape, (32 * 72,))
        self.assertTrue(np.isfinite(r_vlp).any())

        # Height scanner casts straight down from z = base_z + 2.0 to the ground plane (z = 0)
        hs = Lidar(
            "lidar",
            {
                "kind": "lidar",
                "pattern": "height_scanner",
                "size": [1.0, 1.0],
                "resolution": 0.5,
                "height": 2.0,
                "align": "yaw",
            },
            "r1",
            None,
        )
        r_hs = b.lidar_ranges("r1", "lidar", hs)
        assert r_hs is not None
        self.assertEqual(r_hs.shape, (9,))
        p, _ = b.link_pose("r1", "lidar_link")
        # Ground plane is at z = 0 -> rays starting at p[2] + 2.0 travel p[2] + 2.0 to hit z = 0
        np.testing.assert_allclose(r_hs, float(p[2]) + 2.0, atol=0.05)
        pts = hs.ranges_to_points(r_hs)
        self.assertEqual(pts.shape, (9, 3))
        np.testing.assert_allclose(pts[:, 2], -float(p[2]), atol=0.05)

        # Rolling Livox scan pattern advances across calls on real MuJoCo geometry
        with tempfile.TemporaryDirectory() as cache_dir:
            npy = Path(cache_dir) / "scan_mode" / "mid360.npy"
            npy.parent.mkdir(parents=True, exist_ok=True)
            # First 16 rays look +x (at wall), next 16 rays look -x (empty)
            angles = np.zeros((32, 2), dtype=np.float32)
            angles[16:, 0] = math.pi
            np.save(npy, angles)
            livox = Lidar(
                "lidar",
                {"kind": "lidar", "pattern": "mid360", "samples": 16, "range_max": 10.0},
                "r1",
                None,
                auto_fetch=False,
                cache_dir=cache_dir,
            )
            r0 = b.lidar_ranges("r1", "lidar", livox)
            r1 = b.lidar_ranges("r1", "lidar", livox)
            assert r0 is not None and r1 is not None
            self.assertTrue(np.isfinite(r0).all(), "first window looks at the wall")
            self.assertTrue(np.isinf(r1).all(), "second window looks behind into empty space")
        b.shutdown()

    def test_real_mujoco_warp_mesh_extraction_and_delegation(self):
        import types

        from fw_world.backends.mujoco.backend import _mujoco_extract_warp_meshes
        from fw_world.perception import Lidar

        ir = self._world_ir()
        ir["objects"]["cyl"] = {"cylinder": {"radius": 0.3, "height": 1.2}, "position": [0.0, 2.0, 0.6]}
        ir["objects"]["ball"] = {"sphere": {"radius": 0.25}, "position": [-1.5, 0.0, 0.25]}
        ir["objects"]["crate"] = {"box": [0.4, 0.4, 0.4], "position": [1.0, 1.0, 0.5], "static": False, "mass": 1.0}
        b = MuJoCoBackend(use_warp=False)
        b.startup(ir)
        own = set(b._robot_link_bodies["r1"].values()) | {b._robot_root_bodies["r1"]}
        static_parts, specs = _mujoco_extract_warp_meshes(b._ensure_mj(), b._model, b._data, {"r1": own})
        # Ground + wall + cylinder + sphere = 4 static collision parts
        self.assertEqual(len(static_parts), 4)
        self.assertIn("r1", specs)
        self.assertIn("__dyn_objects", specs)
        tf_r1 = specs["r1"][1]()
        self.assertEqual(tf_r1.shape[1], 7)
        self.assertEqual(tf_r1.dtype, np.float32)

        # Verify delegation to Warp RayScene when active and dirty flag on in-place move
        calls: list[dict] = []

        class _FakeRayScene:
            device = "fake:0"

            def move(self, k):
                calls.append({"move": k})

            def cast(self, rays, p, q, rmin, rmax, own, **kw):
                calls.append({"own": own, **kw})
                return np.full(rays.n, 2.9, dtype=np.float32)

        b._use_warp = True
        b._warp_checked = True
        b._rayscene = _FakeRayScene()
        b._rayscene_dirty = False
        lidar = Lidar("lidar", {"kind": "lidar", "samples": 8, "self_occlusion": True}, "r1", None)
        lidar.rays = types.SimpleNamespace(n=8)
        lidar._rays_device = "fake:0"
        out = b.lidar_ranges("r1", "lidar", lidar)
        assert out is not None
        np.testing.assert_allclose(out, 2.9)
        self.assertTrue(calls[-1]["self_occlusion"])
        b._move_object_in_place("wall", [2.0, 0.0, 1.0])
        self.assertTrue(b._rayscene_dirty)
        b.shutdown()

    def test_real_sensor_camera_and_depth_if_gl_available(self):
        # the robot's cameras are its own (fixed on their links): a depth one is declared beside the rover's camera
        with tempfile.TemporaryDirectory() as d:
            os.symlink(os.path.join(os.path.dirname(ROVER_YAML), "urdf"), os.path.join(d, "urdf"))
            with open(ROVER_YAML) as f:
                text = f.read()
            extra = "  range:  { kind: depth, frame: cam_link, rate: 10, width: 64, height: 48 }\n"
            text = text.replace("sensors:\n", "sensors:\n" + extra, 1)
            with open(os.path.join(d, "robot.yaml"), "w") as f:
                f.write(text)
            ir = self._world_ir()
            ir["robots"]["r1"]["robot_yaml"] = os.path.join(d, "robot.yaml")
            b = MuJoCoBackend()
            b.startup(ir)
        cam = {"kind": "camera", "frame": "cam_link", "width": 64, "height": 48}
        try:
            rgb = b.render_sensor("r1", "front", cam, 7)
        except Exception as e:
            self.skipTest(f"offscreen GL context unavailable in this environment: {e}")
        assert rgb is not None
        self.assertEqual((rgb.kind, rgb.data.shape, rgb.data.dtype, rgb.t_ns), ("camera", (48, 64, 3), np.uint8, 7))
        depth = b.render_sensor("r1", "range", {**cam, "kind": "depth"}, 7)
        assert depth is not None
        self.assertEqual((depth.data.shape, depth.data.dtype), ((48, 64), np.float32))
        p, _ = b.link_pose("r1", "cam_link")
        centre = float(depth.data[24, 32])  # straight ahead, to the wall's face
        self.assertAlmostEqual(centre, 2.9 - float(p[0]), delta=0.05)
        b.shutdown()

    def test_real_offscreen_rendering_if_gl_available(self):
        b = MuJoCoBackend()
        ir = self._world_ir()
        b.startup(ir)
        try:
            frame = b.render_view(ir["views"]["overview"], 160, 120, 0)
        except Exception as e:
            self.skipTest(f"offscreen GL context unavailable in this environment: {e}")
        self.assertIsNotNone(frame)
        assert frame is not None
        self.assertEqual(frame.rgb.shape, (120, 160, 3))
        self.assertEqual(frame.rgb.dtype, np.uint8)
        self.assertGreater(int(frame.rgb.max()), 0, "rendered image should not be all black")
        b.shutdown()


class ConfigureHeadlessGLTest(unittest.TestCase):
    def test_selects_egl_or_osmesa_on_headless_linux_and_respects_override(self):
        from unittest import mock

        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
            mock.patch(
                "fw_world.backends.base.ctypes.util.find_library",
                side_effect=lambda n: "libEGL.so.1" if n == "EGL" else None,
            ),
        ):
            self.assertEqual(configure_headless_gl(), "egl")
            self.assertEqual(os.environ.get("MUJOCO_GL"), "egl")

        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
            mock.patch(
                "fw_world.backends.base.ctypes.util.find_library",
                side_effect=lambda n: "libOSMesa.so" if n == "OSMesa" else None,
            ),
        ):
            self.assertEqual(configure_headless_gl(), "osmesa")
            self.assertEqual(os.environ.get("MUJOCO_GL"), "osmesa")

        with (
            mock.patch.dict(os.environ, {"MUJOCO_GL": "glfw"}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
        ):
            self.assertEqual(configure_headless_gl(), "glfw")
            self.assertEqual(os.environ.get("MUJOCO_GL"), "glfw")

        with (
            mock.patch.dict(os.environ, {"DISPLAY": ":0"}, clear=True),
            mock.patch("fw_world.backends.base.sys.platform", "linux"),
        ):
            self.assertIsNone(configure_headless_gl())
            self.assertNotIn("MUJOCO_GL", os.environ)


if __name__ == "__main__":
    unittest.main()
