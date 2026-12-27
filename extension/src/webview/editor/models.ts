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
  Texture,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { USDLoader } from "three/addons/loaders/USDLoader.js";
import type { DRAWN_MODEL_SUFFIXES } from "../../shared/constants";
import type { WorldObject } from "../../shared/types";
import type { EditorToHostMessage } from "../../shared/webview_protocol";
import { Files } from "./files";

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

function disposeUnused(
  root: Object3D,
  keepGeoms: Set<BufferGeometry>,
  keepMats: Set<Material>,
  keepTextures: Set<Texture>,
): void {
  const seenMats = new Set<Material>();
  root.traverse((it) => {
    if (!(it instanceof Mesh)) return;
    const geom = it.geometry as BufferGeometry | undefined;
    if (geom && !keepGeoms.has(geom)) geom.dispose();
    const mats = Array.isArray(it.material) ? it.material : it.material ? [it.material] : [];
    for (const mat of mats as Material[]) {
      if (keepMats.has(mat) || seenMats.has(mat)) continue;
      seenMats.add(mat);
      for (const value of Object.values(mat)) {
        if (value instanceof Texture && !keepTextures.has(value)) value.dispose();
      }
      mat.dispose();
    }
  });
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
  const keptGeoms = new Set<BufferGeometry>();
  const keptMats = new Set<Material>();
  const keptTextures = new Set<Texture>();
  const lookOf = (material: Material): Material => {
    let look = looks.get(material);
    if (!look) {
      look = matte(material);
      looks.set(material, look);
      keptMats.add(look);
      const lambert = look as MeshLambertMaterial;
      for (const tex of [lambert.map, lambert.alphaMap, lambert.emissiveMap]) {
        if (tex) keptTextures.add(tex);
      }
    }
    return look;
  };
  const pieces: Piece[] = [];
  upright.traverseVisible((it) => {
    if (!(it instanceof Mesh)) return;
    const { geometry, material, matrixWorld: matrix } = it as Mesh<BufferGeometry, Look>;
    keptGeoms.add(geometry);
    if (own) {
      const look = Array.isArray(material) ? material.map(lookOf) : lookOf(material);
      pieces.push({ geometry, matrix, look });
    } else {
      pieces.push({ geometry, matrix });
    }
  });
  const box = new Box3().setFromObject(upright, true);
  if (box.isEmpty()) {
    letGo({ pieces, box });
    disposeUnused(upright, new Set(), new Set(), new Set());
    throw new Error("there is nothing in it to be drawn");
  }
  disposeUnused(upright, keptGeoms, keptMats, keptTextures);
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
  readonly files: Files<Model>;

  /** `changed`: there is another one. */
  constructor(post: (m: EditorToHostMessage) => void, changed: () => void) {
    this.files = new Files("model", post, readModel, letGo, changed);
  }

  /** All that the world has are to be drawn. */
  keep(there: Record<string, string>): void {
    this.files.keep(there);
    for (const ref of Object.keys(there)) this.files.want(ref);
  }

  of({ asset, file }: WorldObject): Model | undefined {
    return this.files.get(asset ?? file ?? "");
  }
}
