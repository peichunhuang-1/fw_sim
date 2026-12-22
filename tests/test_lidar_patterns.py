"""Unit tests for OmniPerception scan-table cache (`omniperception_store.py`) and LiDAR patterns (`lidar_patterns.py`)."""

from __future__ import annotations

import functools
import http.server
import math
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import lidar_patterns as lp  # noqa: E402
from fw_world import omniperception_store as store  # noqa: E402


def _make_fake_scan_npy(path: Path, n: int = 50) -> np.ndarray:
    path.parent.mkdir(parents=True, exist_ok=True)
    theta = np.linspace(-math.pi, math.pi, n, endpoint=False, dtype=np.float32)
    phi = np.linspace(-0.2, 0.8, n, dtype=np.float32)
    arr = np.stack([theta, phi], axis=1).astype(np.float32)
    np.save(path, arr)
    return arr


class OmniPerceptionStoreTest(unittest.TestCase):
    def test_find_and_load_from_cache_dir(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            npy = root / "scan_mode" / "mid360.npy"
            _make_fake_scan_npy(npy, n=40)
            found = store.find_scan_mode_file("mid360", cache_dir=root)
            self.assertEqual(found, npy)
            found_upper = store.find_scan_mode_file("MID360", cache_dir=root)
            self.assertEqual(found_upper, npy)

            dirs1 = store.load_livox_unit_dirs("mid360", auto_fetch=False, cache_dir=root)
            dirs2 = store.load_livox_unit_dirs("mid360", auto_fetch=False, cache_dir=root)
            self.assertIs(dirs1, dirs2, "cached read-only dirs array should be shared")
            self.assertFalse(dirs1.flags.writeable)
            self.assertEqual(dirs1.shape, (40, 3))
            self.assertEqual(dirs1.dtype, np.float32)
            np.testing.assert_allclose(np.linalg.norm(dirs1, axis=1), 1.0, atol=1e-6)

    def test_fetch_from_local_http_and_sha256_verification(self):
        with tempfile.TemporaryDirectory() as srv_dir, tempfile.TemporaryDirectory() as cache_dir:
            src = Path(srv_dir) / "mid360.npy"
            _make_fake_scan_npy(src, n=32)
            good_sha = store.sha256_file(src)

            handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=srv_dir)
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            server.daemon_threads = True
            port = server.server_address[1]
            # Silence request logging during tests
            handler_cls = type(
                "QuietHandler", (http.server.SimpleHTTPRequestHandler,), {"log_message": lambda *_: None}
            )
            server.RequestHandlerClass = functools.partial(handler_cls, directory=srv_dir)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base_url = f"http://127.0.0.1:{port}"
                # Wrong sha256 against pinned spec must fail and leave no partial file
                with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                    store.fetch_scan_mode("mid360", cache_dir=cache_dir, url_base=base_url, verify_sha256=True)
                self.assertFalse((Path(cache_dir) / "scan_mode" / "mid360.npy").exists())

                # Patching spec sha256 to match our fixture succeeds and writes manifest.json
                orig = store.LIVOX_SPECS["mid360"]
                store.LIVOX_SPECS["mid360"] = store.LivoxSpec(**{**orig.__dict__, "sha256": good_sha})
                try:
                    out = store.fetch_scan_mode("mid360", cache_dir=cache_dir, url_base=base_url, verify_sha256=True)
                    self.assertTrue(out.is_file())
                    self.assertEqual(store.sha256_file(out), good_sha)
                    self.assertTrue((Path(cache_dir) / "manifest.json").is_file())
                finally:
                    store.LIVOX_SPECS["mid360"] = orig
            finally:
                server.shutdown()
                server.server_close()

    def test_missing_file_with_auto_fetch_disabled(self):
        with tempfile.TemporaryDirectory() as d, self.assertRaisesRegex(FileNotFoundError, "fw-sim sensor fetch avia"):
            store.resolve_scan_mode("avia", auto_fetch=False, cache_dir=d)

    def test_list_scan_modes(self):
        with tempfile.TemporaryDirectory() as d:
            _make_fake_scan_npy(Path(d) / "scan_mode" / "HAP.npy", n=16)
            items = {i["pattern"]: i for i in store.list_scan_modes(cache_dir=d)}
            self.assertEqual(set(items), set(store.LIVOX_SPECS))
            self.assertTrue(items["hap"]["cached"])
            self.assertFalse(items["mid360"]["cached"])


