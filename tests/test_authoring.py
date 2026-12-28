"""The world authoring tools (world/fw_world/authoring): import normalisation, per-backend exports, asset.yaml v2,
kit presets, Poly Haven parsing, templates, and the fw-sim CLI over worldc (when node and the bundle are there).

Needs the authoring extra (trimesh, usd-core, pillow, matplotlib): skipped without it."""

from __future__ import annotations

import contextlib
import functools
import http.server
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock
import zipfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

HAS_AUTHORING = all(importlib.util.find_spec(m) for m in ("trimesh", "pxr", "PIL", "matplotlib", "numpy", "yaml"))
HAS_MUJOCO = importlib.util.find_spec("mujoco") is not None
HAS_MCP = importlib.util.find_spec("mcp") is not None
WORLDC = ROOT / "world" / "fw_world" / "authoring" / "worldc.cjs"
HAS_WORLDC = WORLDC.exists() and shutil.which("node") is not None
FIXTURES = ROOT / "tests" / "fixtures" / "assets"

if HAS_MUJOCO:
    from fw_world.backends.base import configure_headless_gl

    configure_headless_gl("MUJOCO_GL")  # mujoco takes its OpenGL from it when it is first imported, here or elsewhere
if HAS_AUTHORING:
    import numpy as np
    import trimesh
    from PIL import Image

    from fw_world.authoring import (
        cli,
        export,
        importer,
        manifest,
        packs,
        polyhaven,
        preview,
        solids,
        templates,
        world_tools,
    )
    from fw_world.authoring.mesh import (
        Mesh,
        ground_surface,
        normalise,
        parse_scale_to,
        quantise_colors,
        srgb_to_linear,
        top_surface,
    )
    from fw_world.authoring.model import load


def door_glb(path: Path) -> None:
    """A Y-up glTF "door": 1 wide (x), 2 tall (y), 0.1 deep (z), a red knob on its +z side (glTF's front)."""

    def linear(*rgb: int) -> np.ndarray:  # as a glTF has its colours; trimesh writes what it is given
        return np.append(srgb_to_linear(np.array(rgb) / 255) * 255, 255).round().astype(np.uint8)

    door = trimesh.creation.box(extents=[1, 2, 0.1])
    door.visual.face_colors = linear(120, 80, 40)
    knob = trimesh.creation.box(extents=[0.1, 0.1, 0.1])
    knob.apply_translation([0.35, 0, 0.1])
    knob.visual.face_colors = linear(220, 20, 20)
    trimesh.Scene([door, knob]).export(str(path))


@contextlib.contextmanager
def serve(folder: Path):
    """The folder over HTTP; gives its URL."""
    folder.mkdir()

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_: Any) -> None:
            pass

    handler = functools.partial(Quiet, directory=str(folder))
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_address[1]}"
        finally:
            server.shutdown()


def polyhaven_chair(api: Path, url: str) -> dict[str, Any]:
    """What api.polyhaven.com answers about one chair, 0.5 x 0.25 x 1 as it stands, into the folder served at `url`.
    Returns its files' answer."""
    box = trimesh.creation.box(extents=[0.5, 1.0, 0.25])
    for name, data in trimesh.Scene([box]).export(file_type="gltf").items():
        (api / ("chair.gltf" if name.endswith(".gltf") else name)).write_bytes(data)
    parts = {f.name: {"url": f"{url}/{f.name}"} for f in api.iterdir() if f.suffix == ".bin"}
    assert parts
    info = {"name": "Old Chair", "categories": ["seating"], "tags": ["wood"], "authors": {"Jo": "All"}}
    files = {"gltf": {"1k": {"gltf": {"url": f"{url}/chair.gltf", "include": parts}}}}
    for path, doc in (("info", info), ("files", files)):
        (api / path).mkdir()
        (api / path / "chair").write_text(json.dumps(doc))
    (api / "assets").write_text(json.dumps({"chair": info}))
    return files


def knob_dir(mesh: Mesh) -> np.ndarray:
    """Where the red faces are, from the centre: the knob shows which way the door's front went."""
    red = mesh.face_rgb[:, 0] > 0.8
    return mesh.verts[mesh.faces[red]].reshape(-1, 3).mean(axis=0)


@unittest.skipUnless(HAS_AUTHORING, "needs trimesh, usd-core, pillow, matplotlib")
class NormaliseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.glb = self.tmp / "door.glb"
        door_glb(self.glb)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def test_a_file_with_no_triangles_says_so(self):
        # a point cloud: trimesh.load gave it as it is, with no scene graph, and loading it failed on .graph
        ply = self.tmp / "points.ply"
        trimesh.PointCloud([[0, 0, 0], [1, 0, 0], [0, 1, 0]]).export(str(ply))
        with self.assertRaisesRegex(ValueError, "no triangles"):
            load(ply)

    def test_glb_is_y_up_in_metres(self):
        m, info = load(self.glb)
        self.assertEqual((info.up, info.meters_per_unit), ("Y", 1.0))
        n, _ = normalise(m, up="Y")
        np.testing.assert_allclose(n.size, [1.0, 0.2, 2.0], atol=1e-6)  # 2 m tall in z now
        self.assertAlmostEqual(float(n.lo[2]), 0.0)  # base at z = 0
        np.testing.assert_allclose((n.lo[:2] + n.hi[:2]) / 2, [0, 0], atol=1e-9)  # centred
        self.assertLess(knob_dir(n)[1], -0.05)  # glTF's +z front is now -y

    def test_colours_of_a_glb_are_linear_but_for_its_pictures(self):
        from PIL import Image
        from trimesh.visual.material import PBRMaterial
        from trimesh.visual.texture import TextureVisuals

        box, uv = trimesh.creation.box(), np.full((8, 2), 0.5)
        picture = Image.new("RGB", (2, 2), (200, 100, 50))
        half = [55, 55, 55, 255]  # a linear 0.216, which is sRGB 0.5
        for material, expected in (
            (PBRMaterial(baseColorFactor=half), [0.5, 0.5, 0.5]),
            (PBRMaterial(baseColorTexture=picture), [200 / 255, 100 / 255, 50 / 255]),
            (PBRMaterial(baseColorTexture=picture, baseColorFactor=half), [100 / 255, 50 / 255, 25 / 255]),
        ):
            box.visual = TextureVisuals(uv=uv, material=material)
            box.export(str(self.glb))
            np.testing.assert_allclose(load(self.glb)[0].face_rgb, [expected] * 12, atol=0.01)

    def test_scale_to_height_and_front(self):
        m, _ = load(self.glb)
        n, f = normalise(m, up="Y", scale_to=parse_scale_to("height=2.1"))
        self.assertAlmostEqual(float(n.size[2]), 2.1, places=6)
        self.assertAlmostEqual(f, 1.05, places=6)
        # declaring its front is +X turns +X to -Y: the knob (truly at -Y) goes to -X
        n2, _ = normalise(m, up="Y", front="+X")
        self.assertLess(knob_dir(n2)[0], -0.05)
        n3, _ = normalise(m, up="Y", front="+Y")
        self.assertGreater(knob_dir(n3)[1], 0.05)

    def test_scale_to_rejects_nonsense(self):
        with self.assertRaises(ValueError):
            parse_scale_to("tall=2")
        with self.assertRaises(ValueError):
            parse_scale_to("height=-1")

    def test_quantise_keeps_most_used(self):
        rgb = np.array([[1, 0, 0]] * 10 + [[0.98, 0.01, 0]] * 2 + [[0, 0, 1]] * 5, dtype=float)
        pal, idx = quantise_colors(rgb, 2)
        self.assertEqual(len(pal), 2)
        self.assertEqual(len(set(idx[:12].tolist())), 1)  # the near-red joins red

    def test_surfaces(self):
        # a "road": a 0.08 slab of asphalt with 0.16 kerbs along its edges
        slab = trimesh.creation.box(extents=[8, 8, 0.08])
        slab.apply_translation([0, 0, 0.04])
        kerb = trimesh.creation.box(extents=[8, 0.5, 0.16])
        kerb.apply_translation([0, 3.75, 0.08])
        tm = trimesh.util.concatenate([slab, kerb])
        mesh = Mesh(np.asarray(tm.vertices), np.asarray(tm.faces), np.ones((len(tm.faces), 3)) * 0.5)
        self.assertAlmostEqual(ground_surface(mesh), 0.08, places=3)
        self.assertAlmostEqual(top_surface(mesh), 0.08, places=3)  # the kerb is under a quarter of the footprint


