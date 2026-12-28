// Model files for the tests, made of boxes, and pictures to go on them.

import * as fs from "node:fs";
import * as path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { BoxGeometry } from "three";
import type { Vec3 } from "../src/shared/types";

/** A picture of one colour (0 to 255), 1 × 1 px. */
export function png(color: Vec3): Buffer {
  const u32 = (v: number) => Buffer.from([v >>> 24, v >>> 16, v >>> 8, v]);
  const chunk = (type: string, ...data: number[]) => {
    const body = Buffer.from([...Buffer.from(type), ...data]);
    return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
  };
  const pixels = deflateSync(Buffer.from([0, ...color]));
  const head = [...u32(1), ...u32(1), 8, 2, 0, 0, 0]; // its size, 8 bits of red, green and blue each
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", ...head),
    chunk("IDAT", ...pixels),
    chunk("IEND"),
  ]);
}

export interface Block {
  /** Two of its corners as the file has them: in a glTF y is up. */
  from: Vec3;
  to: Vec3;
  /** Its colour (0 to 1), or a picture that is all over it. */
  look?: Vec3 | Buffer;
  /** What the file says to multiply it by: below 0 it is mirrored. */
  scale?: Vec3;
}

const geometryOf = ({ from, to }: Block): BoxGeometry => {
  const size = to.map((v, i) => v - from[i]) as Vec3;
  const geometry = new BoxGeometry(...size);
  return geometry.translate(...(to.map((v, i) => (v + from[i]) / 2) as Vec3));
};

/** A .glb of some blocks. */
export function glb(blocks: Block[]): Buffer {
  const parts: Buffer[] = [];
  const [bufferViews, accessors, images]: object[][] = [[], [], []];
  const put = (data: Buffer): number => {
    const byteOffset = parts.reduce((sum, part) => sum + part.length, 0);
    parts.push(data, Buffer.alloc(-data.length & 3));
    return bufferViews.push({ buffer: 0, byteOffset, byteLength: data.length }) - 1;
  };
  const accessor = (numbers: number[], type: string, more: object = {}): number => {
    const bufferView = put(Buffer.from(new Float32Array(numbers).buffer));
    const count = numbers.length / { VEC2: 2, VEC3: 3 }[type]!;
    return accessors.push({ bufferView, componentType: 5126, count, type, ...more }) - 1;
  };
  const materials = blocks.map(({ look = [1, 1, 1] }) => {
    const metal = { metallicFactor: 1, roughnessFactor: 0.2 }; // as many files have it
    if (!Buffer.isBuffer(look)) return { pbrMetallicRoughness: { ...metal, baseColorFactor: [...look, 1] } };
    const index = images.push({ bufferView: put(look), mimeType: "image/png" }) - 1;
    return { pbrMetallicRoughness: { ...metal, baseColorTexture: { index } } };
  });
  const meshes = blocks.map((block, material) => {
    const { index, attributes } = geometryOf(block);
    const triangles = put(Buffer.from(new Uint16Array(index!.array).buffer));
    const indices = accessors.push({
      ...{ bufferView: triangles, componentType: 5123, count: index!.count, type: "SCALAR" },
    });
    const { position, normal, uv } = attributes;
    return {
      primitives: [
        {
          attributes: {
            POSITION: accessor([...position.array], "VEC3", { min: block.from, max: block.to }),
            NORMAL: accessor([...normal.array], "VEC3"),
            TEXCOORD_0: accessor([...uv.array], "VEC2"),
          },
          indices: indices - 1,
          material,
        },
      ],
    };
  });
  const nodes = blocks.map(({ scale }, mesh) => ({ mesh, ...(scale ? { scale } : {}) }));
  const byteLength = parts.reduce((sum, part) => sum + part.length, 0);
  const json = JSON.stringify({
    asset: { version: "2.0" },
    ...{ scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews },
    ...(images.length ? { images, textures: images.map((_, source) => ({ source })) } : {}),
    buffers: [{ byteLength }],
  });
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data]);
  };
  const body = Buffer.concat([
    chunk("JSON", Buffer.from(json.padEnd(json.length + (-json.length & 3)))),
    chunk("BIN\0", Buffer.concat(parts)),
  ]);
  const head = Buffer.alloc(12);
  head.write("glTF");
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}

/** The same as an .obj. */
export function obj(blocks: Block[]): string {
  let count = 0;
  return blocks
    .map((block) => {
      const { index, attributes } = geometryOf(block);
      const points = Array.from({ length: attributes.position.count }, (_, i) =>
        [0, 1, 2].map((axis) => attributes.position.array[3 * i + axis]).join(" "),
      );
      const faces = Array.from({ length: index!.count / 3 }, (_, i) =>
        [0, 1, 2].map((corner) => index!.array[3 * i + corner] + 1 + count).join(" "),
      );
      count += points.length;
      return [...points.map((p) => `v ${p}`), ...faces.map((f) => `f ${f}`)].join("\n");
    })
    .join("\n");
}

/** What a file begins with to be one of its kind, where its format says so: one that does not is none, and the page
 * cannot but show it as a box (fixlib/desk's and fixlib/road's models are such, on purpose). */
const SIGNATURES: Record<string, string> = {
  ".glb": "glTF",
  ".usdc": "PXR-USDC",
  ".usda": "#usda",
  ".usdz": "PK\u0003\u0004",
  ".ply": "ply",
  ".png": "\u0089PNG",
};

/** Whether a file is none of the kind its name says, by what it begins with; one of a kind without a mark is taken to
 * be what it says. */
export function isNoneOfItsKind(file: string): boolean {
  const sign = SIGNATURES[path.extname(file).toLowerCase()];
  if (!sign) return false;
  const head = Buffer.alloc(sign.length);
  const fd = fs.openSync(file, "r");
  try {
    return fs.readSync(fd, head, 0, sign.length, 0) < sign.length || head.toString("latin1") !== sign;
  } finally {
    fs.closeSync(fd);
  }
}