class LidarPatternsTest(unittest.TestCase):
    def test_asymmetric_grid_fov(self):
        pat = lp.build_lidar_pattern(
            {
                "kind": "lidar",
                "pattern": "grid",
                "channels": 16,
                "samples": 90,
                "horizontal_fov_min": -90,
                "horizontal_fov_max": 90,
                "vertical_fov_min": -24.9,
                "vertical_fov_max": 2.0,
            }
        )
        self.assertIsInstance(pat, lp.StaticRayPattern)
        assert isinstance(pat, lp.StaticRayPattern)
        self.assertEqual(pat.n, 16 * 90)
        el = np.degrees(np.arcsin(pat.dirs[::90, 2]))
        np.testing.assert_allclose(el, np.linspace(-24.9, 2.0, 16), atol=1e-4)
        az = np.degrees(np.arctan2(pat.dirs[:90, 1], pat.dirs[:90, 0]))
        self.assertAlmostEqual(float(az[0]), -90.0, places=3)
        self.assertAlmostEqual(float(az[-1]), 90.0, places=3)

    def test_spinning_presets(self):
        for name, expected_ch in (("hdl64", 64), ("vlp32", 32), ("os128", 128), ("bpearl", 32)):
            pat = lp.build_lidar_pattern({"kind": "lidar", "pattern": name, "samples": 60})
            self.assertIsInstance(pat, lp.StaticRayPattern)
            assert isinstance(pat, lp.StaticRayPattern)
            self.assertEqual(pat.channels, expected_ch)
            self.assertEqual(pat.n, expected_ch * 60)
            np.testing.assert_allclose(np.linalg.norm(pat.dirs, axis=1), 1.0, atol=1e-5)

        # VLP-32 has non-uniform elevation angles matching OmniPerception
        vlp = lp.build_lidar_pattern({"kind": "lidar", "pattern": "vlp32", "samples": 10})
        assert isinstance(vlp, lp.StaticRayPattern)
        el = np.degrees(np.arcsin(vlp.dirs[::10, 2]))
        np.testing.assert_allclose(el, lp.VLP32_ELEVATIONS_DEG, atol=1e-3)

        # Downsample reduces ray count cleanly
        ds = lp.build_lidar_pattern({"kind": "lidar", "pattern": "vlp32", "samples": 10, "downsample": 4})
        self.assertEqual(ds.n, 32 * 10 // 4)

    def test_livox_rolling_wraparound_and_reset(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            _make_fake_scan_npy(root / "scan_mode" / "mid360.npy", n=50)
            pat = lp.build_lidar_pattern(
                {"kind": "lidar", "pattern": "mid360", "samples": 20, "downsample": 2},
                auto_fetch=False,
                cache_dir=root,
            )
            self.assertIsInstance(pat, lp.RollingRayPattern)
            assert isinstance(pat, lp.RollingRayPattern)
            self.assertEqual(pat.n, 10)

            off0, s0, n0 = pat.next_window()
            d0 = pat.slice_dirs(off0)
            off1, s1, n1 = pat.next_window()
            d1 = pat.slice_dirs(off1)
            off2, _, _ = pat.next_window()  # starts at 40, wraps around 50 -> indices 40..49, 0..9 (step 2)
            d2 = pat.slice_dirs(off2)
            self.assertEqual((off0, s0, n0), (0, 2, 10))
            self.assertEqual((off1, s1, n1), (20, 2, 10))
            self.assertEqual(off2, 40)
            self.assertEqual(pat.cursor, 10)  # (40 + 20) % 50
            self.assertFalse(np.allclose(d0, d1))
            self.assertEqual(d2.shape, (10, 3))
            np.testing.assert_allclose(d2[5], pat.table_dirs[0], atol=1e-6)  # wrapped element

            pat.reset()
            off_after_reset, _, _ = pat.next_window()
            self.assertEqual(off_after_reset, 0)
            np.testing.assert_allclose(pat.slice_dirs(off_after_reset), d0)

    def test_height_scanner_pattern(self):
        pat = lp.build_lidar_pattern(
            {
                "kind": "lidar",
                "pattern": "height_scanner",
                "size": [2.0, 1.0],
                "resolution": 0.5,
                "offset": [0.5, -0.25],
                "height": 3.0,
                "direction": [0.0, 0.0, -2.0],
                "align": "yaw",
            }
        )
        self.assertIsInstance(pat, lp.GridOriginPattern)
        assert isinstance(pat, lp.GridOriginPattern)
        # x: [-1, -0.5, 0, 0.5, 1] (5), y: [-0.5, 0, 0.5] (3) -> 15 rays
        self.assertEqual(pat.n, 15)
        self.assertEqual(pat.align, "yaw")
        self.assertAlmostEqual(float(pat.origins[:, 0].min()), -0.5, places=5)
        self.assertAlmostEqual(float(pat.origins[:, 0].max()), 1.5, places=5)
        self.assertAlmostEqual(float(pat.origins[:, 1].min()), -0.75, places=5)
        self.assertAlmostEqual(float(pat.origins[:, 1].max()), 0.25, places=5)
        np.testing.assert_allclose(pat.origins[:, 2], 3.0)
        np.testing.assert_allclose(pat.dirs, np.broadcast_to([0.0, 0.0, -1.0], (15, 3)))


class SensorCliTest(unittest.TestCase):
    def test_cli_sensor_list_json(self):
        import io
        import json
        from contextlib import redirect_stdout

        from fw_world.authoring import cli

        with tempfile.TemporaryDirectory() as d:
            _make_fake_scan_npy(Path(d) / "scan_mode" / "mid360.npy", n=16)
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = cli.main(["--json", "sensor", "list", "--dir", d])
            self.assertEqual(rc, 0)
            out = json.loads(buf.getvalue())
            by_name = {p["pattern"]: p for p in out["patterns"]}
            self.assertTrue(by_name["mid360"]["cached"])
            self.assertFalse(by_name["avia"]["cached"])


if __name__ == "__main__":
    unittest.main()
