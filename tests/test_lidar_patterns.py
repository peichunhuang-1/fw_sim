"""The cache of Livox's scan tables (omniperception_store.py) and the lidar patterns (lidar_patterns.py)."""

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
from fw_world import robot_schema  # noqa: E402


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


def pattern(**entry):
    return lp.build_lidar_pattern({"kind": "lidar", **entry})


class LidarPatternsTest(unittest.TestCase):
    def test_asymmetric_grid_fov(self):
        pat = pattern(
            pattern="grid",
            channels=16,
            samples=90,
            horizontal_fov_min=-90,
            horizontal_fov_max=90,
            vertical_fov_min=-24.9,
            vertical_fov_max=2.0,
        )
        self.assertEqual(pat.n, 16 * 90)
        dirs = pat.dirs()
        np.testing.assert_allclose(np.degrees(np.arcsin(dirs[::90, 2])), np.linspace(-24.9, 2.0, 16), atol=1e-4)
        az = np.degrees(np.arctan2(dirs[:90, 1], dirs[:90, 0]))
        np.testing.assert_allclose(az, np.linspace(-90, 90, 90), atol=1e-3)
        self.assertAlmostEqual(math.degrees(pat.angle_min), -90.0)
        self.assertAlmostEqual(math.degrees(pat.angle_inc), 180 / 89)

    def test_a_full_turn_does_not_cast_its_first_ray_twice(self):
        for n in (4, 360):
            pat = pattern(samples=n)
            self.assertAlmostEqual(math.degrees(pat.angle_inc), 360 / n)
            self.assertEqual(len(np.unique(pat.dirs().round(5), axis=0)), n)

    def test_spinning_presets(self):
        for name, rings in (("hdl64", 64), ("vlp32", 32), ("os128", 128), ("bpearl", 32)):
            pat = pattern(pattern=name, samples=60)
            self.assertEqual((pat.channels, pat.n), (rings, rings * 60))
            np.testing.assert_allclose(np.linalg.norm(pat.dirs(), axis=1), 1.0, atol=1e-5)
        el = np.degrees(np.arcsin(pattern(pattern="vlp32", samples=10).dirs()[::10, 2]))
        np.testing.assert_allclose(el, lp.SPINNING_ELEVATIONS_DEG["vlp32"], atol=1e-3)
        self.assertEqual(pattern(pattern="vlp32", samples=10, downsample=4).n, 32 * 10 // 4)

    def test_every_pattern_of_the_protocol_is_there(self):
        for name in robot_schema.LIDAR_RANGES:
            self.assertTrue(
                name in ("grid", "height_scanner") or name in lp.SPINNING_ELEVATIONS_DEG or name in store.LIVOX_SPECS,
                name,
            )

    def test_livox_goes_round_its_table_and_starts_over(self):
        with tempfile.TemporaryDirectory() as d:
            _make_fake_scan_npy(Path(d) / "scan_mode" / "mid360.npy", n=50)
            entry = {"kind": "lidar", "pattern": "mid360", "samples": 20, "downsample": 2}
            pat = lp.build_lidar_pattern(entry, auto_fetch=False, cache_dir=d)
        self.assertEqual((pat.n, len(pat.table)), (10, 50))
        offsets = [pat.advance() for _ in range(3)]
        self.assertEqual((offsets, pat.cursor), ([0, 20, 40], 10))
        np.testing.assert_array_equal(pat.dirs(20), pat.table[20:40:2])
        wrapped = pat.dirs(40)  # 40, 42, ... 48, then 0, 2, ...
        np.testing.assert_array_equal(wrapped, pat.table[[40, 42, 44, 46, 48, 0, 2, 4, 6, 8]])
        pat.reset()
        self.assertEqual(pat.advance(), 0)

    def test_height_scanner_pattern(self):
        pat = pattern(
            pattern="height_scanner",
            size=[2.0, 1.0],
            resolution=0.5,
            offset=[0.5, -0.25],
            height=3.0,
            direction=[0.0, 0.0, -2.0],
            align="yaw",
        )
        self.assertEqual((pat.n, pat.align), (5 * 3, "yaw"))
        np.testing.assert_allclose(pat.origins.min(axis=0), [-0.5, -0.75, 3.0], atol=1e-5)
        np.testing.assert_allclose(pat.origins.max(axis=0), [1.5, 0.25, 3.0], atol=1e-5)
        np.testing.assert_allclose(pat.dirs(), np.tile([0.0, 0.0, -1.0], (15, 1)))

    def test_a_field_left_empty_is_as_if_it_was_not_there(self):
        """`samples:` with nothing after it is None in YAML."""
        self.assertEqual(pattern(samples=None, channels=None).n, 360)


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
