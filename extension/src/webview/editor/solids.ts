// What the 3D preview draws of a world: boxes, cylinders and balls as large and where they are, and the signs of what has
// no shape there.

import {
  Box3,
  BoxGeometry,
  Color,
  CylinderGeometry,
  EdgesGeometry,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  Quaternion,
  Raycaster,
  Shape as Outline,
  SphereGeometry,
  SRGBColorSpace,
  Vector2,
  Vector3,
} from "three";
import type { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import type { Quat } from "../../shared/pose";
import type { Vec3 } from "../../shared/types";
import { same, type ThingKind, type ThingRef } from "../../shared/webview_protocol";
import type { Point } from "./labels";
import type { Shown } from "./shown";
import { SIGNS } from "./signs";
import { colorOf, type EditorState, isPartSelected, isSelected } from "./state";

/** 1 m wide and high about the origin; a cylinder of three's own stands along y. */
const SHAPES = {
  box: new BoxGeometry(),
  cylinder: new CylinderGeometry(0.5, 0.5, 1, 32).rotateX(Math.PI / 2),
  sphere: new SphereGeometry(0.5, 32, 16),
};
type Shape = keyof typeof SHAPES;
const SHAPE_NAMES = Object.keys(SHAPES) as Shape[];
const RIMS = 30; // degrees between two faces with an edge to be seen: not each of the sides of something round
const EDGES = {
  box: new EdgesGeometry(SHAPES.box),
  cylinder: new EdgesGeometry(SHAPES.cylinder, RIMS),
  sphere: new EdgesGeometry(SHAPES.sphere, RIMS),
};
export const UNIT = new Box3(new Vector3(-0.5, -0.5, -0.5), new Vector3(0.5, 0.5, 0.5));

/** What the mouse finds: a thing, and which part of it. */
export interface Found {
  ref: ThingRef;
  part: string;
}
/** What a mesh is of; one of several shapes has as many. */
export const foundOn = new WeakMap<object, Found[]>();

export interface Solid extends Found {
  shape: Shape;
  color: readonly number[];
  selected: boolean;
  /** Brings the shape to its size and place. */
  matrix: Matrix4;
}

/** `p`: where its middle is or, with `base`, the middle of its base. */
function placed(p: Vec3, q: Quat, [x, y, z]: Vec3, base: boolean): Matrix4 {
  const turn = new Quaternion(...q);
  const middle = new Vector3(0, 0, base ? z / 2 : 0).applyQuaternion(turn).add(new Vector3(...p));
  return new Matrix4().compose(middle, turn, new Vector3(x, y, Math.max(z, 0.01))); // a plane has no height
}

export function solidsOf(st: EditorState, world: Shown): Solid[] {
  return world.things().flatMap((ref) => {
    const selected = isSelected(st, ref);
    return world.assembly(ref).parts.map((part): Solid => ({
      ref,
      part: part.name,
      shape: part.spec.cylinder ? "cylinder" : part.spec.sphere ? "sphere" : "box",
      color: colorOf(world, part.spec),
      selected: selected && (!st.part || isPartSelected(st, part.name)),
      matrix: placed(part.pose.p, part.pose.q, part.size, part.base),
    }));
  });
}

/** One mesh for all that are of one shape. */
export function meshesOf(solids: Solid[], material: Material): InstancedMesh[] {
  return SHAPE_NAMES.map((shape) => {
    const some = solids.filter((s) => s.shape === shape);
    const mesh = new InstancedMesh(SHAPES[shape], material, some.length);
    const color = new Color();
    some.forEach(({ matrix, color: [r, g, b] }, i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, color.setRGB(r, g, b, SRGBColorSpace));
    });
    foundOn.set(mesh, some);
    return mesh;
  });
}

/** What solids are in the way of: asked for every name each time that the eye moves, so what is nowhere near a line of
 * sight is passed over at once. */
export class Cover {
  /** The middle of each, and how far it goes from there. */
  private readonly around: Float64Array;
  private readonly probe = new Mesh();
  private readonly sight = new Raycaster();

  constructor(private readonly solids: Solid[]) {
    this.around = new Float64Array(solids.length * 4);
    const [middle, size, turn] = [new Vector3(), new Vector3(), new Quaternion()];
    solids.forEach(({ matrix }, i) => {
      matrix.decompose(middle, turn, size);
      this.around.set([middle.x, middle.y, middle.z, size.length() / 2], 4 * i);
    });
    this.probe.matrixAutoUpdate = false;
  }

  /** Whether something else is between the eye and a point of a thing. */
  hides(point: Vector3, eye: Vector3, ref: ThingRef): boolean {
    const { around, solids, probe, sight } = this;
    const { x, y, z } = eye;
    const way = sight.ray.direction.subVectors(point, eye);
    sight.ray.origin.copy(eye);
    sight.far = way.length() - 0.02;
    way.normalize();
    for (let i = 0; i < solids.length; i++) {
      const r = around[4 * i + 3];
      const dx = around[4 * i] - x;
      const dy = around[4 * i + 1] - y;
      const dz = around[4 * i + 2] - z;
      const along = dx * way.x + dy * way.y + dz * way.z;
      if (along < -r || along > sight.far + r || dx * dx + dy * dy + dz * dz - along * along > r * r) continue;
      const { shape, matrix, ref: other } = solids[i];
      if (same(other, ref)) continue;
      probe.geometry = SHAPES[shape];
      probe.matrixWorld = matrix;
      if (sight.intersectObject(probe).length) return true;
    }
    return false;
  }
}

/** The edges of some solids, in one piece. */
export function outlines(solids: Solid[], material: LineMaterial): LineSegments2 {
  const ends = solids.flatMap(({ shape, matrix }) => {
    const at = EDGES[shape].getAttribute("position").clone().applyMatrix4(matrix);
    return Array.from(at.array);
  });
  return new LineSegments2(new LineSegmentsGeometry().setPositions(ends), material);
}

// ---------------------------------------------------------------------------------------------------- the signs

/** A sign as something solid: that of the plan, as thick as it says, and what is drawn on it on both of its faces. */
function solidSign(kind: ThingKind) {
  const sign = SIGNS[kind];
  if (!sign) return undefined;
  const [low, high] = sign.thick;
  const extruded = (points: Point[], more: number) =>
    new ExtrudeGeometry(new Outline(points.map(([x, y]) => new Vector2(x, y))), {
      depth: high - low + 2 * more,
      bevelEnabled: false,
    }).translate(0, 0, low - more);
  const body = extruded(sign.outline, 0);
  return {
    body,
    mark: extruded(sign.mark, 0.02),
    edges: new LineSegmentsGeometry().fromEdgesGeometry(new EdgesGeometry(body, RIMS)),
    fill: new MeshLambertMaterial({ color: sign.fill }),
    ink: new MeshLambertMaterial({ color: sign.ink }),
  };
}
const SOLID_SIGNS = { robot: solidSign("robot"), view: solidSign("view") };

/** The sign of a thing that has one, 1 large. */
export function signOf(ref: ThingRef, world: Shown, edges: LineMaterial | undefined): Group | undefined {
  const sign = ref.kind === "robot" || ref.kind === "view" ? SOLID_SIGNS[ref.kind] : undefined;
  if (!sign) return undefined;
  const { p, q } = world.pose(ref);
  const group = new Group();
  group.position.set(...p);
  group.quaternion.set(...q);
  const body = new Mesh(sign.body, sign.fill);
  foundOn.set(body, [{ ref, part: ref.name }]);
  group.add(body, new Mesh(sign.mark, sign.ink));
  if (edges) group.add(new LineSegments2(sign.edges, edges));
  return group;
}
