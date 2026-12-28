// Unit tests for the models of the 3D preview: which files they are read from (src/editor/model_files.ts), and what the
// page makes of these (src/webview/editor/models.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { type MeshLambertMaterial, SRGBColorSpace, type Vector3 } from "three";
import { pageFiles, versionsOf } from "../src/editor/page_files";
import type { Vec3 } from "../src/shared/types";
import type { EditorToHostMessage } from "../src/shared/webview_protocol";
import { type Model, Models, readModel } from "../src/webview/editor/models";
import { loadWorld } from "../src/world/io";
import { DRAWN_MODEL_SUFFIXES } from "../src/shared/constants";
import { type Block, glb, isNoneOfItsKind, obj, png } from "./model_files";

const BLOCK: Block = { from: [0, 0, 0], to: [1, 2, 3], look: [1, 0, 0] };
const near = (v: Vector3): Vec3 => v.toArray().map((x) => Math.round(x * 1e6) / 1e6 + 0) as Vec3;
const boxOf = ({ box }: Model): Vec3[] => [near(box.min), near(box.max)];

/** An .stl or .ply of one triangle. */
const STL = `solid s
facet normal 0 0 1
outer loop
vertex 0 0 1
vertex 2 0 1
vertex 0 3 1
endloop
endfacet
endsolid s
`;
const PLY = `ply
format ascii 1.0
element vertex 3
property float x
property float y
property float z
element face 1
property list uchar int vertex_indices
end_header
0 0 1
2 0 1
0 3 1
3 0 1 2
`;
const USDA = (up: "Y" | "Z") => `#usda 1.0
(
    metersPerUnit = 0.01
    upAxis = "${up}"
)
def Xform "root"
{
    def Cube "block"
    {
        double size = 100
        color3f[] primvars:displayColor = [(0, 0.5, 1)]
        double3 xformOp:translate = (50, 100, 150)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}
`;

test("a model stands as the simulators have it: glTF and USD with their own up and unit, the others as they are", async () => {
  const read = (suffix: string, file: Buffer | string) => readModel(suffix, new Uint8Array(Buffer.from(file)));
  // y up, and to the front what is z there
  const turned = [
    [0, -3, 0],
    [1, 0, 2],
  ];
  assert.deepEqual(boxOf(await read(".glb", glb([BLOCK]))), turned);
  assert.deepEqual(boxOf(await read(".obj", obj([BLOCK]))), [BLOCK.from, BLOCK.to]);
  const triangle = [
    [0, 0, 1],
    [2, 3, 1],
  ];
  assert.deepEqual(boxOf(await read(".stl", STL)), triangle);
  assert.deepEqual(boxOf(await read(".ply", PLY)), triangle);
  const up = async (axis: "Y" | "Z") => boxOf(await read(".usda", USDA(axis)));
  assert.deepEqual(await up("Z"), [
    [0, 0.5, 1],
    [1, 1.5, 2],
  ]);
  assert.deepEqual(await up("Y"), [
    [0, -2, 0.5],
    [1, -1, 1.5],
  ]);
});

test("a model has the colours of its file, without the shine; the kinds of file that know none leave them open", async () => {
  const [red] = (await readModel(".glb", glb([BLOCK]))).pieces;
  const look = red.look as MeshLambertMaterial;
  assert.deepEqual([look.type, look.color.getHexString()], ["MeshLambertMaterial", "ff0000"]);
  const [blue] = (await readModel(".usda", Buffer.from(USDA("Z")))).pieces;
  assert.deepEqual((blue.look as MeshLambertMaterial).color.toArray(), [0, 0.5, 1]);
  assert.equal((blue.look as MeshLambertMaterial).color.getHexString(SRGBColorSpace), "00bcff");
  for (const [suffix, file] of [
    [".obj", obj([BLOCK, { from: [2, 2, 2], to: [3, 3, 3] }])],
    [".stl", STL],
    [".ply", PLY],
  ]) {
    const { pieces } = await readModel(suffix, Buffer.from(file));
    assert.deepEqual([suffix, ...pieces.map((it) => it.look)], [suffix, undefined]);
    assert.ok(pieces.every(({ geometry }) => geometry.hasAttribute("normal"))); // or no light would fall on it
  }
});