@unittest.skipUnless(HAS_AUTHORING, "needs trimesh, usd-core, pillow, matplotlib")
class ImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.glb = self.tmp / "door.glb"
        door_glb(self.glb)
        self.lib = self.tmp / "world" / "libraries" / "props"

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def test_import_writes_every_backend(self):
        r = importer.import_asset(
            self.glb, importer.ImportOptions(library_dir=self.lib, scale_to="height=2.1", category="structure")
        )
        self.assertEqual(r["ref"], "props/door")
        self.assertEqual(r["bbox"], [1.05, 0.21, 2.1])
        d = Path(r["dir"])
        for f in (
            "asset.yaml",
            "model.usdc",
            "model.glb",
            "mujoco/model.xml",
            "thumbnail.png",
            "views.png",
            "src/door.glb",
        ):
            self.assertTrue((d / f).exists(), f)
        raw = manifest.read_yaml(d / "asset.yaml")
        self.assertEqual(raw["fw_asset"], 2)
        self.assertEqual(manifest.check_asset(raw, "door"), [])
        self.assertEqual(raw["import"]["src_up"], "Y")
        # the USD: Z up, metres, a material per colour
        from pxr import Usd, UsdGeom

        st = Usd.Stage.Open(str(d / "model.usdc"))
        self.assertEqual(UsdGeom.GetStageUpAxis(st), UsdGeom.Tokens.z)
        self.assertEqual(UsdGeom.GetStageMetersPerUnit(st), 1.0)
        subsets = UsdGeom.Subset.GetAllGeomSubsets(UsdGeom.Imageable(st.GetPrimAtPath("/Asset/mesh")))
        self.assertEqual(len(subsets), 2)
        # reading it back gives the same size and colours
        m, _ = load(d / "model.usdc")
        np.testing.assert_allclose(m.size, [1.05, 0.21, 2.1], atol=1e-4)
        self.assertLess(knob_dir(m)[1], -0.05)
        # the glTF is standard: Y up again
        g, ginfo = load(d / "model.glb")
        self.assertEqual(ginfo.up, "Y")
        np.testing.assert_allclose(g.size, [1.05, 2.1, 0.21], atol=1e-4)
        # and so are its colours, which are linear there: any viewer shows it as the USD is shown
        np.testing.assert_allclose(g.face_rgb, m.face_rgb, atol=0.02)  # the USD has them in steps
        raw = trimesh.load_scene(str(d / "model.glb")).to_geometry().visual.face_colors[:, :3] / 255
        np.testing.assert_allclose(raw, srgb_to_linear(g.face_rgb), atol=1e-6)

    def test_reimport_changes_front_from_the_source(self):
        r = importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib))
        r2 = importer.reimport(r["dir"], front="+X")
        self.assertEqual(r2["bbox"], [0.2, 1.0, 2.0])
        self.assertEqual(manifest.read_yaml(Path(r["dir"]) / "asset.yaml")["import"]["front"], "+X")
        self.assertTrue((Path(r["dir"]) / "src" / "door.glb").exists())

    def test_reimport_keeps_what_was_said_of_the_asset(self):
        said = {
            "name": "Barn Door",
            "category": "structure",
            "tags": ["old", "red"],
            "placement": "wall",
            "collision": "convex_hull",
            "static": False,
            "mass": 12.5,
            "surface_height": 1.25,
            "layer": 2,
            "license": "CC0-1.0",
            "source": {"url": "https://x/door", "author": "A"},
        }
        r = importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib, scale_to="height=1", **said))
        yaml = Path(r["dir"]) / "asset.yaml"
        by_hand = {"clearance": {"front": 0.6}, "note": "from the old barn"}  # an import knows nothing of these
        manifest.write_asset(yaml.parent, {**manifest.read_yaml(yaml), **by_hand})
        said |= by_hand
        before = manifest.read_yaml(yaml)
        self.assertEqual({k: before[k] for k in said}, said)
        importer.reimport(r["dir"])
        self.assertEqual(manifest.read_yaml(yaml), before)
        # a factor takes the place of the size it was brought to, and the size the factor's
        self.assertEqual(importer.reimport(r["dir"], scale=0.25)["bbox"][2], 0.5)
        self.assertEqual(importer.reimport(r["dir"], scale_to={"height": 3.0})["bbox"][2], 3.0)
        after = manifest.read_yaml(yaml)
        self.assertEqual({k: after[k] for k in said}, said)
        self.assertNotIn("scale", after["import"])

    def test_ground_placement_records_its_surface(self):
        r = importer.import_asset(
            self.glb, importer.ImportOptions(library_dir=self.lib, asset_id="mat", placement="ground", scale_to="max=1")
        )
        raw = manifest.read_yaml(Path(r["dir"]) / "asset.yaml")
        self.assertEqual(raw["collision"], "none")
        self.assertEqual(raw["layer"], 1)
        self.assertIn("surface_height", raw)

    def test_one_that_fails_or_is_broken_off_leaves_what_there_was(self):
        made = Path(importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib))["dir"])

        def there() -> dict[str, bytes]:
            return {str(it.relative_to(made)): it.read_bytes() if it.is_file() else b"" for it in made.rglob("*")}

        before = there()
        full = OSError("no space left on device")
        ends = (
            (importer.copies, "copy", full),
            (export, "write_mjcf", full),
            (preview, "side_views", KeyboardInterrupt()),
        )
        for module, name, error in ends:
            with self.subTest(name), unittest.mock.patch.object(module, name, side_effect=error):
                with self.assertRaises(type(error)):
                    importer.reimport(made, front="+X")
                self.assertEqual(there(), before)
                with self.assertRaises(type(error)):
                    importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib, asset_id="another"))
                self.assertEqual([it.name for it in made.parent.iterdir()], [made.name], "one that is new is not there")
        (made / ".new-1" / "src").mkdir(parents=True)  # as one that was killed leaves it
        importer.reimport(made)
        self.assertEqual(set(there()), set(before))

    def test_refuses_to_overwrite(self):
        importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib))
        with self.assertRaises(FileExistsError):
            importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib))

    @unittest.skipUnless(HAS_MUJOCO, "needs mujoco")
    def test_mjcf_compiles_with_a_geom_per_colour(self):
        import mujoco

        r = importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib))
        m = mujoco.MjModel.from_xml_path(str(Path(r["dir"]) / "mujoco" / "model.xml"))
        visual = [i for i in range(m.ngeom) if m.geom_contype[i] == 0]
        self.assertEqual(len(visual), 2)
        self.assertEqual(m.ngeom, 3)  # and its collision box

    @unittest.skipUnless(HAS_MUJOCO, "needs mujoco")
    def test_mjcf_has_every_colour_that_is_to_be_seen(self):
        """On a lone triangle too, of which MuJoCo makes no mesh as it is, but not one on what has no area."""
        import mujoco

        box, n = trimesh.creation.box(extents=[1, 1, 1]), 8
        line, speck = [[0, 0, 0], [1, 1, 1], [2, 2, 2]], [[90, 0, 0], [90.000001, 0, 0], [90, 0.000001, 0]]
        verts = np.vstack([box.vertices, line, speck])  # the speck: as large as a file's numbers for it are exact
        faces = np.vstack([box.faces, [[n, n + 1, n + 2], [n + 3, n + 4, n + 5], [0, 0, 1]]])
        white, red, green, blue, black = [1, 1, 1], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, 0]
        rgb = np.array([red, *[white] * (len(box.faces) - 1), green, blue, black], dtype=float)
        out, mesh = self.tmp / "m", Mesh(verts, faces, rgb)
        export.write_mjcf(out, mesh, name="b", solids=solids.of_meshes([mesh], "box"))
        m = mujoco.MjModel.from_xml_path(str(out / "model.xml"))
        self.assertEqual(sorted(m.geom_rgba[m.geom_contype == 0, :3].tolist()), [red, white])

    def test_upgrade_rebuilds_a_v1_asset(self):
        lib = self.tmp / "old"
        shutil.copytree(FIXTURES / "libraries" / "fixlib", lib)
        res = importer.upgrade(lib)
        refs = {r["ref"]: r for r in res["upgraded"]}
        self.assertIn("old/crate", refs)  # the v1 one
        self.assertEqual(manifest.read_yaml(lib / "assets" / "crate" / "asset.yaml")["fw_asset"], 2)
        self.assertEqual({s["asset"] for s in res["skipped"]}, {"desk", "road"})  # v2 already

    def test_upgrade_rebuilds_all_that_can_be_when_told_to(self):
        for name in ("a", "b", "c"):
            importer.import_asset(self.glb, importer.ImportOptions(library_dir=self.lib, asset_id=name))
        assets = self.lib / "assets"
        shutil.rmtree(assets / "a" / "src")  # it cannot be: the ones after it are, for all that
        for name in ("a", "b", "c"):
            (assets / name / "thumbnail.png").write_bytes(b"old")
        self.assertEqual(len(importer.upgrade(self.lib)["skipped"]), 3)
        res = importer.upgrade(self.lib, overwrite=True)
        self.assertEqual([r["ref"].split("/")[1] for r in res["upgraded"]], ["b", "c"])
        self.assertEqual((res["skipped"], [one["asset"] for one in res["failed"]]), ([], ["a"]))
        self.assertRegex(res["failed"][0]["why"], "is not there: src/door.glb")
        rebuilt = [(assets / name / "thumbnail.png").read_bytes() != b"old" for name in ("a", "b", "c")]
        self.assertEqual(rebuilt, [False, True, True])

    def test_upgrade_leaves_alone_models_that_no_import_made(self):
        lib = self.tmp / "own"
        shutil.copytree(FIXTURES / "libraries" / "fixlib", lib)
        before = {
            f: f.read_bytes() for name in ("desk", "road") for f in (lib / "assets" / name).rglob("*") if f.is_file()
        }
        res = importer.upgrade(lib, overwrite=True)
        self.assertEqual(([r["ref"] for r in res["upgraded"]], res["failed"]), (["own/crate"], []))
        self.assertEqual({one["asset"] for one in res["skipped"]}, {"desk", "road"})
        self.assertEqual({f: f.read_bytes() for f in before}, before)

    def test_upgrade_with_a_presets_rules(self):
        """They say what an asset is for; where its front is, and what it says of itself, is the asset's own."""
        lib = self.tmp / "old"
        shutil.copytree(FIXTURES / "libraries" / "fixlib", lib)
        rules = {
            "license": "CC0-1.0",
            "defaults": {"category": "props"},
            "rules": [{"match": "crate", "placement": "on_top", "layer": 3, "front": "+X"}],
        }
        before = manifest.read_yaml(lib / "assets" / "crate" / "asset.yaml")
        self.assertEqual([r["ref"] for r in importer.upgrade(lib, rules=rules)["upgraded"]], ["old/crate"])
        after = manifest.read_yaml(lib / "assets" / "crate" / "asset.yaml")
        self.assertEqual((after["placement"], after["layer"], after["license"]), ("on_top", 3, "CC0-1.0"))
        self.assertEqual(after["import"]["front"], before.get("front", "-Y"))


