"""What an import reads of a mesh file (authoring/mesh_model.py), by examples: the colours of its materials and pictures, its
unit and its axes, and the files that it is made of; and what a picture has on a triangle (model.sampled), by any."""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "world"))

try:
    import numpy as np
    import trimesh
    from hypothesis import given, settings
    from hypothesis import strategies as st
    from PIL import Image

    from fw_world.authoring import copies, importer
    from fw_world.authoring.model import listed, load, read, sampled
except ImportError as e:
    raise unittest.SkipTest(f"needs hypothesis and the authoring extra (pip install -e '.[dev,authoring]'): {e}") from e

RED, BLUE, WHITE = [1, 0, 0], [0, 0, 1], [1, 1, 1]
# a sheet of two triangles, which has all of a picture on it
SHEET = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\nusemtl it\nf 1/1 2/2 3/3\nf 1/1 3/3 4/4\n"


class InAFolder(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def file(self, name: str, text: str = "") -> Path:
        out = self.tmp / name
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text)
        return out

    def picture(self, name: str, color: Any) -> Path:
        out = self.file(name)
        Image.new("RGB", (4, 4), tuple(it * 255 for it in color)).save(out)
        return out

    def color(self, path: Path) -> list[float] | None:
        """That of all of a file; None: it says none."""
        mesh, _ = load(path)
        self.assertLess(np.ptp(mesh.face_rgb, axis=0).max(), 1e-6)
        return None if mesh.plain is not None and mesh.plain.all() else np.round(mesh.face_rgb[0], 3).tolist()


class Obj(InAFolder):
    def test_its_colour(self):
        """What its material says, times what is on the picture of that; and nothing that the file does not say."""
        self.picture("blue.png", BLUE)
        self.picture("white.png", WHITE)
        for material, wanted in (
            ("Kd 1 0 0", RED),
            ("map_Kd blue.png", BLUE),
            ("Kd 0.2 0.4 0.6\nmap_Kd white.png", [0.2, 0.4, 0.6]),
            ("Kd 1 1 0\nmap_Kd gone.png", [1, 1, 0]),
            ("Ka 1 0 0\nKs 0.4 0.4 0.4", None),
            ("map_Kd gone.png", None),
        ):
            self.file("it.mtl", f"newmtl it\n{material}\n")
            path = self.file("it.obj", f"mtllib it.mtl\n{SHEET}")
            self.assertEqual(
                self.color(path), wanted and np.round(np.round(np.multiply(wanted, 255)) / 255, 3).tolist()
            )
        self.assertIsNone(self.color(self.file("no.obj", SHEET)), "where its corners are on a picture is no colour")
        self.assertIsNone(self.color(self.file("gone.obj", f"mtllib gone.mtl\n{SHEET}")))

    def test_a_picture_is_the_right_way_up(self):
        """An OBJ counts from the lower left corner."""
        two = self.picture("two.png", BLUE)
        picture = np.asarray(Image.open(two)).copy()
        picture[:2] = (255, 0, 0)
        Image.fromarray(picture).save(two)
        self.file("it.mtl", "newmtl it\nmap_Kd two.png\n")
        for low, high, wanted in ((0, 0.4, BLUE), (0.6, 1, RED)):
            text = SHEET.replace("vt 0 0", f"vt 0 {low}").replace("vt 1 0", f"vt 1 {low}")
            text = text.replace("vt 1 1", f"vt 1 {high}").replace("vt 0 1", f"vt 0 {high}")
            self.assertEqual(self.color(self.file("it.obj", f"mtllib it.mtl\n{text}")), wanted)

    def test_the_files_that_it_is_made_of_are_found_and_copied(self):
        """By what another computer called them too, if they are beside it."""
        self.picture("kit/maps/deep blue.png", BLUE)
        for library, material in (
            ("it.mtl", "maps/deep blue.png"),
            ("C:\\work\\chairs\\it.mtl", "maps\\deep blue.png"),
            ("./it.mtl", "maps/deep%20blue.png"),
        ):
            self.file("kit/it.mtl", f"newmtl it\nmap_Kd {material}\n")
            path = self.file("kit/it.obj", f"mtllib {library}\n{SHEET}")
            model = read(path)
            self.assertEqual(
                {os.path.normpath(it) for it in model.files}, self.at("kit/it.mtl", "kit/maps/deep blue.png")
            )
            with tempfile.TemporaryDirectory() as there:
                copy = copies.copy(path, model, Path(there))
                self.assertEqual((self.color(copy), copy.parent), (BLUE, Path(there)))

    def at(self, *names: str) -> set[str]:
        return {str(self.tmp / it) for it in names}

    def test_one_that_is_named_by_a_whole_path_is_read_and_stays_there(self):
        far = self.file("far/it.mtl", "newmtl it\nKd 1 0 0\n")
        path = self.file("near/it.obj", f"mtllib {far}\n{SHEET}")
        self.assertEqual((self.color(path), read(path).files), (RED, []))

    def test_an_asset_keeps_its_picture(self):
        self.picture("kit/maps/blue.png", BLUE)
        self.file("kit/it.mtl", "newmtl it\nmap_Kd maps/blue.png\n")
        box = trimesh.creation.box()
        box.visual = trimesh.visual.TextureVisuals(uv=np.full((8, 2), 0.5))
        text = trimesh.exchange.obj.export_obj(box, include_normals=False, include_color=False, mtl_name="it.mtl")
        path = self.file("kit/it.obj", text.replace("usemtl material_0", "usemtl it"))
        self.assertEqual(self.color(path), BLUE, text[:300])
        for name in ("thumbnail", "side_views"):
            patch = unittest.mock.patch.object(importer.preview, name)
            patch.start()
            self.addCleanup(patch.stop)
        folder = Path(importer.import_asset(path, importer.ImportOptions(library_dir=self.tmp / "lib"))["dir"])
        shutil.rmtree(self.tmp / "kit")
        for _ in range(2):
            self.assertEqual(self.color(folder / "model.glb"), BLUE)
            self.assertEqual(
                sorted(str(it.relative_to(folder / "src")) for it in (folder / "src").rglob("*") if it.is_file()),
                ["it.mtl", "it.obj", "maps/blue.png"],
            )
            importer.reimport(folder)


