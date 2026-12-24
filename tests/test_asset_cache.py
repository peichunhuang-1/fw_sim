"""A model as a backend can load it (core/asset_cache.py): what is taken as it is, what is converted and when again."""

import os
import stat
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "world"))
from fw_world.core.asset_cache import content_hash, prepare_genesis_asset, prepare_mujoco_asset

try:
    import trimesh
except ImportError:
    trimesh = None


class Assets(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.cache = Path(folder.name), Path(folder.name) / "cache"
        self.tools = self.folder / "tools"
        self.tools.mkdir()
        # only the tools a test puts there, and the shell's own
        path = unittest.mock.patch.dict(os.environ, {"PATH": f"{self.tools}:/usr/bin:/bin"})
        path.start()
        self.addCleanup(path.stop)

    def file(self, name: str, text: str = "x") -> str:
        (self.folder / name).write_text(text)
        return str(self.folder / name)

    def tool(self, name: str, script: str) -> None:
        file = self.tools / name
        file.write_text(f"#!/bin/sh\n{script}\n")
        file.chmod(file.stat().st_mode | stat.S_IXUSR)

    def mujoco(self, src: str, **options):
        return prepare_mujoco_asset(src, cache_root=self.cache, **options)

    def genesis(self, src: str):
        return prepare_genesis_asset(src, cache_root=self.cache)


class AsTheyAre(Assets):
    def test_what_an_engine_reads_itself(self):
        for prepare, kinds in (
            (self.mujoco, {"a.xml": "mjcf", "a.urdf": "mjcf", "a.stl": "mesh", "a.obj": "mesh"}),
            (self.genesis, {"a.xml": "mjcf", "a.urdf": "urdf", "a.stl": "mesh", "a.obj": "mesh", "a.glb": "mesh"}),
        ):
            for name, kind in kinds.items():
                got = prepare(self.file(name))
                want = {"kind": kind, "path": str(self.folder / name), "cached": False, "converted": False}
                self.assertEqual(got, want, name)

    def test_what_neither_reads_is_refused_by_name(self):
        for prepare, engine in ((self.mujoco, "MuJoCo"), (self.genesis, "Genesis")):
            with self.assertRaisesRegex(ValueError, f"'.blend' for {engine}"):
                prepare(self.file("a.blend"))
            with self.assertRaises(FileNotFoundError):
                prepare(str(self.folder / "gone.obj"))


class FromUsd(Assets):
    CONVERT = 'cp "$1" "$2"; echo converted >> "$(dirname "$0")/runs"'

    def runs(self) -> int:
        log = self.tools / "runs"
        return len(log.read_text().splitlines()) if log.exists() else 0

    def test_a_usd_is_converted_once_for_each_content(self):
        self.tool("usd2mjcf", self.CONVERT)
        src = self.file("a.usd", "one")
        first = self.mujoco(src)
        self.assertEqual((first["kind"], first["cached"], Path(first["path"]).read_text()), ("mjcf", False, "one"))
        self.assertEqual(self.mujoco(src), {**first, "cached": True})
        self.assertEqual(self.runs(), 1)
        self.file("a.usd", "two")
        self.assertEqual(Path(self.mujoco(src)["path"]).read_text(), "two")
        self.assertEqual(self.runs(), 2)

    def test_a_conversion_that_fails_says_why_and_is_not_kept(self):
        self.tool("usd2mjcf", "echo 'no mesh in it' >&2; exit 3")
        src = self.file("a.usd")
        for prepare in (self.mujoco, self.genesis):
            with self.assertRaisesRegex(RuntimeError, "no mesh in it"):
                prepare(src)
        self.tool("usd2mjcf", self.CONVERT)
        self.assertFalse(self.mujoco(src)["cached"])

    def test_without_the_converter_it_says_what_to_do(self):
        with self.assertRaisesRegex(RuntimeError, "fw-sim asset upgrade"):
            self.mujoco(self.file("a.usd"))


class ObjDecomposed(Assets):
    def test_into_convex_parts_where_the_tool_is(self):
        src = self.file("a.obj")
        self.tool("obj2mjcf", 'echo "<mujoco/>" > "$2/a.xml"')
        got = self.mujoco(src, collision="coacd")
        self.assertEqual((got["kind"], got["converted"], Path(got["path"]).name), ("mjcf", True, "a.xml"))
        self.assertEqual(self.mujoco(src, collision="coacd"), {**got, "cached": True})
        self.assertEqual(self.mujoco(src, collision="box")["kind"], "mesh", "nothing to decompose")

    def test_as_it_is_when_the_tool_fails(self):
        self.tool("obj2mjcf", "exit 1")
        got = self.mujoco(self.file("a.obj"), collision="coacd")
        self.assertEqual((got["kind"], got["converted"]), ("mesh", False))


@unittest.skipUnless(trimesh, "trimesh is not installed (pip install -e '.[authoring]')")
class Gltf(Assets):
    def write(self, height: float) -> str:
        """A box as a .gltf whose geometry is in a .bin beside it; the .gltf's own text the same whatever its size."""
        files = trimesh.Scene([trimesh.creation.box(extents=[1, height, 1])]).export(file_type="gltf")
        for name, data in files.items():
            if name.endswith(".bin") or not (self.folder / "model.gltf").exists():
                (self.folder / name).write_bytes(data)
        return str(self.folder / "model.gltf")

    def test_its_geometry_in_another_file_counts(self):
        src = self.write(1.0)
        parts = [f for f in self.folder.iterdir() if f.suffix == ".bin"]
        self.assertTrue(parts, "trimesh writes the geometry beside it")
        first = self.mujoco(src, collision="none")
        self.assertTrue(self.mujoco(src, collision="none")["cached"])
        self.write(2.0)
        second = self.mujoco(src, collision="none")
        self.assertFalse(second["cached"], "an edited model is converted anew")
        self.assertNotEqual(first["path"], second["path"])

    def test_what_is_no_gltf_has_a_hash_all_the_same(self):
        for text in ("no json", "[1]", '{"buffers": [{"uri": "gone.bin"}, {"uri": "data:x"}]}'):
            self.assertEqual(len(content_hash(self.file("b.gltf", text))), 16)


if __name__ == "__main__":
    unittest.main()