@unittest.skipUnless(HAS_AUTHORING and HAS_WORLDC, "needs the authoring extra, node, and worldc.cjs (npm run build)")
class MadeOfPartsTest(unittest.TestCase):
    """Assets that are made of others (object in asset.yaml): their pictures, and those that they are made of."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.root = self.tmp / "global"
        shutil.copytree(FIXTURES / "libraries", self.root)
        self.world = self.tmp / "w" / "world.yaml"
        self.own = self.tmp / "w" / "libraries" / "mine"
        self.own.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def red(self, picture: str) -> int:
        """How many points of a picture are red, as the door of the cabinet is that nothing else says a colour for."""
        rgb = np.asarray(Image.open(picture).convert("RGB")).astype(int)
        return int(((rgb[..., 0] > 100) & (rgb[..., 1] < 90) & (rgb[..., 2] < 90)).sum())

    def test_its_pictures_show_it_as_a_world_has_it(self):
        cabinet = self.root / "madelib" / "assets" / "cabinet"
        self.assertFalse((cabinet / "thumbnail.png").exists())
        drawn = world_tools.draw_asset(cabinet)
        self.assertEqual((drawn["ref"], drawn["bbox"], drawn["warnings"]), ("madelib/cabinet", [0.6, 0.44, 0.8], []))
        self.assertEqual(Path(drawn["thumbnail"]), cabinet / "thumbnail.png")
        self.assertGreater(self.red(drawn["thumbnail"]), 5000)  # its door, whose model has no colour of its own
        with self.assertRaisesRegex(RuntimeError, "madelib/nothing.* not found"):
            world_tools.draw_asset(cabinet.parent / "nothing")

    def test_things_of_a_world_are_saved_with_their_pictures_and_rebuilt_where_they_stand(self):
        chair = self.tmp / "chair.glb"
        chair_glb(chair)
        importer.import_asset(chair, importer.ImportOptions(library_dir=self.root / "kit", front="+X"))
        self.world.write_text(
            "fw_world: 1\nobjects:\n  cab: { asset: madelib/cabinet, position: [1, 0] }\n"
            "  chair: { asset: kit/chair, position: [0, -1], parent: cab }\n"
            "views:\n  eye: { parent: cab, position: [0, -3, 1], look_at: [0, 0, 1] }\n"
        )
        before = self.world.read_text()
        saved = world_tools.save_asset(
            self.world, ["cab"], self.own, "corner", assets_root=str(self.root), category="furniture", name=None
        )
        self.assertEqual((saved["ref"], self.world.read_text()), ("mine/corner", before))
        self.assertEqual(saved["warnings"], ["eye is not in it: a view can be no part of an asset"])
        d = self.own / "assets" / "corner"
        raw = manifest.read_yaml(d / "asset.yaml")
        self.assertEqual((raw["name"], raw["category"], manifest.check_asset(raw, "")), ("Corner", "furniture", []))
        self.assertGreater(self.red(saved["thumbnail"]), 300)
        size = saved["bbox"]
        with self.assertRaisesRegex(RuntimeError, "there is an asset mine/corner already"):
            world_tools.save_asset(self.world, ["cab"], self.own, "corner", assets_root=str(self.root))

        # its chair was imported, and is again; its door is a model of somebody's own, which stays as it is
        old = d / "parts" / "chair" / "model.usdc"
        for f in (old, d / "thumbnail.png", d / "parts" / "chair" / "thumbnail.png"):
            f.write_bytes(b"old")
        res = importer.upgrade(self.own, overwrite=True)
        self.assertEqual([r["ref"] for r in res["upgraded"]], ["mine/corner/parts/chair", "mine/corner"])
        self.assertEqual([r["asset"] for r in res["skipped"]], ["corner/parts/door", "corner/parts/frame"])
        self.assertEqual((res["failed"], res["upgraded"][1]["bbox"]), ([], size))
        self.assertNotIn(b"old", [f.read_bytes() for f in (old, d / "thumbnail.png")])
        self.assertEqual(sorted(f.name for f in (self.own / "assets").iterdir()), ["corner"])


def nearest_one_by_one(faces: np.ndarray, width: int, height: int) -> tuple[np.ndarray, np.ndarray]:
    """What preview.nearest finds, each face looked at by itself; and where that is certain: at no edge of any."""
    y, x = np.mgrid[0:height, 0:width] + 0.5
    seen, near = np.full((height, width), -1), np.full((height, width), -np.inf)
    certain = np.ones((height, width), bool)
    for i, ((ax, ay, az), (bx, by, bz), (cx, cy, cz)) in enumerate(faces):
        area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
        u = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area
        v = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area
        inside = np.minimum(np.minimum(u, v), 1 - u - v)
        z = az + u * (bz - az) + v * (cz - az)
        certain &= np.abs(inside) > 1e-7
        front = (inside >= 0) & (z >= near)
        seen[front], near[front] = i, z[front]
    return seen, certain


@unittest.skipUnless(HAS_AUTHORING, "needs trimesh, usd-core, pillow, matplotlib")
class PictureTest(unittest.TestCase):
    RED, BLUE = [0.9, 0.1, 0.1], [0.1, 0.1, 0.9]

    def scene(self, *boxes: tuple[list[float], list[float], list[float]]) -> preview.Scene:
        """Boxes, each its size, its middle and its colour."""
        scene = preview.Scene()
        for size, middle, color in boxes:
            box = trimesh.creation.box(extents=size)
            mesh = Mesh(np.asarray(box.vertices), np.asarray(box.faces), np.tile(color, (len(box.faces), 1)))
            scene.add(mesh, np.eye(3), np.array(middle))
        return scene

    def share(self, picture: Path, color: list[float]) -> float:
        """How much of a picture is of a colour, in whatever light."""
        rgb = np.asarray(Image.open(picture).convert("RGB")) / 255.0
        main, *others = np.argsort(color)[::-1]
        return float((rgb[..., main] > 2 * rgb[..., others].max(axis=-1)).mean())

    def test_at_each_point_the_nearest_face_is_seen(self):
        rng = np.random.default_rng(0)
        points = 0
        for at_once in (1, 100, 1 << 20) * 100:  # face by face, a few together, all of them
            width, height, count = rng.integers(1, 40), rng.integers(1, 40), rng.integers(0, 12)
            faces = rng.uniform(-0.3, 1.3, (count, 3, 3)) * [width, height, 1]
            expected, certain = nearest_one_by_one(faces, width, height)
            with unittest.mock.patch.object(preview, "_AT_ONCE", at_once):
                np.testing.assert_array_equal(
                    np.where(certain, preview.nearest(faces, width, height), expected), expected
                )
            points += int((certain & (expected >= 0)).sum())
        self.assertGreater(points, 10_000)

    def test_faces_that_share_an_edge_leave_no_gap(self):
        points = np.array([[5.0, 5.0, 0.0], [10, 0, 0], [10, 10, 0], [0, 10, 0], [0, 0, 0]])
        fan = points[[[0, 1, 2], [0, 3, 2], [4, 0, 3], [1, 0, 4]]]
        self.assertTrue((preview.nearest(fan, 10, 10) >= 0).all())

    def test_what_is_behind_is_hidden_however_large_it_or_what_hides_it_is(self):
        """A large face's middle says nothing of how near the rest of it is."""
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "world.png"
            floor = ([8.0, 6.0, 0.02], [0.0, 0.0, 0.0], self.BLUE)
            preview.draw(self.scene(floor, ([1, 1, 1], [-3, 2, 0.5], self.RED)), out, azimuth=-60, elevation=35)
            self.assertGreater(self.share(out, self.RED), 0.01)  # it stands on the far side of the floor
            wall = ([10.0, 0.1, 3.0], [0.0, 0.0, 1.5], self.BLUE)
            for y, seen in ((0.6, False), (-0.6, True)):
                preview.draw(self.scene(wall, ([1, 1, 1], [3, y, 0.5], self.RED)), out, azimuth=-60, elevation=0)
                self.assertEqual(self.share(out, self.RED) > 0, seen)
            preview.draw(self.scene(floor), out, extent=(1.0, 2.0, 1.0, 2.0), grid=False)
            self.assertGreater(self.share(out, self.BLUE), 0.7)  # a part of it fills the picture

    def test_what_is_small_fills_a_picture_as_well(self):
        """Such as a screw, or a chair whose file says the wrong unit: its front is to be seen."""
        with tempfile.TemporaryDirectory() as tmp:
            shares = []
            for size in (0.02, 1.0, 50.0):
                box = trimesh.creation.box(extents=[size] * 3)
                mesh = Mesh(np.asarray(box.vertices), np.asarray(box.faces), np.tile(self.RED, (len(box.faces), 1)))
                preview.side_views(Path(tmp) / "views.png", mesh)
                shares.append(self.share(Path(tmp) / "views.png", self.RED))
            self.assertGreater(min(shares), 0.3)
            self.assertLess(max(shares) - min(shares), 0.05, "but for the numbers beside it")

    def test_a_worlds_colour_is_for_what_a_models_file_gives_none(self):
        """As in the simulators."""
        with tempfile.TemporaryDirectory() as tmp:
            red, plain = (trimesh.creation.box(extents=[1, 1, 1]) for _ in range(2))
            red.visual.face_colors = [255, 0, 0, 255]
            scene = trimesh.Scene([red, plain.apply_translation([2, 0, 0])])
            scene.export(str(Path(tmp) / "both.glb"))
            for name, colors in (("both.glb", {(1, 0, 0), (0, 0, 1)}), ("plain.stl", {(0, 0, 1)})):
                if name == "plain.stl":
                    plain.export(str(Path(tmp) / name))
                model = {"file": str(Path(tmp) / name), "position": [0, 0, 0], "color": [0, 0, 1, 0.5]}
                drawn, problems = preview.world_scene(
                    {"objects": {"it": {"group": {"part": model}, "position": [1, 0, 0]}}}
                )
                self.assertEqual(problems, [])
                self.assertEqual({tuple(rgb) for rgb in drawn.mesh().face_rgb.round(3).tolist()}, colors)

    def test_a_thumbnail_is_see_through_around_the_model_and_shows_it_whole(self):
        with tempfile.TemporaryDirectory() as tmp:
            for size in (0.01, 30.0):
                box = trimesh.creation.box(extents=[size, size, 3 * size])
                mesh = Mesh(np.asarray(box.vertices), np.asarray(box.faces), np.tile(self.RED, (len(box.faces), 1)))
                preview.thumbnail(Path(tmp) / "thumbnail.png", mesh)
                alpha = np.asarray(Image.open(Path(tmp) / "thumbnail.png"))[..., 3]
                self.assertEqual(alpha.shape, (256, 256))
                rows, columns = np.nonzero(alpha)
                top, bottom, left, right = rows.min(), 255 - rows.max(), columns.min(), 255 - columns.max()
                self.assertTrue(5 <= top <= 15 and 5 <= bottom <= 15, (top, bottom))
                self.assertTrue(abs(left - right) <= 1 and left > 40, (left, right))
                self.assertEqual(alpha[128, 128], 255)