test("what is no model, or an empty one, says so", async () => {
  const read = (suffix: string, text: string) => readModel(suffix, Buffer.from(text));
  await assert.rejects(read(".glb", "no model"), /JSON/);
  await assert.rejects(read(".obj", "# nothing yet\n"), /nothing in it to be drawn/);
  await assert.rejects(read(".usda", "#usda 1.0\n"), /nothing in it to be drawn/);
  await assert.rejects(read(".dae", "<COLLADA/>"), /reads no .dae files/);
});

test("a file is asked for once it is wanted, and again when it is another; the last is shown until then", async () => {
  const asked: EditorToHostMessage[] = [];
  let changed = 0;
  const models = new Models(
    (m) => asked.push(m),
    () => changed++,
  );
  const send = (ref: string, version: string, file: Buffer) =>
    models.files.take({ type: "file", kind: "model", ref, version, suffix: ".glb", bytes: file });
  const of = (asset: string) => models.of({ asset, position: [0, 0, 0] });

  models.keep({ "lib/a": "1", "lib/b": "1" });
  models.keep({ "lib/a": "1", "lib/b": "1" });
  models.files.want("lib/c"); // there is none
  assert.deepEqual(asked.splice(0), [
    { type: "wantFile", kind: "model", ref: "lib/a" },
    { type: "wantFile", kind: "model", ref: "lib/b" },
  ]);
  assert.equal(of("lib/a"), undefined);
  await send("lib/a", "1", glb([BLOCK]));
  const first = of("lib/a");
  assert.ok(first);
  assert.equal(changed, 1);

  // the file is written anew, and then once more before it has come
  models.keep({ "lib/a": "2" });
  models.keep({ "lib/a": "3" });
  assert.equal(asked.splice(0).length, 2);
  await send("lib/b", "1", glb([BLOCK])); // of nothing any more
  await send("lib/a", "2", glb([BLOCK]));
  assert.deepEqual([changed, of("lib/a"), of("lib/b")], [1, first, undefined]);
  let disposed = 0;
  for (const { geometry } of first.pieces) geometry.addEventListener("dispose", () => disposed++);
  await send("lib/a", "3", glb([{ ...BLOCK, to: [1, 1, 1] }]));
  assert.notEqual(of("lib/a"), first);
  assert.equal(disposed, 0); // it is on the screen until the preview is drawn again
  models.keep({ "lib/a": "3" });
  assert.equal(disposed, 1);

  // one that cannot be read is none, and the log says why
  models.keep({ "lib/a": "4" });
  await send("lib/a", "4", Buffer.from("no model"));
  assert.deepEqual([changed, of("lib/a")], [3, undefined]);
  const [, told] = asked;
  assert.ok(told.type === "unread" && told.ref === "lib/a" && /JSON/.test(told.why), JSON.stringify(told));
});

