// The models that the 3D preview draws things as, read from the files that the host sends. They stand and look as in the
// simulators: glTF and USD say which way is up and what colours they have, the other files are plain shapes with z up.

import {
  Box3,
  type BufferGeometry,
  Group,
  Material,
  type Matrix4,
  Mesh,
  MeshLambertMaterial,
  type MeshStandardMaterial,
  type Object3D,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { USDLoader } from "three/addons/loaders/USDLoader.js";
import type { DRAWN_MODEL_SUFFIXES } from "../../shared/constants";
import { errorMessage } from "../../shared/format";
import type { WorldObject } from "../../shared/types";
import type { EditorToHostMessage, HostToEditorMessage } from "../../shared/webview_protocol";

type Look = Material | Material[];

/** What of a model is one shape. */
export interface Piece {
  geometry: BufferGeometry;
  /** Without: its file knows no colours, and each thing has one of its own. */
  look?: Look;
  /** Brings it to its place in the model, in m with z up. */
  matrix: Matrix4;
}

export interface Model {
  pieces: Piece[];
  /** What it takes up. */
  box: Box3;
}

const gltf = async (file: ArrayBuffer): Promise<Object3D> => (await new GLTFLoader().parseAsync(file, "")).scene;
const usd = (file: ArrayBuffer): Promise<Object3D> =>
  new Promise((done, fail) => new USDLoader().parse(file, "", done, fail));
function shape(geometry: BufferGeometry): Object3D {
  if (!geometry.hasAttribute("normal")) geometry.computeVertexNormals();
  return new Mesh(geometry);
}

type Suffix = (typeof DRAWN_MODEL_SUFFIXES)[number];
/** Their loaders turn both so that y is up, and USD into metres. */
const OWN_LOOK: Partial<Record<Suffix, (file: ArrayBuffer) => Promise<Object3D>>> = {
  ".glb": gltf,
  ".gltf": gltf,
  ".usd": usd,
  ".usda": usd,
  ".usdc": usd,
  ".usdz": usd,
};
const PLAIN: Partial<Record<Suffix, (file: ArrayBuffer) => Object3D>> = {
  ".obj": (file) => new OBJLoader().parse(new TextDecoder().decode(file)),
  ".stl": (file) => shape(new STLLoader().parse(file)),
  ".ply": (file) => shape(new PLYLoader().parse(file)),
};

/** Faces are a little further off than they are: the lines on them are seen. */
export const FACES = { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 };

/** What is taken of a loader's material: not every kind has all of it. */
type Given = Material &
  Partial<
    Pick<
      MeshStandardMaterial,
      "color" | "map" | "alphaMap" | "emissive" | "emissiveIntensity" | "emissiveMap" | "flatShading"
    >
  >;

/** A material as far as it shows by the light of the preview's lamps alone: a metal, which shows what is around it, would
 * be black. */
function matte(from: Given): Material {
  const look = new MeshLambertMaterial();
  Material.prototype.copy.call(look, from);
  if (from.color) look.color.copy(from.color);
  if (from.emissive) look.emissive.copy(from.emissive);
  const { map = null, alphaMap = null, emissiveMap = null, emissiveIntensity = 1, flatShading = false } = from;
  return Object.assign(look, FACES, { map, alphaMap, emissiveMap, emissiveIntensity, flatShading });
}

/** The model in a file; throws if there is none to be drawn. */
export async function readModel(suffix: string, bytes: Uint8Array): Promise<Model> {
  const file = new Uint8Array(bytes).buffer; // the bytes alone, whatever they are a part of
  const own = OWN_LOOK[suffix as Suffix];
  const root = own ? await own(file) : PLAIN[suffix as Suffix]?.(file);
  if (!root) throw new Error(`the preview reads no ${suffix} files`);
  const upright = new Group();
  if (own) upright.rotation.x = Math.PI / 2; // y was up
  upright.add(root);
  upright.updateMatrixWorld(true);

  const looks = new Map<Material, Material>();
  const lookOf = (material: Material): Material => {
    const look = looks.get(material) ?? matte(material);
    looks.set(material, look);
    return look;
  };
  const pieces: Piece[] = [];
  upright.traverseVisible((it) => {
    if (!(it instanceof Mesh)) return;
    const { geometry, material, matrixWorld: matrix } = it as Mesh<BufferGeometry, Look>;
    const look = Array.isArray(material) ? material.map(lookOf) : lookOf(material);
    pieces.push({ geometry, matrix, ...(own ? { look } : {}) });
  });
  const box = new Box3().setFromObject(upright, true);
  if (box.isEmpty()) throw new Error("there is nothing in it to be drawn");
  return { pieces, box };
}

function letGo({ pieces }: Model): void {
  for (const { geometry, look = [] } of pieces) {
    geometry.dispose();
    for (const it of [look].flat() as MeshLambertMaterial[]) {
      for (const texture of [it.map, it.emissiveMap, it.alphaMap]) texture?.dispose();
      it.dispose();
    }
  }
}

/** The models of what is in the world, as far as they are here. */
export class Models {
  /** By their names in the snapshot, with the version that was asked for last. */
  private readonly all = new Map<string, { version: string; model?: Model }>();
  /** Those that others took the place of, or that are of nothing any more; they may still be on the screen. */
  private gone: Model[] = [];

  /** `changed`: there is another one. */
  constructor(
    private readonly post: (m: EditorToHostMessage) => void,
    private readonly changed: () => void,
  ) {}

  /** Asks for what is new of the models that the world has, and lets go of what is not of it: nothing is drawn now. */
  keep(drawn: Record<string, string>): void {
    for (const [ref, { model }] of this.all) {
      if (ref in drawn) continue;
      if (model) this.gone.push(model);
      this.all.delete(ref);
    }
    this.gone.forEach(letGo);
    this.gone = [];
    for (const [ref, version] of Object.entries(drawn)) {
      const had = this.all.get(ref);
      if (had?.version === version) continue;
      this.all.set(ref, { ...had, version }); // what was there is shown until the other is
      this.post({ type: "wantModel", ref });
    }
  }

  of({ asset, file }: WorldObject): Model | undefined {
    return this.all.get(asset ?? file ?? "")?.model;
  }

  /** One that was asked for has come. */
  async take(m: Extract<HostToEditorMessage, { type: "model" }>): Promise<void> {
    const { ref, version } = m;
    let model: Model | undefined;
    try {
      model = await readModel(m.suffix, m.bytes);
    } catch (e) {
      this.post({ type: "undrawn", ref, why: errorMessage(e) });
    }
    const had = this.all.get(ref);
    if (had?.version !== version) return model && letGo(model); // another one was asked for meanwhile, or none
    if (had.model) this.gone.push(had.model);
    this.all.set(ref, { version, model });
    this.changed();
  }
}
