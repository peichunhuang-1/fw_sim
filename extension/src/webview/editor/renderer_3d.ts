// The 3D preview, drawn by three.js: its depth buffer says what hides what, its controls move the eye.

import {
  AxesHelper,
  Box3,
  BoxGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  EdgesGeometry,
  GridHelper,
  Group,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import type { Vec3, WorldObject } from "../../shared/types";
import type { SelectionRef } from "../../shared/webview_protocol";
import type { Label } from "./labels";
import { drawLabels } from "./renderer_2d";
import {
  type CanvasTheme,
  deg2rad,
  type EditorState,
  isPartSelected,
  partsOf,
  rad2deg,
  readCanvasTheme,
} from "./state";

/** What there is to draw, 1 m wide and high about the origin; a cylinder of three's own stands along y. */
const SHAPES = {
  box: new BoxGeometry(),
  cylinder: new CylinderGeometry(0.5, 0.5, 1, 32).rotateX(Math.PI / 2),
  sphere: new SphereGeometry(0.5, 32, 16),
};
type Shape = keyof typeof SHAPES;
const SHAPE_NAMES = Object.keys(SHAPES) as Shape[];
const EDGES = {
  box: new EdgesGeometry(SHAPES.box),
  cylinder: new EdgesGeometry(SHAPES.cylinder, 30), // degrees: its rims, not each of its 32 sides
  sphere: new EdgesGeometry(SHAPES.sphere, 30),
};
const UNIT = new Box3(new Vector3(-0.5, -0.5, -0.5), new Vector3(0.5, 0.5, 0.5));
const UP = new Vector3(0, 0, 1);

interface Solid {
  /** The object or robot whose name is shown, one and the same for all its parts; none for a layout's piece. */
  of?: SelectionRef;
  shape: Shape;
  color: readonly number[];
  selected: boolean;
  /** Brings the shape to its size and place. */
  matrix: Matrix4;
}

/** `p`: where its middle is or, with `base`, the middle of its base. */
function placed(p: Vec3, q: Quaternion, size: Vec3, base: boolean): Matrix4 {
  const middle = new Vector3(0, 0, base ? size[2] / 2 : 0).applyQuaternion(q).add(new Vector3(...p));
  return new Matrix4().compose(middle, q, new Vector3(...size));
}
const turned = (yaw: number): Quaternion => new Quaternion().setFromAxisAngle(UP, deg2rad(yaw));

const colorOf = (o: WorldObject): readonly number[] => o.color ?? (o.asset ? [0.36, 0.47, 0.72] : [0.25, 0.56, 0.77]);

const isSelected = ({ selected }: EditorState, of: SelectionRef): boolean =>
  selected?.kind === of.kind && selected.name === of.name;

function solidsOf(st: EditorState): Solid[] {
  const snap = st.snapshot;
  if (!snap) return [];
  const objects = Object.keys(snap.objects).flatMap((name) => {
    const of: SelectionRef = { kind: "object", name };
    return partsOf(st, name).map((part): Solid => ({
      of,
      shape: part.spec.cylinder ? "cylinder" : part.spec.sphere ? "sphere" : "box",
      color: colorOf(part.spec),
      selected: isSelected(st, of) && (!st.selected?.part || isPartSelected(st, part.name)),
      matrix: placed(part.pose.p, new Quaternion(...part.pose.q), part.size, part.base),
    }));
  });
  const pieces = snap.layoutPieces.map(({ position, yaw, bbox: [x, y, z], base, round, color, ground }): Solid => ({
    shape: round ? "cylinder" : "box",
    color: color ?? (ground ? [0.3, 0.32, 0.36] : [0.45, 0.48, 0.55]),
    selected: false,
    matrix: placed(position, turned(yaw), [x, y, Math.max(z, 0.01)], base),
  }));
  const robots = Object.entries(snap.robots).map(([name, { position, yaw }]): Solid => ({
    of: { kind: "robot", name },
    shape: "box",
    color: [0.94, 0.58, 0.21],
    selected: isSelected(st, { kind: "robot", name }),
    matrix: placed([position[0], position[1], position[2] + 0.2], turned(yaw), [0.55, 0.42, 0.35], false),
  }));
  return [...objects, ...pieces, ...robots];
}

/** The edges of some solids, in one piece. */
function outlines(solids: Solid[], material: LineMaterial): LineSegments2 {
  const ends = solids.flatMap(({ shape, matrix }) => {
    const at = EDGES[shape].getAttribute("position").clone().applyMatrix4(matrix);
    return Array.from(at.array);
  });
  return new LineSegments2(new LineSegmentsGeometry().setPositions(ends), material);
}

export class Preview3d {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera();
  private readonly controls: OrbitControls;
  private readonly sight = new Raycaster();
  // faces a little further off than they are: their edges are seen on them
  private readonly faces = new MeshLambertMaterial({
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  private readonly edges = new LineMaterial({ color: 0xdcebff, transparent: true, opacity: 0.45, linewidth: 1 });
  private readonly selectedEdges = new LineMaterial({ linewidth: 2 });
  /** What the last show() made of the world. */
  private world = new Group();
  private solid: InstancedMesh[] = [];
  /** `spots`: where a name may stand, on the top of what it names. */
  private names: { of: SelectionRef; label: Omit<Label, "over">; spots: Vector3[] }[] = [];

  /** Draws on the canvas of `gl`, and the names on `front`, the canvas above it, which has the mouse. */
  constructor(
    gl: WebGL2RenderingContext,
    private readonly front: HTMLCanvasElement,
    private readonly ctx: CanvasRenderingContext2D,
  ) {
    this.renderer = new WebGLRenderer({ canvas: gl.canvas, context: gl });
    this.camera.up.copy(UP);
    this.camera.position.set(-7.3, -8.8, 8.6);
    this.controls = new OrbitControls(this.camera, front);
    Object.assign(this.controls, {
      minDistance: 2,
      maxDistance: 60,
      maxPolarAngle: Math.PI / 2 - 0.1, // the eye stays above the ground
      screenSpacePanning: false, // and what it looks at goes along it
      zoomSpeed: 2.3,
    } satisfies Partial<OrbitControls>);
    this.controls.target.set(0, 0, 0.5);
    this.controls.update();
    this.controls.saveState();
    this.controls.addEventListener("change", () => this.render());
    gl.canvas.addEventListener("webglcontextrestored", () => this.render());
    const sky = new HemisphereLight(0xffffff, 0x4d4d4d, 0.7 * Math.PI);
    sky.position.copy(UP);
    const sun = new DirectionalLight(0xffffff, 0.37 * Math.PI);
    sun.position.set(5, -3, 8);
    this.scene.add(sky, sun, this.world);
  }

  /** The world as it is now. */
  show(st: EditorState): void {
    const theme = readCanvasTheme();
    this.scene.background = new Color(theme.bg3d);
    this.selectedEdges.color.set(theme.selection);
    this.clear();
    const solids = solidsOf(st);
    this.solid = SHAPE_NAMES.map((shape) => this.meshOf(shape, solids));
    this.names = this.namesOf(st, solids, theme);
    const grid = new GridHelper(16, 16, theme.gridMajor, theme.gridMinor).rotateX(Math.PI / 2);
    grid.renderOrder = -1; // the ground is behind all that is on it, a floor of a millimetre too
    grid.material.depthWrite = false;
    const axes = new AxesHelper(2).setColors(new Color("#d9534f"), new Color("#5cb85c"), new Color("#4ea1ff"));
    axes.position.z = 0.01;
    this.world.add(grid, axes, ...this.solid);
    for (const [selected, material] of [
      [false, this.edges],
      [true, this.selectedEdges],
    ] as const) {
      const some = solids.filter((s) => s.selected === selected);
      if (some.length) this.world.add(outlines(some, material));
    }
    this.controls.enabled = true;
    this.render();
  }

  /** The plan is shown instead. */
  hide(): void {
    this.controls.enabled = false;
  }

  /** Looks at it from where it did at first. */
  reset(): void {
    this.controls.reset();
  }

  private clear(): void {
    for (const it of this.world.children) {
      if (it instanceof LineSegments2) it.geometry.dispose();
      else (it as InstancedMesh | GridHelper | AxesHelper).dispose();
    }
    this.world.clear();
  }

  private meshOf(shape: Shape, solids: Solid[]): InstancedMesh {
    const some = solids.filter((s) => s.shape === shape);
    const mesh = new InstancedMesh(SHAPES[shape], this.faces, some.length);
    const color = new Color();
    some.forEach(({ matrix, color: [r, g, b] }, i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, color.setRGB(r, g, b, SRGBColorSpace));
    });
    mesh.userData.of = some.map((s) => s.of);
    return mesh;
  }

  private namesOf(st: EditorState, solids: Solid[], theme: CanvasTheme): typeof this.names {
    return [...new Set(solids.map((s) => s.of))].flatMap((of) => {
      if (!of) return [];
      const own = solids.filter((s) => s.of === of);
      const around = new Box3();
      for (const { matrix } of own) around.union(UNIT.clone().applyMatrix4(matrix));
      const middle = around.getCenter(new Vector3()).setZ(around.max.z);
      const further = own.flatMap(({ matrix }) =>
        [-0.35, 0.35].flatMap((x) => [-0.35, 0.35].map((y) => new Vector3(x, y, 0.5).applyMatrix4(matrix))),
      );
      const first = isSelected(st, of);
      const color = first ? theme.labelSelected : of.kind === "robot" ? theme.robotLabel : theme.label;
      return [{ of, label: { text: of.name, color, font: "11px sans-serif", first }, spots: [middle, ...further] }];
    });
  }

  /** Whether something else is between the eye and a point of `of`. */
  private hidden(point: Vector3, of: SelectionRef): boolean {
    const { ray } = this.sight;
    ray.origin.copy(this.camera.position);
    ray.direction.subVectors(point, ray.origin).normalize();
    this.sight.far = ray.origin.distanceTo(point) - 0.02;
    return this.sight
      .intersectObjects(this.solid, false)
      .some(({ object, instanceId }) => object.userData.of[instanceId ?? -1] !== of);
  }

  private render(): void {
    if (!this.controls.enabled) return;
    const { renderer, camera, controls, front, ctx } = this;
    const [w, h, dpr] = [front.clientWidth, front.clientHeight, window.devicePixelRatio || 1];
    const now = renderer.domElement;
    if (now.width !== Math.floor(w * dpr) || now.height !== Math.floor(h * dpr)) {
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
    }
    camera.aspect = w / h;
    camera.fov = 2 * rad2deg(Math.atan(h / (1.9 * Math.min(w, h))));
    // as far off as the scene allows: the depth buffer tells the more finely what lies on what
    camera.near = controls.getDistance() / 50;
    camera.far = 1000;
    camera.updateProjectionMatrix();
    renderer.render(this.scene, camera);
    ctx.clearRect(0, 0, w, h);
    const labels = this.names.flatMap(({ of, label, spots }): Label[] => {
      const inView = spots.filter((p) => {
        const { x, y, z } = p.clone().project(camera);
        return Math.abs(x) < 1 && Math.abs(y) < 1 && Math.abs(z) < 1;
      });
      const at = inView.find((p) => !this.hidden(p, of)) ?? (label.first ? inView[0] : undefined);
      if (!at) return [];
      const { x, y } = at.clone().project(camera);
      return [{ ...label, over: [[((x + 1) * w) / 2, ((1 - y) * h) / 2]] }];
    });
    drawLabels(ctx, labels, readCanvasTheme().bg3d, 1); // what is higher up is another thing, further off
  }
}