class Scene(InAFolder):
    def test_a_shape_is_where_each_node_has_it(self):
        scene, box = trimesh.Scene(), trimesh.creation.box()
        for x, scale in ((0, 1), (5, 2)):
            place = np.diag([scale, scale, scale, 1.0])
            place[0, 3] = x
            scene.add_geometry(box, geom_name="box", transform=place)
        for name in ("it.glb", "IT.GLB"):
            scene.export(self.tmp / name, file_type="glb")
            model = read(self.tmp / name)
            found = sorted((*it.mesh.lo.round(6), *it.mesh.hi.round(6)) for it in model.pieces)
            self.assertEqual(found, [(-0.5,) * 3 + (0.5,) * 3, (4, -1, -1, 6, 1, 1)], name)


class Collada(InAFolder):
    def dae(self, **said: str) -> Path:
        """A box of 1 x 2 x 4, red; `said`: what it has for its unit and for the axis that is up."""
        text = trimesh.exchange.dae.export_collada(trimesh.creation.box((1, 2, 4))).decode()
        text = text.replace("<up_axis>Y_UP</up_axis>", "".join(said.values()))
        black = "<diffuse>\n              <color>0.0 0.0 0.0 1.0"
        self.assertIn(black, text)
        return self.file("it.dae", text.replace(black, black.replace("0.0 0.0 0.0", "1.0 0.0 0.0")))

    def test_its_colour_its_unit_and_its_axes(self):
        """The numbers stay as the file has them: the import takes them to metres and has up be up, once for all formats."""
        inch, z = '<unit name="inch" meter="0.0254"/>', "<up_axis>Z_UP</up_axis>"
        for said, wanted in (
            ({}, ("Y", 1.0)),
            ({"up": z}, ("Z", 1.0)),
            ({"unit": inch, "up": z}, ("Z", 0.0254)),
            ({"unit": inch, "up": "<up_axis>X_UP</up_axis>"}, (None, 0.0254)),
        ):
            path = self.dae(**said)
            mesh, info = load(path)
            self.assertEqual((info.up, info.meters_per_unit), wanted, said)
            np.testing.assert_allclose(mesh.size, (1, 2, 4), err_msg=str(said))
            self.assertEqual(self.color(path), RED)

    def test_without_what_reads_it_that_is_said(self):
        path, why = self.dae(), r"it\.dae: pycollada, which reads a \.dae, is not installed"
        with unittest.mock.patch.dict(sys.modules, {"collada": None}), self.assertRaisesRegex(ValueError, why):
            load(path)


class InWords(unittest.TestCase):
    def test_a_list_of_names(self):
        for names, wanted in (
            (["a"], "a is"),
            (["a", "b"], "a, b are"),
            (["a", "b", "a"], "a (2 of them), b are"),
            (["a", "a"], "a (2 of them) are"),
            (list("abcdef"), "a, b, c, d, e and 1 more are"),
        ):
            self.assertEqual(listed(names, "is", "are"), wanted)


def halves(left: Any, right: Any) -> np.ndarray:
    """A picture of 64 x 64 pixels."""
    out = np.empty((64, 64, len(left)), np.uint8)
    out[:, :32], out[:, 32:] = left, right
    return out


def sheet(n: int) -> tuple[np.ndarray, np.ndarray]:
    """A flat one of n x n squares of two triangles: where these are, and where on the picture, of which it has all."""
    x, y = (it.ravel()[:, None, None] for it in np.mgrid[:n, :n])
    two = np.array([[[0, 0], [1, 0], [1, 1]], [[0, 0], [1, 1], [0, 1]]])
    uv = (two[None] + np.stack([x, y], axis=-1)).reshape(-1, 3, 2) / n
    return np.concatenate([uv, np.zeros((*uv.shape[:2], 1))], axis=2), uv