@unittest.skipUnless(HAS_AUTHORING, "needs trimesh, usd-core, pillow, matplotlib")
class ManifestTest(unittest.TestCase):
    def test_shared_fixtures(self):
        """The same answers as extension/test/assets.test.ts on tests/fixtures/assets."""
        expected = json.loads((FIXTURES / "expected.json").read_text())
        for ref, exp in expected.items():
            raw = manifest.read_yaml(FIXTURES / "libraries" / "fixlib" / "assets" / ref.split("/")[1] / "asset.yaml")
            self.assertEqual(manifest.check_asset(raw, ref), [], ref)
            models = manifest.models_of(raw)
            self.assertEqual(models, exp["models"], ref)
            self.assertEqual(raw.get("fw_asset", 1), exp["version"], ref)
            self.assertEqual(manifest.model_for(models, "isaac"), exp["isaac"], ref)
            self.assertEqual(manifest.model_for(models, "mujoco"), exp["mujoco"], ref)
            self.assertEqual(raw.get("placement", "floor"), exp["placement"], ref)

    def test_the_json_schema_takes_every_asset_there_is(self):
        """What `fw-sim spec asset` tells a model."""
        import jsonschema
        import yaml

        def checker(name: str) -> jsonschema.Draft202012Validator:
            schema = json.loads((ROOT / "spec" / name).read_text())
            jsonschema.Draft202012Validator.check_schema(schema)
            return jsonschema.Draft202012Validator(schema)

        check, world = checker("asset.schema.json"), checker("world.schema.json")
        files = [f for d in (FIXTURES / "libraries", templates.TEMPLATES) for f in d.rglob("asset.yaml")]
        self.assertGreater(len(files), 20)
        text = (ROOT / "spec" / "asset-library.md").read_text()
        blocks = [yaml.safe_load(it) for it in re.findall(r"^```yaml\n(.*?)^```", text, re.DOTALL | re.MULTILINE)]
        examples = [d for d in blocks if "fw_asset_lib" not in d]
        self.assertEqual(
            [[key for key in ("model", "object") if key in d] for d in examples], [["model"], ["object"], ["model"]]
        )
        for f, asset in [*((f, manifest.read_yaml(f)) for f in files), *(("asset-library.md", d) for d in examples)]:
            self.assertEqual([e.message for e in check.iter_errors(asset)], [], f)
            if "object" in asset:  # as an object of a world, where references are complete
                whole = json.loads(re.sub(r'"\.+/', '"lib/it/', json.dumps(asset["object"])))
                found = world.iter_errors({"fw_world": 1, "objects": {"it": whole}})
                self.assertEqual([e.message for e in found], [], f)
        for wrong in ({"name": "a"}, {"object": {"group": {}, "position": [0, 0]}}, {"object": {"file": "x.obj"}}):
            self.assertFalse(check.is_valid(wrong), wrong)

    def test_check_asset_names_the_problem(self):
        errs = manifest.check_asset({"model": {"unreal": "x"}, "front": "up", "layer": 12}, "a")
        self.assertEqual(len(errs), 3)
        for f in (FIXTURES / "libraries" / "madelib").rglob("asset.yaml"):  # a model, or made of others
            self.assertEqual(manifest.check_asset(manifest.read_yaml(f), f.parent.name), [])

    def test_a_library_is_called_by_its_folder_where_a_reference_can_begin_with_that(self):
        with tempfile.TemporaryDirectory() as tmp:
            by_hand = Path(tmp) / "My Kit (old)"
            by_hand.mkdir()
            self.assertEqual(
                [manifest.library_name(Path(tmp) / n) for n in ("kit-2", "Kit-2", by_hand.name)],
                ["kit-2", "kit-2", "my_kit_old"],
            )
            (by_hand / "library.yaml").write_text("name: kit\n")
            self.assertEqual(manifest.library_name(by_hand), "kit")