test("what the page can ask for: the models of all in a world that it can read, and the pictures of the assets", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-models-"));
  try {
    const write = (name: string, text = "") => {
      const file = path.join(tmp, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return file;
    };
    const asset = (id: string, model: string, ...files: string[]) => {
      write(`libraries/lib/assets/${id}/asset.yaml`, `fw_asset: 2\nname: ${id}\nmodel: ${model}\nbbox: [1, 1, 1]\n`);
      for (const file of files) write(`libraries/lib/assets/${id}/${file}`);
    };
    asset("both", "{ isaac: b.usdc, default: a.glb }", "a.glb", "b.usdc");
    asset("usd", "{ mujoco: m/model.xml, isaac: b.USDC }", "m/model.xml", "b.USDC");
    asset("xml", "model.xml", "model.xml");
    asset("huge", "model.glb");
    const huge = write("libraries/lib/assets/huge/model.glb");
    fs.truncateSync(huge, 65 * 2 ** 20);
    const elsewhere = write("other/chair.stl");
    write("w/shelf.obj", "one");
    const file = write(
      "w/world.yaml",
      `fw_world: 1
name: models
objects:
  one: { asset: lib/both, position: [0, 0] }
  two: { asset: lib/both, position: [3, 0] }
  all: { position: [0, 5, 0], group: { usd: { asset: lib/usd, position: [0, 0, 0] }, shelf: { file: shelf.obj, position: [2, 0, 0] } } }
  chair: { file: ${JSON.stringify(elsewhere)}, position: [6, 0, 0] }
  gone: { file: gone.glb, position: [6, 0, 0] }
  robot: { file: arm.urdf, position: [6, 0, 0] }
  box: { box: [1, 1, 1], position: [0, 9] }
  what: { asset: lib/not_there, position: [6, 0, 0] }
layout:
  row: { along: { object: { asset: lib/huge }, path: [[0, 0], [5, 0]], every: 2 } }
  trees: { grid: { object: { file: ../other/chair.stl }, count: [2, 2], step: [1, 1] } }
`,
    );
    fs.renameSync(path.join(tmp, "libraries"), path.join(tmp, "w/libraries"));
    const world = loadWorld(file);
    const now = () => pageFiles(world, path.join(tmp, "g"));
    const { model: models } = now();
    const in_ = (name: string) => path.join(tmp, "w/libraries/lib/assets", name);
    assert.deepEqual(Object.fromEntries([...models].map(([ref, it]) => [ref, it.file])), {
      "lib/both": in_("both/a.glb"),
      "lib/usd": in_("usd/b.USDC"),
      "shelf.obj": path.join(tmp, "w/shelf.obj"),
      [elsewhere]: elsewhere,
      "../other/chair.stl": elsewhere,
    });
    const { version } = models.get("shelf.obj")!;
    assert.equal(now().model.get("shelf.obj")!.version, version);
    write("w/shelf.obj", "another");
    assert.notEqual(now().model.get("shelf.obj")!.version, version);

    // the pictures by the names that the list has the assets by; of one in both places the project's
    const picture = (at: string, id: string) => write(`${at}/lib/assets/${id}/thumbnail.png`, at);
    write("g/lib/assets/both/asset.yaml", "fw_asset: 2\nname: both\nmodel: a.glb\n");
    write("g/lib/assets/both/a.glb");
    picture("g", "both");
    assert.deepEqual([...now().picture], []);
    const own = picture("w/libraries", "both");
    const { picture: pictures } = now();
    assert.deepEqual(
      [...pictures].map(([ref, { file }]) => [ref, file]),
      [["lib/both", own]],
    );
    assert.deepEqual(versionsOf(now()).picture, { "lib/both": pictures.get("lib/both")!.version });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a model the page cannot read is one that is none of its kind by what it begins with, among the fixtures and the made", async () => {
  const libraries = path.resolve(__dirname, "../../../tests/fixtures/assets/libraries");
  const drawn = DRAWN_MODEL_SUFFIXES as readonly string[];
  const fixtures = fs
    .globSync("**/*", { cwd: libraries })
    .filter((it) => drawn.includes(path.extname(it).toLowerCase()));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-kinds-"));
  try {
    const made = { "a.glb": glb([BLOCK]), "a.usda": USDA("Z"), "a.stl": STL, "picture.glb": png([1, 0, 0]) };
    for (const [name, bytes] of Object.entries(made)) fs.writeFileSync(path.join(tmp, name), bytes);
    const files = [
      ...fixtures.map((it) => path.join(libraries, it)),
      ...Object.keys(made).map((it) => path.join(tmp, it)),
    ];
    const unread: string[] = [];
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      const read = await readModel(path.extname(file).toLowerCase(), bytes).then(
        () => true,
        () => false,
      );
      if (!read) unread.push(path.basename(path.dirname(file)) + "/" + path.basename(file));
      assert.equal(isNoneOfItsKind(file), !read, file);
    }
    assert.deepEqual(
      unread.sort(),
      ["desk/model.glb", "desk/model.usdc", "road/model.glb", `${path.basename(tmp)}/picture.glb`].sort(),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
