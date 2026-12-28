"""Reproducing regression tests for verified Python bugs, races, leaks, hardcoding, drift, and authoring shortcuts.

Written Red-first before production fixes so every fix is verified objectively.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "world"), str(ROOT / "tests")]

import contextlib

import harness
from fw_world import common, control, rayscene, robot_schema
from fw_world.backends.base import WarpLidars
from fw_world.backends.genesis.backend import GenesisBackend
from fw_world.core import http_views
from fw_world.core.server import ServerConfig

HAS_MUJOCO = importlib.util.find_spec("mujoco") is not None
HAS_USD = importlib.util.find_spec("pxr") is not None
HAS_TOMLLIB = importlib.util.find_spec("tomllib") is not None  # what reads pyproject.toml
HAS_AUTHORING = all(importlib.util.find_spec(m) is not None for m in ("trimesh", "pxr", "PIL", "matplotlib"))


def waiting(sock: socket.socket) -> int:
    """Bytes the kernel holds for `sock`, not read yet."""
    import array
    import fcntl
    import termios

    n = array.array("i", [0])
    fcntl.ioctl(sock.fileno(), termios.FIONREAD, n)
    return n[0]


class RepoConsistencyTest(unittest.TestCase):
    def test_versions_match_across_manifests(self):
        pkg_ver = json.loads((ROOT / "extension" / "package.json").read_text())["version"]
        py_text = (ROOT / "pyproject.toml").read_text()
        m = re.search(r'^version\s*=\s*"([^"]+)"', py_text, re.MULTILINE)
        self.assertIsNotNone(m)
        assert m is not None
        self.assertEqual(m.group(1), pkg_ver, "pyproject.toml version drifted from extension/package.json")

    @unittest.skipUnless(HAS_TOMLLIB, "tomllib: Python 3.11 and later")
    def test_requirements_txt_match_pyproject(self):
        import tomllib

        data = tomllib.loads((ROOT / "pyproject.toml").read_text())
        req_dir = ROOT / "world" / "requirements"

        def read_reqs(name: str) -> set[str]:
            lines = (req_dir / f"{name}.txt").read_text().splitlines()
            out: set[str] = set()
            for raw in lines:
                line = raw.split("#", 1)[0].strip()
                if not line or line.startswith("-r "):
                    continue
                out.add(line)
            return out

        self.assertEqual(read_reqs("base"), set(data["project"]["dependencies"]))
        for extra in ("mock", "mujoco", "genesis", "authoring"):
            self.assertEqual(
                read_reqs(extra),
                set(data["project"]["optional-dependencies"][extra]),
                f"world/requirements/{extra}.txt drifted from pyproject.toml",
            )

    @unittest.skipUnless(HAS_TOMLLIB, "tomllib: Python 3.11 and later")
    def test_pyproject_declares_package_data_for_authoring(self):
        import tomllib

        data = tomllib.loads((ROOT / "pyproject.toml").read_text())
        pkg_data = data.get("tool", {}).get("setuptools", {}).get("package-data", {})
        all_globs = [g for globs in pkg_data.values() for g in globs]
        self.assertTrue(
            any("worldc.cjs" in g for g in all_globs),
            f"pyproject.toml must declare package-data including worldc.cjs, got {pkg_data}",
        )

    def test_package_sh_checks_worldc_cjs(self):
        text = (ROOT / "scripts" / "package.sh").read_text()
        self.assertIn("worldc.cjs", text, "scripts/package.sh must verify worldc.cjs is present in the .vsix")


class ServerAndConcurrencyTest(unittest.TestCase):
    def test_world_server_close_cleans_up_even_when_settle_raises(self):
        srv, ros = harness.start(harness.world())
        srv.open()
        closed = {"views": False, "control": False}
        orig_views = srv.views.close_all
        orig_ctl = srv.control.close

        def close_views():
            closed["views"] = True
            orig_views()

        def close_ctl():
            closed["control"] = True
            orig_ctl()

        srv.views.close_all = close_views  # type: ignore[method-assign]
        srv.control.close = close_ctl  # type: ignore[method-assign]
        srv.settle = mock.Mock(side_effect=RuntimeError("render boom"))  # type: ignore[method-assign]
        with contextlib.suppress(RuntimeError):
            srv.close()
        self.assertTrue(closed["views"], "views.close_all() skipped when settle() raised")
        self.assertTrue(closed["control"], "control.close() skipped when settle() raised")
        self.assertTrue(ros.closed, "ros.close() skipped when settle() raised")

    def test_control_server_rejects_oversized_inbound_line(self):
        srv = control.ControlServer()
        port = srv.listen("127.0.0.1", 0)
        cli = socket.create_connection(("127.0.0.1", port), timeout=30.0)

        def send() -> None:  # more than MOST_UNREAD, and no newline
            with contextlib.suppress(OSError):  # the server hung up on it
                cli.sendall(b"x" * (control.MOST_UNREAD + (2 << 20)))

        sender = threading.Thread(target=send, daemon=True)
        try:
            srv.poll(lambda _req: {})  # accepts it
            self.assertEqual(len(srv._clients), 1)
            sender.start()
            deadline = time.monotonic() + 30.0
            while srv._clients and time.monotonic() < deadline:
                srv.poll(lambda _req: {})
            self.assertEqual(len(srv._clients), 0, "ControlServer allowed unbounded inbound buffer > MOST_UNREAD")
        finally:
            cli.close()
            sender.join(5.0)
            srv.close()

    def test_control_server_reads_a_bounded_amount_of_one_client_per_poll(self):
        # the world's loop polls between its steps: one client that keeps sending must not keep it from them
        srv = control.ControlServer()
        port = srv.listen("127.0.0.1", 0)
        cli = socket.create_connection(("127.0.0.1", port), timeout=5.0)
        line = b'{"cmd": "status"}\n'
        total = (4 << 20) // len(line)
        sender = threading.Thread(target=lambda: cli.sendall(line * total), daemon=True)
        try:
            srv.poll(lambda _req: {})  # accepts it
            (c,) = srv._clients
            sender.start()
            # until there is more waiting than one poll may read, else even an unbounded one would read less; the kernel
            # holds some 100 KiB of it, so here a poll may read one recv's worth
            at_once = 1 << 16
            deadline = time.monotonic() + 30
            while waiting(c.sock) <= at_once + 4096:
                self.assertLess(time.monotonic(), deadline, f"only {waiting(c.sock)} bytes came")
                time.sleep(0.01)
            handled = 0

            def handle(_req):
                nonlocal handled
                handled += 1
                return {}

            with mock.patch.object(control, "READ_AT_ONCE", at_once):
                srv.poll(handle)
            # all it may read, and no more: lines are whole, so up to one line either side
            self.assertLessEqual(abs(handled * len(line) - at_once), len(line))
            while handled < total:
                self.assertLess(time.monotonic(), deadline, f"{handled} of {total} handled")
                srv.poll(handle)
            self.assertEqual(handled, total)
        finally:
            cli.close()
            srv.close()
            sender.join(timeout=5)

    def test_http_views_uses_configured_host(self):
        srv, _ = harness.start(harness.world(views={"top": {"position": [3, 0, 2], "look_at": [0, 0, 0]}}))
        srv.cfg = ServerConfig(host="0.0.0.0", port=0, view_port=0)
        seen_hosts: list[str] = []

        class StubStream:
            def __init__(self, host, port, *_a, **_kw):
                seen_hosts.append(host)
                self.port = port or 49999
                self.transport = "mjpeg_http"
                self.sent = 0
                self.dropped = 0
                self.clients = 0
                self.width = 0
                self.height = 0
                self.codec = ""

            def url(self):
                return f"http://{seen_hosts[-1]}:{self.port}/stream"

            def push_rgb(self, *_a, **_kw):
                pass

            def close(self):
                pass

        try:
            with mock.patch.object(http_views, "FrameStreamServer", StubStream):
                srv.views.open_view("top", 64, 48)
            self.assertEqual(seen_hosts, ["0.0.0.0"], "HttpViews hardcoded 127.0.0.1 instead of ServerConfig.host")
        finally:
            srv.close()

    def test_a_view_on_every_address_is_told_by_one_that_can_be_reached(self):
        from fw_world.core.frame_streamer import FrameStreamServer

        s = FrameStreamServer("0.0.0.0", 0)
        try:
            self.assertEqual(s.url, f"http://127.0.0.1:{s.port}/stream")
        finally:
            s.close()

    def test_step_metrics_has_thread_safe_atomic_snapshot(self):
        m = common.StepMetrics()
        stop = threading.Event()
        errors: list[str] = []

        def writer():
            while not stop.is_set():
                m.render += 0.01
                m.renders += 1

        t = threading.Thread(target=writer, daemon=True)
        t.start()
        try:
            for _ in range(500):
                means = m.means(0.1)
                m.reset()
                if means["renders_per_s"] > 0 and means["render_ms"] == 0:
                    errors.append(f"torn metrics: {means}")
                    break
                if means["render_ms"] > 0 and means["renders_per_s"] == 0:
                    errors.append(f"torn metrics: {means}")
                    break
        finally:
            stop.set()
            t.join(timeout=2.0)
        # Also verify StepMetrics actually carries a lock (deterministic structural check)
        has_lock = any(isinstance(v, type(threading.Lock())) for v in vars(m).values())
        self.assertTrue(has_lock and not errors, f"StepMetrics lacks thread synchronization lock (errors={errors})")

    def test_robot_dir_does_not_follow_the_environment(self):
        # fw's sim-protocol.md: robot_dir is /robots/<name>, whatever the shell the world was started from has in it
        r = subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys; sys.path.insert(0, 'world'); from fw_world import robot_schema;"
                "print(robot_schema.ROBOTS_ROOT)",
            ],
            cwd=str(ROOT),
            env={**os.environ, "FW_SIM_ROBOTS_ROOT": "/home/someone/robots"},
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(r.stdout.split(), ["/robots"])


class BackendsAndRaysceneTest(unittest.TestCase):
    def test_rayscene_capsule_has_no_internal_triangles(self):
        radius, half_length = 0.5, 1.0
        verts, faces = rayscene.capsule(radius, 2 * half_length)
        # Every vertex of a true capsule surface must lie at distance == radius from the line segment (0,0,-L)..(0,0,+L)
        z_clamped = np.clip(verts[:, 2], -half_length, half_length)
        dist = np.sqrt(verts[:, 0] ** 2 + verts[:, 1] ** 2 + (verts[:, 2] - z_clamped) ** 2)
        interior = int(np.sum(dist < radius - 1e-3))
        self.assertEqual(
            interior,
            0,
            f"rayscene.capsule has {interior} interior vertices (embedded cylinder caps / inner hemispheres)",
        )
        self.assertGreater(len(faces), 0)

    def test_robot_schema_error_message_reflects_model_suffixes(self):
        doc = {"fw_robot": 1, "name": "bot", "model": "mesh.png", "sensors": {}, "actuators": {}}
        with self.assertRaises(robot_schema.RobotError) as ctx:
            robot_schema.check_robot(doc, model_suffixes=(".xml", ".mjcf"))
        self.assertIn(".mjcf", str(ctx.exception), "error message hardcoded .urdf/.usd instead of model_suffixes")

    def test_genesis_backend_destroys_previous_scene_on_shutdown(self):
        b = GenesisBackend()
        destroyed = {"n": 0}
        b._scene = SimpleNamespace(destroy=lambda: destroyed.__setitem__("n", destroyed["n"] + 1))
        b.shutdown()
        self.assertEqual(destroyed["n"], 1, "GenesisBackend.shutdown() must destroy gs.Scene to free GPU/GL resources")

    def test_warp_lidars_close_lets_go_of_their_scene(self):
        wl = WarpLidars(list, lambda *_: None)
        wl._scene, wl._stale, wl._rays = object(), False, 1024  # as after a scan on the GPU
        wl.close()
        self.assertEqual((wl._scene, wl._stale, wl._rays), (None, True, 0))  # its BVHs go with the scene

    def test_isaac_urdf_import_path_not_hardcoded_shared_tmp(self):
        text = (ROOT / "world" / "fw_world" / "backends" / "isaac" / "physics.py").read_text()
        self.assertNotIn(
            'IMPORTED = "/tmp/fw_sim/usd"',
            text,
            "Isaac URDF conversion path is hardcoded to shared /tmp/fw_sim/usd (multi-process collision)",
        )

    @unittest.skipUnless(HAS_MUJOCO, "mujoco is not installed")
    def test_mujoco_object_named_model_is_not_mangled(self):
        from fw_world.backends.mujoco.backend import MuJoCoBackend

        b = MuJoCoBackend()
        self.addCleanup(b.shutdown)
        ir = harness.world(
            robots={},
            objects={
                "sub": {
                    "position": [2.0, 0.0, 0.5],
                    "group": {
                        "model": {
                            "position": [0.0, 0.0, 0.0],
                            "group": {
                                "leaf": {
                                    "box": [0.4, 0.1, 0.4],
                                    "position": [0.2, 0.0, 0.0],
                                    "mass": 1.0,
                                    "joint": {"type": "hinge", "axis": [0, 0, 1], "range": [-90, 90]},
                                }
                            },
                        }
                    },
                }
            },
        )
        b.startup(ir)
        self.assertIn(
            "sub/model/leaf",
            b._object_joints,
            f"joint on 'sub/model/leaf' was mangled by .replace('/model/', '/'): {list(b._object_joints)}",
        )

    @unittest.skipUnless(HAS_MUJOCO, "mujoco is not installed")
    def test_mujoco_render_view_does_not_read_live_data_or_mutate_shared_model(self):
        from fw_world.backends.mujoco.backend import MuJoCoBackend

        b = MuJoCoBackend()
        self.addCleanup(b.shutdown)
        ir = harness.world(
            objects={"wall": {"box": [0.2, 2.0, 1.0], "position": [3.0, 0.0, 0.5]}},
            views={"chase": {"follow": "r1", "offset": [-2.0, 0.0, 1.0], "look_at": [0.0, 0.0, 0.0], "fov": 75.0}},
        )
        b.startup(ir)
        # Freeze & thaw snapshot with r1 at origin (mirrors Renderer._submit)
        b.thaw(b.freeze(0))
        # Simulate main thread stepping r1 far away in live self._data while draw thread renders frozen snapshot
        assert b._data is not None and b._model is not None
        orig_fovy = float(b._model.vis.global_.fovy)
        b._data.qpos[0] = 50.0
        b._mj.mj_forward(b._model, b._data)

        # Spy on resolve_view_pose during render_view
        from fw_world.backends import mujoco as _mj_pkg  # noqa: F401
        from fw_world.backends.mujoco import backend as mj_backend_mod

        seen_eye: list[tuple[float, float, float]] = []
        orig_resolve = mj_backend_mod.resolve_view_pose

        def spy_resolve(scene, spec):
            eye, target, up = orig_resolve(scene, spec)
            seen_eye.append(tuple(float(v) for v in eye))
            return eye, target, up

        with mock.patch.object(mj_backend_mod, "resolve_view_pose", side_effect=spy_resolve):
            b.render_view(ir["views"]["chase"], 64, 48, 0)

        self.assertEqual(len(seen_eye), 1)
        self.assertLess(
            abs(seen_eye[0][0] - (-2.0)),
            0.5,
            f"render_view read LIVE self._data (eye={seen_eye[0]}) instead of frozen self._seen.data!",
        )
        self.assertEqual(
            float(b._model.vis.global_.fovy),
            orig_fovy,
            "render_view mutated shared self._model.vis.global_.fovy on the draw thread!",
        )


class CacheAndLocksTest(unittest.TestCase):
    def test_a_half_made_cache_folder_is_replaced_and_a_made_one_kept(self):
        from fw_world.core.asset_cache import _staged_dir

        def made(d: Path) -> bool:
            return (d / "model.xml").exists()

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "key"
            target.mkdir()
            (target / "left.txt").write_text("half")  # by one that was killed
            with _staged_dir(target, made) as stage:
                (stage / "model.xml").write_text("new")
            self.assertEqual(sorted(p.name for p in target.iterdir()), ["model.xml"])
            with _staged_dir(target, made) as stage:  # another made it meanwhile: that one stays
                (stage / "model.xml").write_text("later")
            self.assertEqual((target / "model.xml").read_text(), "new")
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), [".key.lock", "key"])  # nothing else left

    def test_many_that_find_the_same_half_made_folder_leave_one_made(self):
        for attempt in range(20):
            with self.subTest(attempt=attempt), tempfile.TemporaryDirectory() as tmp:
                errors, target = self.race_on_a_half_made_folder(Path(tmp), 8)
                self.assertEqual(errors, [])
                self.assertEqual(sorted(p.name for p in target.iterdir()), ["model.xml"])
                self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), [".key.lock", "key"])

    @staticmethod
    def race_on_a_half_made_folder(tmp: Path, n: int) -> tuple[list[BaseException], Path]:
        """`n` threads that each make the folder `key`, left half made, and publish it at once; what went wrong."""
        from fw_world.core.asset_cache import _staged_dir

        def made(d: Path) -> bool:
            return (d / "model.xml").exists()

        target = tmp / "key"
        target.mkdir()
        (target / "left.txt").write_text("half")
        together, errors = threading.Barrier(n), []

        def make(i: int) -> None:
            try:
                with _staged_dir(target, made) as stage:
                    (stage / "model.xml").write_text(str(i))
                    together.wait()
                if not made(target):  # each finds it made once it is done
                    raise AssertionError(f"{i} found it not made")
            except BaseException as e:
                errors.append(e)

        threads = [threading.Thread(target=make, args=(i,)) for i in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return errors, target

    @unittest.skipUnless(hasattr(os, "getuid"), "POSIX")
    def test_import_locks_are_the_users_own(self):
        from fw_world.authoring import importer

        with tempfile.TemporaryDirectory() as tmp, importer._asset_lock(Path(tmp) / "lib" / "assets" / "a"):
            locks = [
                p
                for p in Path(os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()).iterdir()
                if p.name == f"fw_sim_asset_locks-{os.getuid()}"
            ]
            self.assertEqual(len(locks), 1)
            st = locks[0].stat()
            self.assertEqual((st.st_uid, st.st_mode & 0o777), (os.getuid(), 0o700))
            self.assertFalse((Path(tmp) / "lib" / "assets" / ".a.lock").exists())


@unittest.skipUnless(HAS_AUTHORING, "needs authoring extra")
class AuthoringAuditTest(unittest.TestCase):
    def test_loadtest_fails_on_an_exploded_robot_and_not_on_an_object_that_only_moved(self):
        # spec/authoring-guide.md: `world test` reports what does not load, falls, flies off or explodes
        from fw_world.authoring import loadtest

        def backend(robot_to: tuple[float, float, float]) -> Any:
            class Backend:
                def startup(self, _ir):
                    self._step = 0

                def step(self, _dt):
                    self._step += 1

                def shutdown(self):
                    pass

                def export_state(self, _k):
                    moved = self._step > 0
                    return SimpleNamespace(
                        objects={"crate": SimpleNamespace(position=(2.5, 0.0, 0.5) if moved else (0.0, 0.0, 0.5))},
                        robots={
                            "r1": SimpleNamespace(root_pose=SimpleNamespace(position=robot_to if moved else (0, 0, 0)))
                        },
                    )

            return Backend()

        ir = {
            "fw_world": 1,
            "name": "t",
            "physics_dt": 0.01,
            "objects": {"crate": {"box": [0.5, 0.5, 0.5], "position": [0, 0, 0.5]}},
            "robots": {"r1": {"robot_yaml": harness.ROVER, "position": [0, 0, 0]}},
            "views": {},
        }
        for robot_to, ok in (((math.nan, math.nan, math.nan), False), ((0.0, 0.0, 0.0), True)):
            with (
                self.subTest(robot_to=robot_to),
                mock.patch.object(loadtest, "_backend", return_value=backend(robot_to)),
            ):
                res = loadtest.run_ir(ir, backend="mock", steps=5, render=None)
                self.assertEqual(res["ok"], ok, res)
                self.assertEqual([m["what"] for m in res["moved"]], ["moved"])

    def test_loadtest_docker_kills_container_on_timeout(self):
        from fw_world.authoring import loadtest

        calls: list[list[str]] = []

        def fake_run(argv, **_kw):
            calls.append(argv)
            if argv[:2] == ["docker", "images"]:
                return subprocess.CompletedProcess(argv, 0, "fw-sim-mujoco:humble-1\t2026-12-01\n", "")
            if argv[:2] == ["docker", "run"]:
                raise subprocess.TimeoutExpired(argv, 300)
            return subprocess.CompletedProcess(argv, 0, "", "")

        with (
            mock.patch.object(loadtest.shutil, "which", return_value="/usr/bin/docker"),
            mock.patch.object(loadtest.subprocess, "run", side_effect=fake_run),
            contextlib.suppress(subprocess.TimeoutExpired),
        ):
            loadtest.run_docker({"objects": {}, "robots": {}}, backend="mujoco", steps=5, render=None)
        rm_calls = [c for c in calls if c[:3] == ["docker", "rm", "-f"]]
        self.assertTrue(rm_calls, f"run_docker did not run 'docker rm -f <name>' on TimeoutExpired; calls={calls}")

    def test_mechanism_warns_when_dropping_multiturn_hinge_limits(self):
        from fw_world.authoring import mechanism, model
        from fw_world.authoring.mesh import Mesh

        verts = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=float)
        faces = np.array([[0, 1, 2], [0, 1, 3], [1, 2, 3], [0, 2, 3]], dtype=np.int64)
        cube = Mesh(verts, faces, np.full((4, 3), 0.5))
        m = model.Model(
            pieces=[model.Piece(cube, "base"), model.Piece(cube, "wheel")],
            bodies={"base": model.Body("base", still=True), "wheel": model.Body("wheel")},
            joints=[
                model.Joint(
                    name="valve",
                    kind="hinge",
                    parent="base",
                    child="wheel",
                    axis=np.array([0.0, 0.0, 1.0]),
                    at=np.zeros(3),
                    range=(0.0, 720.0),
                    drawn=0.0,
                )
            ],
        )
        whole, lost = mechanism.parts_of(m)
        self.assertIsNone(whole.parts[0].joint.range)  # schema limits hinge range to [-180, 180]
        self.assertTrue(
            any("valve" in msg and "full turn" in msg for msg in lost),
            f"dropping multi-turn hinge range (0, 720) must emit a lost/left_out warning, got lost={lost}",
        )

    def test_solids_corner_limit_within_physx_255_and_thin_bowl_not_convex(self):
        import trimesh

        from fw_world.authoring import solids

        self.assertLessEqual(
            solids.MOST_CORNERS,
            255,
            f"solids.MOST_CORNERS={solids.MOST_CORNERS} exceeds PhysX PxConvexMeshDesc.vertexLimit (255)",
        )
        # Build an open thin-walled hemispherical bowl (0.4 m diameter, zero-thickness shell -> clearly hollow, not convex!)
        sph = trimesh.creation.icosphere(subdivisions=2, radius=0.2)
        keep = sph.triangles_center[:, 2] <= 0.0
        bowl_faces = np.asarray(sph.faces[keep], dtype=int)
        bowl = solids.Mesh(np.asarray(sph.vertices, dtype=float), bowl_faces, np.full((len(bowl_faces), 3), 0.5))
        self.assertFalse(
            solids._is_convex(bowl),
            "thin curved hollow bowl was misclassified as convex by _is_convex (would bypass CoACD)",
        )

    def test_polyhaven_rejects_path_traversal_asset_id(self):
        from fw_world.authoring import polyhaven

        def fail_network(url: str):
            raise AssertionError(f"polyhaven.fetch made HTTP request with unvalidated traversal id: {url}")

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(polyhaven, "_get", side_effect=fail_network),
            self.assertRaises(ValueError),
        ):
            polyhaven.fetch("../etc/passwd", Path(tmp))

    def test_worldc_sets_electron_run_as_node_for_code_insiders(self):
        from fw_world.authoring import worldc

        captured: list[dict[str, str]] = []

        def fake_run(_argv, **kw):
            captured.append(dict(kw.get("env") or {}))
            return subprocess.CompletedProcess([], 0, '{"ok": true}', "")

        clean_env = {k: v for k, v in os.environ.items() if k != "ELECTRON_RUN_AS_NODE"}
        clean_env["FW_SIM_NODE"] = "/usr/bin/code-insiders"
        with (
            mock.patch.dict(os.environ, clean_env, clear=True),
            mock.patch.object(worldc.subprocess, "run", side_effect=fake_run),
        ):
            worldc.run("assets")
        self.assertEqual(
            captured[0].get("ELECTRON_RUN_AS_NODE"),
            "1",
            "worldc.py failed to set ELECTRON_RUN_AS_NODE=1 for code-insiders",
        )

    def test_manifest_library_name_is_lowercase_asset_ref_compatible(self):
        from fw_world.authoring import manifest

        name = manifest.library_name(Path("/tmp/Kit-2"))
        self.assertRegex(name, r"^[a-z0-9_-]+$", f"library_name('Kit-2')={name!r} is incompatible with ASSET_REF")

    @unittest.skipUnless(HAS_MUJOCO, "mujoco is not installed")
    def test_mjcf_preserves_explicit_mid_grey_and_warns_on_missing_texture(self):
        from PIL import Image

        from fw_world.authoring import mjcf_model

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            Image.new("RGB", (4, 4), (0, 255, 0)).save(tdir / "good.png")
            xml = tdir / "it.xml"
            xml.write_text(
                """<mujoco model="m">
                  <asset>
                    <texture name="good_t" type="2d" file="good.png"/>
                    <material name="good_m" texture="good_t"/>
                    <texture name="bad_t" type="2d" file="missing.png"/>
                    <material name="bad_m" texture="bad_t"/>
                  </asset>
                  <worldbody>
                    <geom name="grey" type="box" size="0.5 0.5 0.5" rgba="0.5 0.5 0.5 1"/>
                    <geom name="green" type="box" size="0.5 0.5 0.5" pos="2 0 0" material="good_m"/>
                  </worldbody>
                </mujoco>""",
                encoding="utf-8",
            )
            m = mjcf_model.read(xml)
            self.assertTrue(
                any("missing.png" in w for w in m.left_out),
                f"missing MJCF texture was silently dropped without warning in left_out: {m.left_out}",
            )
            # Explicit mid-grey geom must NOT have NaN color from NO_COLOR sentinel collision
            grey_piece = m.pieces[0]
            np.testing.assert_allclose(grey_piece.mesh.face_rgb, 0.5)  # an explicit grey is a colour, not "none given"
            np.testing.assert_allclose(m.pieces[1].mesh.face_rgb[:, 1], 1.0)  # the texture that is there is kept

    @unittest.skipUnless(HAS_USD, "usd-core is not installed")
    def test_usd_model_samples_its_usd_uv_texture(self):
        from PIL import Image

        from fw_world.authoring import usd_model

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            Image.new("RGB", (4, 4), (255, 0, 0)).save(tdir / "red.png")
            usda = tdir / "textured.usda"
            usda.write_text(
                """#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Z"
)
def Xform "Root" {
    def Mesh "Quad" (prepend apiSchemas = ["MaterialBindingAPI"]) {
        rel material:binding = </Root/Mat>
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0,0,0), (1,0,0), (1,1,0), (0,1,0)]
        texCoord2f[] primvars:st = [(0,0), (1,0), (1,1), (0,1)] (interpolation = "vertex")
    }
    def Material "Mat" {
        token outputs:surface.connect = </Root/Mat/PBR.outputs:surface>
        def Shader "PBR" {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Root/Mat/Tex.outputs:rgb>
            token outputs:surface
        }
        def Shader "Tex" {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @./red.png@
            float3 outputs:rgb
        }
    }
}
""",
                encoding="utf-8",
            )
            m = usd_model.read(usda)
            rgb = m.pieces[0].mesh.face_rgb
            np.testing.assert_allclose(rgb, [[1.0, 0.0, 0.0]] * len(rgb), atol=0.02)  # sampled from red.png
            self.assertEqual(m.left_out, [])

    def test_mcp_server_cleans_up_temp_pngs_after_call(self):
        from fw_world.authoring import mcp_server

        # Verify mcp_server does not keep an unbounded module-level _TMP_DIR accumulating PNGs forever
        self.assertFalse(
            hasattr(mcp_server, "_TMP_DIR") and hasattr(mcp_server, "_tmp_path"),
            "mcp_server still uses module-global _TMP_DIR/_tmp_path that leaks PNGs for process lifetime",
        )


if __name__ == "__main__":
    unittest.main()