@unittest.skipUnless(HAS_AUTHORING, "needs trimesh, usd-core, pillow, matplotlib")
class SourcesTest(unittest.TestCase):
    def test_preset_rules(self):
        p = packs.get_preset("kenney-furniture")
        self.assertEqual(packs.settings_for(p, "rugRounded")["placement"], "ground")
        self.assertEqual(packs.settings_for(p, "desk").get("surface_height"), "auto")
        self.assertIsNone(packs.settings_for(p, "desk_chair").get("surface_height"))
        self.assertEqual(packs.settings_for(p, "floor_lamp")["category"], "furniture")
        self.assertEqual(packs.settings_for(p, "wall")["placement"], "wall")
        self.assertNotEqual(packs.settings_for(p, "wall_lamp")["category"], "structure")
        roads = packs.get_preset("kenney-city-roads")
        self.assertEqual(packs.settings_for(roads, "road-straight")["layer"], 2)
        self.assertNotEqual(packs.settings_for(roads, "bridge-pillar").get("placement"), "ground")
        self.assertNotEqual(packs.settings_for(roads, "bridge-pillar").get("collision"), "none")
        sub = packs.get_preset("kenney-city-suburban")
        self.assertNotEqual(packs.settings_for(sub, "fence-low").get("placement"), "ground")
        self.assertNotEqual(packs.settings_for(sub, "fence-low").get("collision"), "none")
        nature = packs.get_preset("kenney-nature")
        self.assertNotEqual(packs.settings_for(nature, "cliff_block").get("placement"), "ground")
        self.assertNotEqual(packs.settings_for(nature, "cliff_block").get("collision"), "none")

    def test_import_pack_from_a_folder(self):
        tmp = Path(tempfile.mkdtemp())
        try:
            kit = tmp / "kit" / "Models" / "GLB format"
            kit.mkdir(parents=True)
            door_glb(kit / "doorway.glb")
            door_glb(kit / "rugSquare.glb")
            res = packs.import_pack(tmp / "kit", preset="kenney-furniture", library_dir=tmp / "libs" / "kf")
            got = {r["ref"]: r for r in res["imported"]}
            self.assertEqual(set(got), {"kf/doorway", "kf/rugsquare"})
            self.assertAlmostEqual(got["kf/doorway"]["bbox"][2], 4.2, places=3)  # 2 units x 2.1
            self.assertEqual(got["kf/rugsquare"]["placement"], "ground")
            self.assertTrue((tmp / "libs" / "kf" / "LICENSE.txt").exists())
        finally:
            shutil.rmtree(tmp)

    def test_a_file_that_is_no_model_does_not_stop_the_kit(self):
        with tempfile.TemporaryDirectory() as tmp:
            kit = Path(tmp) / "kit"
            kit.mkdir()
            door_glb(kit / "door.glb")
            (kit / "broken.glb").write_bytes(b"no model")
            lib = Path(tmp) / "kf"
            res = packs.import_pack(kit, preset="kenney-furniture", library_dir=lib)
            self.assertEqual([r["ref"] for r in res["imported"]], ["kf/door"])
            self.assertEqual([s["file"] for s in res["skipped"]], ["broken.glb"])
            again = packs.import_pack(kit, preset="kenney-furniture", library_dir=lib, only="door*")
            self.assertEqual((again["imported"], again["skipped"][0]["why"]), ([], "exists (--overwrite)"))
            again = packs.import_pack(kit, preset="kenney-furniture", library_dir=lib, only="door*", overwrite=True)
            self.assertEqual(len(again["imported"]), 1)
            with self.assertRaisesRegex(ValueError, "no files match .* and sofa"):
                packs.import_pack(kit, preset="kenney-furniture", library_dir=lib, only="sofa*")

    def test_a_kit_as_a_zip_and_one_that_writes_elsewhere(self):
        with tempfile.TemporaryDirectory() as tmp:
            door_glb(Path(tmp) / "door.glb")
            good, bad = Path(tmp) / "kit.zip", Path(tmp) / "bad.zip"
            for archive, name in ((good, "Models/door.glb"), (bad, "../door.glb")):
                with zipfile.ZipFile(archive, "w") as z:
                    z.write(Path(tmp) / "door.glb", name)
            lib = Path(tmp) / "libs" / "kf"
            res = packs.import_pack(good, preset="kenney-furniture", library_dir=lib)
            self.assertEqual([r["ref"] for r in res["imported"]], ["kf/door"])
            with self.assertRaisesRegex(ValueError, "unsafe archive entry"):
                packs.import_pack(bad, preset="kenney-furniture", library_dir=lib)

    def test_polyhaven_fetch(self):
        """From a server here that answers as api.polyhaven.com does."""
        with tempfile.TemporaryDirectory() as tmp, serve(Path(tmp) / "api") as url:
            api = Path(tmp) / "api"
            files = polyhaven_chair(api, url)
            options = importer.ImportOptions(library_dir=Path(tmp) / "ph", unit=2.0, front="+X")
            with unittest.mock.patch.object(polyhaven, "API", url):
                r = polyhaven.fetch("polyhaven:chair", options)
                self.assertEqual((r["ref"], r["bbox"]), ("ph/chair", [0.5, 1.0, 2.0]), "in its unit, its front turned")
                says = manifest.read_yaml(Path(r["dir"]) / "asset.yaml")
                self.assertEqual((says["name"], says["category"], says["license"]), ("Old Chair", "seating", "CC0-1.0"))
                self.assertEqual(says["source"], {"url": "https://polyhaven.com/a/chair", "author": "Jo"})
                files["gltf"]["1k"]["gltf"]["include"] = {"../../evil.bin": {"url": f"{url}/info/chair"}}
                (api / "files" / "chair").write_text(json.dumps(files))
                with self.assertRaisesRegex(ValueError, "unsafe relative path"):
                    polyhaven.fetch("chair", options)

    def test_polyhaven_parsing(self):
        index = {
            "chair_a": {"name": "Wooden Chair", "categories": ["furniture"], "tags": ["seat"], "download_count": 5},
            "lamp_b": {"name": "Lamp", "categories": ["lighting"], "tags": [], "download_count": 50},
        }
        self.assertEqual([r["ref"] for r in polyhaven.search("chair", index=index)], ["polyhaven:chair_a"])
        self.assertEqual(len(polyhaven.search("", index=index)), 2)
        files = {
            "gltf": {
                "1k": {
                    "gltf": {
                        "url": "https://x/a.gltf",
                        "include": {"a.bin": {"url": "https://x/a.bin"}, "textures/t.jpg": {"url": "https://x/t.jpg"}},
                    }
                }
            }
        }
        url, inc = polyhaven.gltf_files(files)
        self.assertEqual(url, "https://x/a.gltf")
        self.assertEqual(set(inc), {"a.bin", "textures/t.jpg"})
        with self.assertRaises(ValueError):
            polyhaven.gltf_files({})