BLACK_BLUE = halves((0, 0, 0), (0, 0, 255))
numbers = st.floats(-5, 5, allow_nan=False).map(lambda v: round(v, 3))


class OnATriangle(unittest.TestCase):
    @settings(deadline=None)
    @given(st.lists(st.tuples(*[numbers] * 15), min_size=1, max_size=20), st.tuples(*[st.integers(0, 255)] * 3))
    def test_a_picture_of_one_colour_has_that_everywhere(self, some, color):
        """Wherever a triangle is on it, how large, and how it lies to others."""
        values = np.array(some)
        points, uv = values[:, :9].reshape(-1, 3, 3), values[:, 9:].reshape(-1, 3, 2)
        got = sampled(np.full((5, 7, 3), color, np.uint8), uv, points)
        np.testing.assert_allclose(got, np.tile(color, (len(values), 1)), atol=1e-6)

    def test_a_flat_side_has_one_colour_whatever_triangles_it_is_of(self):
        """The mean of what is on it, the grain of a wood: each triangle for itself would have one a little beside that."""
        grain = np.random.default_rng(0).integers(0, 256, (64, 64, 1)).repeat(3, axis=2).astype(np.uint8)
        for n in (1, 3, 8):
            points, uv = sheet(n)
            got = sampled(grain, uv, points)
            np.testing.assert_allclose(got, np.tile(grain.mean(axis=(0, 1)), (len(got), 1)), atol=6)
            self.assertLess(np.ptp(got, axis=0).max(), 1e-6)
            folded = points + np.where(points[..., :1] > 0.5, points[..., :1] - 0.5, 0) * [0, 0, 1]
            if n == 8:
                sides = sampled(grain, uv, folded)
                self.assertEqual(len(np.unique(sides.round(6), axis=0)), 2, "with a bend in it, it has two")

    def test_what_is_apart_on_the_picture_keeps_its_colour(self):
        """As in a kit where one picture has the colours of all: flat as it is, each part has its own there."""
        points, uv = sheet(2)
        left = points[:, :, 0].mean(axis=1) < 0.5
        uv = np.where(left[:, None, None], [0.1, 0.5], [0.9, 0.5]) + uv / 50
        np.testing.assert_allclose(sampled(BLACK_BLUE, uv, points), np.where(left[:, None], [0, 0, 0], [0, 0, 255]))
        noise = np.random.default_rng(0).integers(0, 160, (64, 64, 1)).repeat(3, axis=2)
        noise[:, 32:] += 60
        points, uv = sheet(2)
        uv = uv * [0.8, 1] + np.where(left[:, None, None], [0, 0], [0.2, 0])  # two parts of it that are much alike
        got = sampled(noise.astype(np.uint8), uv, points)
        np.testing.assert_allclose(got, np.where(left[:, None], [80] * 3, [140] * 3), atol=6)

    def test_a_part_of_a_side_that_is_of_another_colour_keeps_that(self):
        """A red triangle on what is nearly all blue: the mean of that does not say what is there."""
        picture = np.full((64, 64, 3), (0, 0, 255), np.uint8)
        picture[:16, :16] = (255, 0, 0)
        points, uv = sheet(4)
        got = sampled(picture, uv, points)
        first = (uv.max(axis=(1, 2)) <= 0.25 + 1e-9)[:, None]
        self.assertEqual(first.sum(), 2)
        np.testing.assert_allclose(got, np.where(first, [255, 0, 0], [0, 0, 255]), atol=12)

    def test_what_is_see_through_has_no_say(self):
        points, uv = sheet(1)
        got = sampled(halves((255, 0, 0, 255), (0, 0, 0, 0)), uv, points)
        np.testing.assert_allclose(got, [[255, 0, 0]] * 2)
        got = sampled(halves((9, 9, 9, 0), (9, 9, 9, 0)), uv, points)
        np.testing.assert_allclose(got, [[9, 9, 9]] * 2, err_msg="nothing is to be seen: there is no better one")

    def test_it_repeats_and_has_its_first_row_above(self):
        picture = np.zeros((2, 2, 3), np.uint8)
        picture[0, 1] = (255, 0, 0)
        points = sheet(1)[0]
        corner = np.array([[[0.6, 0.1], [0.9, 0.1], [0.9, 0.4]]] * 2)
        for shift in ((0, 0), (1, 0), (-2, 3)):
            np.testing.assert_allclose(sampled(picture, corner + shift, points), [[255, 0, 0]] * 2, atol=1e-9)
        np.testing.assert_allclose(sampled(picture, corner * np.nan, points), 0, err_msg="where nothing is known")


if __name__ == "__main__":
    unittest.main()