@unittest.skipUnless(HAS_AUTHORING and HAS_WORLDC, "needs the authoring extra, node, and worldc.cjs (npm run build)")
class WorldToolsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def cli(self, *args: str) -> tuple[int, dict]:
        r = subprocess.run(
            [sys.executable, "-m", "fw_world.authoring", "--json", *args],
            cwd=ROOT / "world",
            capture_output=True,
            text=True,
            check=False,
        )
        return r.returncode, json.loads(r.stdout)

    def test_templates_check_clean(self):
        for t in templates.names():
            w = self.tmp / t
            templates.new_world(w, template=t)
            code, res = self.cli("world", "check", str(w / "world.yaml"))
            self.assertEqual(code, 0, (t, res))
            self.assertEqual(res["errors"] + res["warnings"], [], t)

    def test_check_finds_a_box_in_a_wall_and_render_marks_it(self):
        w = self.tmp / "w"
        templates.new_world(w, template="empty")
        self.assertEqual(
            self.cli(
                "world",
                "set",
                str(w / "world.yaml"),
                "layout",
                "lab",
                '{"room": {"size": [6, 4], "doors": [{"wall": "s", "at": 0, "width": 1}]}}',
            )[0],
            0,
        )
        self.assertEqual(
            self.cli(
                "world",
                "set",
                str(w / "world.yaml"),
                "objects",
                "box1",
                '{"box": [1, 1, 1], "position": [2.6, 0], "static": false}',
            )[0],
            0,
        )
        code, res = self.cli("world", "check", str(w / "world.yaml"))
        self.assertEqual(code, 1)
        self.assertEqual([(e["code"], e["objects"]) for e in res["errors"]], [("inside", ["box1", "lab/wall_e"])])
        code, r = self.cli("world", "render", str(w / "world.yaml"), "--out", str(self.tmp / "top.png"))
        self.assertEqual(code, 0)
        self.assertTrue((self.tmp / "top.png").stat().st_size > 1000)
        self.assertIn("box1", r["flagged"])

    def test_set_refuses_what_checkWorld_refuses(self):
        w = self.tmp / "w"
        templates.new_world(w, template="empty")
        before = (w / "world.yaml").read_text()
        code, res = self.cli("world", "set", str(w / "world.yaml"), "objects", "bad", '{"box": [1, 1]}')
        self.assertNotEqual(code, 0)
        self.assertIn("box", res["error"])
        self.assertEqual((w / "world.yaml").read_text(), before)

    def test_asset_list_reads_the_world_libraries(self):
        w = self.tmp / "room"
        templates.new_world(w, template="room")
        code, assets = self.cli("asset", "list", "--world", str(w))
        self.assertEqual(code, 0)
        desk = next(a for a in assets if a["ref"] == "kenney_furniture/desk")
        self.assertEqual(desk["front"], "-Y")
        self.assertAlmostEqual(desk["surface_height"], desk["bbox"][2], places=2)

    @unittest.skipUnless(HAS_MUJOCO, "needs mujoco")
    def test_room_template_loads_in_mujoco(self):
        from fw_world.authoring import loadtest

        w = self.tmp / "room"
        templates.new_world(w, template="room")
        res = loadtest.run(w / "world.yaml", backend="mujoco", steps=50)
        self.assertTrue(res["loaded"], res)
        self.assertTrue(res["ok"], res)


def chair_glb(path: Path) -> None:
    """A Y-up glTF box 0.4 wide, 1.0 tall, 0.6 deep: Z up it is 0.4 x 0.6 x 1.0."""
    m = trimesh.creation.box(extents=(0.4, 1.0, 0.6))
    m.visual.face_colors = [200, 50, 50, 255]
    m.export(str(path))


@unittest.skipUnless(HAS_AUTHORING and HAS_WORLDC, "needs the authoring extra, node, and worldc.cjs (npm run build)")
class CliTest(unittest.TestCase):
    """The fw-sim commands an LLM (or the VS Code extension) runs, as they are run: a process, --json."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.glb = self.tmp / "chair.glb"
        chair_glb(self.glb)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def cli(self, *args: str) -> tuple[int, Any]:
        r = subprocess.run(
            [sys.executable, "-m", "fw_world.authoring", "--json", "--assets-root", str(self.tmp / "global"), *args],
            cwd=ROOT / "world",
            capture_output=True,
            text=True,
            check=False,
        )
        try:
            return r.returncode, json.loads(r.stdout)
        except json.JSONDecodeError:
            self.fail(f"not JSON (exit {r.returncode}): {r.stdout[-500:]} {r.stderr[-1500:]}")

    def test_inspect_guesses_and_takes_up_and_unit(self):
        code, r = self.cli("asset", "inspect", str(self.glb), "--views", str(self.tmp / "v.png"))
        self.assertEqual(code, 0)
        self.assertEqual((r["up"], r["up_from"]), ("Y", "the file"))
        self.assertEqual([round(v, 3) for v in r["size_m"]], [0.4, 0.6, 1.0])
        self.assertTrue(Path(r["views"]).stat().st_size > 1000)
        code, r = self.cli(
            "asset", "inspect", str(self.glb), "--views", str(self.tmp / "v2.png"), "--up", "Z", "--unit", "0.5"
        )
        self.assertEqual((r["up"], r["up_from"], r["unit_from"]), ("Z", "given", "given"))
        self.assertEqual([round(v, 3) for v in r["size_m"]], [0.2, 0.5, 0.3])  # as it lies, half size

    def test_a_usd_with_joints_keeps_them_and_says_which_it_cannot(self):
        from pxr import Usd, UsdGeom, UsdPhysics

        usd = self.tmp / "chest.usda"
        stage = Usd.Stage.CreateNew(str(usd))
        UsdGeom.SetStageMetersPerUnit(stage, 1.0)
        UsdGeom.SetStageUpAxis(stage, "Z")
        for name, z in (("chest", 0.5), ("lid", 1.5), ("tag", 2.5)):
            body = UsdGeom.Cube.Define(stage, f"/{name}")
            body.CreateSizeAttr(1)
            body.AddTranslateOp().Set((0, 0, z))
            UsdPhysics.RigidBodyAPI.Apply(body.GetPrim())

        def join(schema, name, first, second):
            joint = schema.Define(stage, f"/{name}")
            joint.CreateBody0Rel().SetTargets([f"/{first}"])
            joint.CreateBody1Rel().SetTargets([f"/{second}"])
            return joint

        hinge = join(UsdPhysics.RevoluteJoint, "lid_hinge", "chest", "lid")
        hinge.CreateAxisAttr("X")
        hinge.CreateLocalPos0Attr((0, 0.5, 0.5))
        hinge.CreateLocalPos1Attr((0, 0.5, -0.5))
        hinge.CreateLowerLimitAttr(-100)
        hinge.CreateUpperLimitAttr(0)
        join(UsdPhysics.SphericalJoint, "string", "lid", "tag")
        stage.Save()
        lid, lost = (
            {"name": "lid", "type": "hinge", "range": [-100, 0]},
            "string is of a kind that does not move here: a ball joint",
        )
        code, r = self.cli("asset", "inspect", str(usd), "--views", str(self.tmp / "v.png"))
        self.assertEqual((code, r["moves"], r["warnings"]), (0, [lid], [lost]))
        to = ("--world", str(self.tmp / "w"))
        code, r = self.cli("asset", "import", str(usd), *to)
        self.assertEqual((code, r["moves"], r["warnings"]), (0, [lid], [lost]), r)
        code, r = self.cli("asset", "list", *to)
        self.assertEqual([a["ref"] for a in r], ["local_assets/chest"], "its parts are no assets of their own")
        code, r = self.cli("asset", "reimport", "local_assets/chest", *to, "--no-joints")
        self.assertEqual((code, r["moves"], r["bbox"]), (0, [], [1, 1, 3]), r)
        code, r = self.cli("asset", "reimport", "local_assets/chest", *to, "--joints")
        self.assertEqual((code, r["moves"]), (0, [lid]), r)

    def test_import_then_reimport_and_views_through_the_cli(self):
        w = self.tmp / "w"
        self.assertEqual(self.cli("world", "new", str(w), "--name", "lab")[0], 0)
        self.assertRegex((w / "world.yaml").read_text(), r"(?m)^name: lab$")
        code, r = self.cli(
            "asset",
            "import",
            str(self.glb),
            "--world",
            str(w),
            "--id",
            "chair",
            "--front",
            "-X",
            "--scale-to",
            "height=0.9",
            "--surface-height",
            "auto",
            "--dynamic",
            "--mass",
            "4",
        )
        self.assertEqual(code, 0, r)
        self.assertEqual(r["ref"], "local_assets/chair")
        self.assertEqual([round(v, 3) for v in r["bbox"]], [0.54, 0.36, 0.9])  # the dialog's sizeAfter says the same
        self.assertEqual(
            manifest.read_yaml(w / "libraries" / "local_assets" / "assets" / "chair" / "asset.yaml")["import"]["front"],
            "-X",
        )  # "--front -X" as two words (argparse would take -X for a flag)
        y = manifest.read_yaml(w / "libraries" / "local_assets" / "assets" / "chair" / "asset.yaml")
        self.assertEqual((y["static"], y["mass"]), (False, 4.0))
        code, again = self.cli("asset", "import", str(self.glb), "--world", str(w), "--id", "chair")
        self.assertEqual(code, 2)
        self.assertIn("exists", again["error"])  # the extension asks to replace on this word
        code, r = self.cli("asset", "reimport", "local_assets/chair", "--world", str(w), "--front", "-Y")
        self.assertEqual(code, 0, r)
        self.assertEqual([round(v, 3) for v in r["bbox"]], [0.36, 0.54, 0.9])  # same height, turned back
        code, a = self.cli("asset", "views", "local_assets/chair", "--world", str(w))
        self.assertTrue(Path(a["views"]).exists())

    def test_spec_guide_presets_and_errors(self):
        for topic in ("conventions", "world", "asset", "backends", "layout", "guide"):
            r = subprocess.run(
                [sys.executable, "-m", "fw_world.authoring", "spec", topic],
                cwd=ROOT / "world",
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(r.returncode, 0, topic)
            self.assertGreater(len(r.stdout), 200, topic)
        code, ps = self.cli("asset", "presets")
        self.assertIn("kenney-furniture", ps)
        code, r = self.cli("asset", "inspect", str(self.tmp / "nothing.glb"))
        self.assertEqual(code, 2)
        self.assertFalse(r["ok"])

    def test_what_a_person_reads(self):
        """Without --json: a table, a line per thing, and what went wrong on stderr."""

        def says(*args: str, code: int = 0) -> str:
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                self.assertEqual(cli.main(["--assets-root", str(self.tmp / "global"), *args]), code, err.getvalue())
            return err.getvalue() if code else out.getvalue()

        self.assertIn("no assets installed", says("asset", "list"))
        with serve(self.tmp / "api") as url, unittest.mock.patch.object(polyhaven, "API", url):
            polyhaven_chair(self.tmp / "api", url)
            self.assertRegex(says("asset", "search", "chair"), r"polyhaven:chair +Old Chair +seating")
            self.assertEqual(says("asset", "search", "sofa"), "nothing found\n")
            # a file that lies about its axes and unit, put right by hand
            fetched = says("asset", "fetch", "polyhaven:chair", "--up", "Z", "--unit", "2", "--front", "+X")
            self.assertIn("ref: polyhaven/chair", fetched)
            self.assertIn("bbox: [2.0, 1.0, 0.5]", fetched)
        self.assertRegex(says("asset", "list"), r"polyhaven/chair +2\.00 1\.00 0\.50 +floor")
        self.assertIn(
            "polyhaven/chair", says("asset", "upgrade", str(self.tmp / "global" / "polyhaven"), "--overwrite")
        )
        self.assertIn("views.png", says("asset", "views", "polyhaven/chair"))
        kit = self.tmp / "kit"
        kit.mkdir()
        door_glb(kit / "doorway.glb")
        self.assertIn("local_assets/doorway", says("asset", "import-pack", str(kit), "--preset", "kenney-furniture"))
        shutil.copytree(FIXTURES / "libraries" / "madelib", self.tmp / "global" / "madelib")
        self.assertRegex(says("asset", "list"), r"madelib/cabinet .*\n +moves: door \(hinge\)")
        self.assertIn("(fw-sim asset draw madelib/cabinet)", says("asset", "views", "madelib/cabinet"))
        self.assertIn("thumbnail.png", says("asset", "draw", "madelib/cabinet"))
        self.assertIn("kenney-furniture", says("asset", "presets"))
        self.assertRegex(says("sensor", "list", "--dir", str(self.tmp)), r"mid360 .* not cached")
        self.assertIn("fw-sim: fetch takes polyhaven:<id>", says("asset", "fetch", "chair", code=2))
        self.assertIn("fw-sim: ", says("asset", "views", "polyhaven/sofa", code=2))

    def test_world_test_on_the_mock_backend(self):
        w = self.tmp / "w"
        templates.new_world(w, template="warehouse")
        code, r = self.cli("world", "test", str(w / "world.yaml"), "--backend", "mock", "--steps", "10")
        self.assertEqual(code, 0, r)
        self.assertTrue(r["loaded"] and r["ok"], r)


@unittest.skipUnless(HAS_AUTHORING and HAS_WORLDC and HAS_MCP, "needs the authoring extra (mcp), node and worldc.cjs")
class McpTest(unittest.TestCase):
    """The MCP tools: called as functions (what each does), then over a real stdio session (that it serves)."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.glb = self.tmp / "chair.glb"
        chair_glb(self.glb)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def test_the_tools_build_a_world(self):
        from fw_world.authoring import mcp_server as m

        self.assertIn("world_check", m.guide())
        self.assertIn("along", m.spec("layout"))
        w = self.tmp / "w"
        json.loads(m.world_new(str(w), template="empty", name="lab"))
        info, pic = m.asset_inspect(str(self.glb))
        self.assertEqual(json.loads(info)["up"], "Y")
        self.assertIsNotNone(pic.data)
        self.assertTrue(pic.data.startswith(b"\x89PNG") and len(pic.data) > 1000)
        res, _ = m.asset_import(
            str(self.glb),
            str(w),
            front="+X",
            scale_to="height=0.9",
            surface_height="auto",
            asset_id="chair",
            category="furniture",
        )
        res = json.loads(res)
        self.assertEqual([round(v, 3) for v in res["bbox"]], [0.54, 0.36, 0.9])
        self.assertAlmostEqual(res["surface_height"], 0.9, places=2)
        listed = json.loads(m.asset_list(world=str(w)))
        self.assertEqual([a["ref"] for a in listed if a["ref"].startswith("local_assets/")], ["local_assets/chair"])
        res, _ = m.asset_reimport("local_assets/chair", world=str(w), front="-Y")
        self.assertEqual([round(v, 3) for v in json.loads(res)["bbox"]], [0.36, 0.54, 0.9])
        self.assertTrue(json.loads(m.asset_views("local_assets/chair", world=str(w))[0])["views"])
        yaml_ = str(w / "world.yaml")
        json.loads(m.world_set(yaml_, "objects", "lid", '{"box": [1, 1, 0.1], "joint": {"type": "hinge"}}'))
        res, img = m.asset_save(yaml_, ["lid"], lib="mine", category="lids")
        self.assertEqual((json.loads(res)["ref"], json.loads(res)["bbox"]), ("mine/lid", [1.0, 1.0, 0.1]))
        self.assertTrue(Path(img.path).stat().st_size > 1000)
        json.loads(m.world_set(yaml_, "objects", "lid", "null"))
        json.loads(m.world_set(yaml_, "objects", "chair", '{"asset": "local_assets/chair", "position": [1, 0]}'))
        json.loads(m.world_set(yaml_, "objects", "crate", '{"box": [1, 1, 1], "position": [1, 0.2]}'))
        check = json.loads(m.world_check(yaml_))
        self.assertEqual([(e["code"], e["objects"]) for e in check["errors"]], [("inside", ["chair", "crate"])])
        out, img = m.world_render(yaml_, view="iso")
        self.assertIn("chair", json.loads(out)["flagged"])
        self.assertIsNotNone(img.data)
        self.assertTrue(img.data.startswith(b"\x89PNG") and len(img.data) > 1000)

    def test_serves_over_stdio(self):
        import anyio
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        async def session() -> tuple[list[str], dict, str]:
            p = StdioServerParameters(
                command=sys.executable,
                args=["-m", "fw_world.authoring", "mcp"],
                env={"PYTHONPATH": str(ROOT / "world"), "PATH": os.environ.get("PATH", "")},
            )
            async with stdio_client(p) as (r, w), ClientSession(r, w) as s:
                await s.initialize()
                tools = (await s.list_tools()).tools
                schema = next(t for t in tools if t.name == "asset_import")
                schema = getattr(schema, "input_schema", None) or schema.inputSchema
                res = await s.call_tool("spec", {"topic": "conventions"})
                return sorted(t.name for t in tools), schema, res.content[0].text

        names, schema, text = anyio.run(session)
        self.assertEqual(
            names,
            [
                "asset_import",
                "asset_inspect",
                "asset_list",
                "asset_reimport",
                "asset_save",
                "asset_views",
                "guide",
                "spec",
                "world_check",
                "world_new",
                "world_render",
                "world_set",
                "world_test",
            ],
        )
        types = {t.get("type") for t in schema["properties"]["surface_height"]["anyOf"]}
        self.assertIn("string", types)  # "auto", as the CLI takes it
        self.assertIn("**Front facing -Y**", text)


@unittest.skipUnless(HAS_AUTHORING and HAS_MUJOCO, "needs the authoring extra and mujoco")
class MujocoGlbTest(unittest.TestCase):
    """A .glb given straight to MuJoCo (file: in world.yaml, or a v1 asset): Z up, a geom per colour, cached."""

    def test_prepare_mujoco_asset_turns_a_glb_into_coloured_mjcf(self):
        import mujoco

        from fw_world.core.asset_cache import prepare_mujoco_asset

        tmp = Path(tempfile.mkdtemp())
        try:
            glb = tmp / "door.glb"
            door_glb(glb)
            res = prepare_mujoco_asset(str(glb), cache_root=tmp / "cache", collision="box")
            self.assertEqual(res["kind"], "mjcf")
            m = mujoco.MjModel.from_xml_path(res["path"])
            visual = [m.geom_rgba[i][:3] for i in range(m.ngeom) if m.geom_contype[i] == 0]
            self.assertEqual(len(visual), 2)  # wood and knob: a geom per colour
            self.assertTrue(any(c[0] > 0.8 and c[1] < 0.15 for c in visual), visual)  # the red knob kept
            d = mujoco.MjData(m)
            mujoco.mj_forward(m, d)
            # the door was 2 tall along glTF's y: now along z
            lo = m.mesh_vert.min(axis=0)
            hi = m.mesh_vert.max(axis=0)
            self.assertAlmostEqual(float(hi[2] - lo[2]), 2.0, places=2)
            again = prepare_mujoco_asset(str(glb), cache_root=tmp / "cache", collision="box")
            self.assertEqual((again["path"], again["cached"]), (res["path"], True))
        finally:
            shutil.rmtree(tmp)


@unittest.skipUnless(HAS_AUTHORING, "needs the authoring extra")
class LoadTestAndDocsTest(unittest.TestCase):
    def test_docker_run_is_read_only_offline_and_mounts_what_the_world_uses(self):
        from unittest import mock

        from fw_world.authoring import loadtest

        ir = {
            "objects": {"g": {"group": {"a": {"file": "/libs/x/assets/a/mujoco/model.xml"}}}},
            "robots": {"r1": {"robot_yaml": "/robots/rover/robot.yaml"}},
        }
        self.assertEqual(loadtest._paths_in(ir), {"/libs/x/assets/a/mujoco", "/robots"})
        seen: list[list[str]] = []

        def fake_run(argv, **_):
            seen.append(argv)
            if argv[:2] == ["docker", "images"]:
                return subprocess.CompletedProcess(
                    argv, 0, "fw-sim-mujoco:humble-2\t2026-12-02\nfw-sim-mujoco:humble-1\t2026-11-01\n", ""
                )
            return subprocess.CompletedProcess(argv, 0, 'log\n{"ok": true, "loaded": true, "backend": "mujoco"}\n', "")

        with (
            mock.patch.object(loadtest.shutil, "which", return_value="/usr/bin/docker"),
            mock.patch.object(loadtest.subprocess, "run", side_effect=fake_run),
        ):
            res = loadtest.run_docker(ir, backend="mujoco", steps=5, render=None)
        self.assertEqual((res["ok"], res["docker_image"]), (True, "fw-sim-mujoco:humble-2"))
        argv = seen[-1]
        self.assertEqual(argv[argv.index("--network") + 1], "none")
        mounts = [argv[i + 1] for i, a in enumerate(argv) if a == "-v"]
        for p in ("/libs/x/assets/a/mujoco", "/robots", str(loadtest.WORLD_CODE)):
            self.assertIn(f"{p}:{p}:ro", mounts)
        self.assertNotIn("-p", argv)  # no ports: the user's world keeps its own
        self.assertIn(
            "--entrypoint",
            argv[: argv.index("fw-sim-mujoco:humble-2")],
            "Dockerfile ENTRYPOINT launches fw_world; loadtest must override it with --entrypoint",
        )

    def test_format_result(self):
        from fw_world.authoring import loadtest

        self.assertIn(
            "did not load: boom", loadtest.format_result({"backend": "mujoco", "loaded": False, "error": "boom"})
        )
        text = loadtest.format_result(
            {
                "backend": "mujoco",
                "loaded": True,
                "ok": False,
                "objects": 2,
                "steps": 10,
                "seconds": 0.02,
                "moved": [{"object": "crate", "what": "flew off", "from": [0, 0, 0], "to": [9, 0, 0]}],
                "robots": {},
                "notes": ["robots left out"],
            }
        )
        self.assertIn("PROBLEMS", text)
        self.assertIn("crate: flew off", text)
        self.assertIn("note: robots left out", text)

    @unittest.skipUnless(HAS_MUJOCO, "needs mujoco")
    def test_run_ir_reports_what_falls_through_the_floor(self):
        from fw_world.authoring import loadtest

        # no ground: the loose crate falls; the static one stays
        ir = {
            "fw_world": 1,
            "name": "t",
            "physics_dt": 0.002,
            "ground": False,
            "light": 1000,
            "geo_origin": {"lat": 0, "lon": 0, "alt": 0},
            "robots": {},
            "views": {},
            "objects": {
                "rest": {"box": [0.5, 0.5, 0.5], "position": [0, 0, 0.25]},
                "under": {"box": [0.5, 0.5, 0.5], "position": [3, 0, 0.25], "static": False, "mass": 1},
            },
        }
        res = loadtest.run_ir(ir, backend="mujoco", steps=300, render=None)
        self.assertTrue(res["loaded"], res)
        self.assertFalse(res["ok"])
        self.assertEqual([(m["object"], m["what"]) for m in res["moved"]], [("under", "fell through the floor")])

    def test_spec_backends_md_is_what_the_capabilities_say(self):
        from fw_world.authoring import backends

        self.assertEqual(
            (ROOT / "spec" / "backends.md").read_text().strip(),
            backends.markdown().strip(),
            "regenerate: python -m fw_world.authoring.backends > spec/backends.md",
        )

    @unittest.skipUnless(HAS_MCP, "jsonschema comes with mcp")
    def test_the_json_schema_takes_every_world_of_the_documents_and_the_templates(self):
        """What `fw-sim spec world` tells a model. (extension/test/layout.test.ts has the loader read the same.)"""
        import jsonschema
        import yaml

        schema = json.loads((ROOT / "spec" / "world.schema.json").read_text())
        jsonschema.Draft202012Validator.check_schema(schema)
        check = jsonschema.Draft202012Validator(schema)
        worlds = [(f, f.read_text()) for f in templates.TEMPLATES.glob("*/world.yaml")]
        for f in [*ROOT.glob("spec/*.md"), *ROOT.glob("docs/[!p]*/*.md")]:  # not the plans
            worlds += [
                (f, text) for text in re.findall(r"^```yaml\n(.*?)^```", f.read_text(), re.DOTALL | re.MULTILINE)
            ]
        checked = 0
        for f, text in worlds:
            world = {k: v for k, v in yaml.safe_load(text).items() if v is not None}
            if {"fw_world", "objects", "layout", "views"} & set(world):
                checked += 1
                self.assertEqual([e.message for e in check.iter_errors({"fw_world": 1, **world})], [], f"{f}:\n{text}")
        self.assertGreater(checked, 12)
        asset = {"asset": "lib/cabinet", "position": [1, 2]}
        for right in (
            {**asset, "parts": {"door": {"joint": {"start": 45}}, "left/door": {"joint": None}, "shelf": None}},
            {**asset, "box": [6, 0.1, 2.5], "openings": {"door": {"at": [1, 0]}, "window": None}, "static": None},
            {**asset, "parts": {"door": {"asset": "lib/other/parts/door", "color": None, "position": [0, 1]}}},
            {"group": {"left": {**asset, "joint": {"range": None}}, "top": {"box": [1, 1, 1]}}},
        ):
            self.assertEqual(
                [e.message for e in check.iter_errors({"fw_world": 1, "objects": {"a": right}})], [], right
            )
        for wrong in (
            {"objects": {"a": {**asset, "parts": {"door": {"on": "b"}}}}},
            {"objects": {"a": {**asset, "parts": {"door": {"group": {}}}}}},
            {"objects": {"a": {**asset, "parts": {"door/": None}}}},
            {"objects": {"a": {**asset, "group": {}}}},
            {"objects": {"a": {"box": [1, 1, 1], "parts": {}}}},
            {"objects": {"a": {"box": [1, 1, 1], "joint": {"start": 45}}}},
            {"objects": {"a": {"box": [1, 1, 1], "sphere": 1}}},
            {"objects": {"a": {"box": [1, 1, 1], "parent": 3}}},
            {"objects": {"a": {"box": [1, 1, 1], "locked": "yes"}}},
            {"layout": {"a": {"room": {"size": [1, 1]}, "parent": ["b"]}}},
            {"layout": {"a": {"room": {"size": [1, 1]}, "under": "b"}}},
            {"robots": {"a": {"robot": "rover", "parent": 3}}},
            {"views": {"a": {"position": [1, 1, 1], "parent": 3}}},
        ):
            self.assertFalse(check.is_valid({"fw_world": 1, **wrong}), wrong)

    def test_every_template_is_described(self):
        for t in templates.names():
            if t == "empty":
                continue
            self.assertGreater(len(templates.describe(t)), 20, t)


if __name__ == "__main__":
    unittest.main()
