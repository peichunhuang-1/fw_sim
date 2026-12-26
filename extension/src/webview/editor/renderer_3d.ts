// The 3D preview, drawn by three.js: its depth buffer says what hides what, its controls move the eye. What is selected
// has the same grips as on the plan, and arrows and rings; every other drag is the eye's.

import {
  AxesHelper,
  Box3,
  Color,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  type InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
  type Object3D,
  PerspectiveCamera,
  Plane,
  Quaternion,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { VIEW_ASPECT } from "../../shared/constants";
import { making, moversOf } from "../../shared/handles";
import type { Vec3, WorldView } from "../../shared/types";
import { same, type ThingRef } from "../../shared/webview_protocol";
import { type Eye, GAP, type GripsOver, type Handle } from "./grips";
import { Hand, type HandDeps } from "./hand";
import type { Label, Point } from "./labels";
import { FACES, type Models } from "./models";
import { labelOf, type Names } from "./names";
import type { Shown } from "./shown";
import { SIGNS } from "./signs";
import {
  asDrawn,
  asShape,
  Cover,
  type Found,
  foundOn,
  meshesOf,
  outlines,
  signOf,
  type Solid,
  solidsOf,
  UNIT,
} from "./solids";
import { type CanvasTheme, deg2rad, type EditorState, isSelected, movable, rad2deg, readCanvasTheme } from "./state";

const UP = new Vector3(0, 0, 1);
const MARKS = 1; // the layer of what is drawn to edit the world by, and is no part of it: a view does not see it
/** From how a camera is turned here, looking along -z with y up, to how a view is, along x with z up. */
const AS_VIEW = new Quaternion().setFromRotationMatrix(
  new Matrix4().makeBasis(new Vector3(0, -1, 0), UP, new Vector3(-1, 0, 0)),
);
const ARROW = 90; // px, how long the arrows are
const RING = 75; // px, the radius of the rings

/** What stands for a thing in the preview, as large as it is seen from there. */
interface Sign {
  ref: ThingRef;
  of: Group;
}

/** What a view sees, and the canvas that shows it. */
export interface Look {
  of: ThingRef;
  on: HTMLCanvasElement;
}

/** A name, and where it may stand: on the top of what it names. */
interface Named {
  ref: ThingRef;
  label: Omit<Label, "over">;
  spots: Vector3[];
}

/** How many pixels of the screen an element takes. */
function pixelsOf({ clientWidth, clientHeight }: HTMLElement): { width: number; height: number } {
  const dpr = window.devicePixelRatio || 1;
  return { width: Math.floor(clientWidth * dpr), height: Math.floor(clientHeight * dpr) };
}

export class Preview3d {
  readonly eye: Eye = {
    project: (p) => {
      const { x, y, z } = new Vector3(...p).project(this.camera);
      const { clientWidth: w, clientHeight: h } = this.canvas;
      return Math.abs(z) < 1 ? [((x + 1) * w) / 2, ((1 - y) * h) / 2] : undefined;
    },
    scaleAt: (p) => {
      const depth = -new Vector3(...p).applyMatrix4(this.camera.matrixWorldInverse).z;
      return this.canvas.clientHeight / (2 * depth * Math.tan((this.camera.fov * Math.PI) / 360));
    },
    sight: (at) => {
      const { origin, direction } = this.lookThrough(at).ray;
      return { from: origin.toArray(), way: direction.toArray() };
    },
  };
  readonly hand: Hand;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera();
  private readonly viewer = new PerspectiveCamera(50, VIEW_ASPECT, 0.05, 1000);
  private readonly controls: OrbitControls;
  private readonly sight = new Raycaster();
  private readonly faces = new MeshLambertMaterial(FACES);
  private readonly edges = new LineMaterial({ color: 0xdcebff, transparent: true, opacity: 0.45, linewidth: 1 });
  private readonly selectedEdges = new LineMaterial({ linewidth: 2 });
  /** What the last show() made of the world. */
  private drawn = new Group();
  private meshes: InstancedMesh[] = [];
  /** The boxes of what is drawn as its model, only for the mouse to find: a click may just miss a thin leg. */
  private boxes: InstancedMesh[] = [];
  private cover = new Cover([]);
  private signs: Sign[] = [];
  private named: Named[] = [];
  private theme: CanvasTheme = readCanvasTheme();

  /** Draws on the canvas of `gl`, with the grips and the names above it, things as their models where these are here. */
  constructor(
    gl: WebGL2RenderingContext,
    private readonly names: Names,
    private readonly grips: GripsOver,
    private readonly models: Models,
    private readonly st: EditorState,
    deps: HandDeps,
  ) {
    const canvas = (this.canvas = gl.canvas as HTMLCanvasElement);
    this.renderer = new WebGLRenderer({ canvas, context: gl });
    for (const { layers } of [this.camera, this.sight]) layers.enable(MARKS);
    this.camera.up.copy(UP);
    this.camera.position.set(-7.3, -8.8, 8.6);
    this.controls = new OrbitControls(this.camera, canvas);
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
    canvas.addEventListener("webglcontextrestored", () => this.render());
    const sky = new HemisphereLight(0xffffff, 0x4d4d4d, 0.7 * Math.PI);
    sky.position.copy(UP);
    const sun = new DirectionalLight(0xffffff, 0.37 * Math.PI);
    sun.position.set(5, -3, 8);
    this.scene.add(sky, sun, this.drawn);
    this.hand = new Hand(
      {
        el: canvas,
        eye: this.eye,
        found: (world, at) => this.pick(world, at),
        begin: (world, at, ev) => ({
          cursor: "grabbing", // a drag is the controls'
          ...(ev.button ? {} : { click: () => this.hand.click(world, at, ev) }),
        }),
        hover: () => "grab",
      },
      grips,
      st,
      deps,
    );
    // a press on a grip is not one of the controls': they hear of it below
    const keep = (ev: PointerEvent) => {
      if (ev.target === canvas && !ev.button && this.grips.of(this.hand.at(ev))) ev.stopPropagation();
    };
    canvas.parentElement?.addEventListener("pointerdown", keep, { capture: true });
  }

  // ---------------------------------------------------------------------------------------------------- drawing

  /** Shows the world as it is now; `look`: and what a view sees of it. */
  show(look?: Look): void {
    this.build();
    if (look) this.look(look);
    this.controls.enabled = true;
    this.render();
  }

  /** The plan is shown instead; `look`: what a view sees is all the same. */
  hide(look?: Look): void {
    this.controls.enabled = false;
    if (!look) return;
    this.build();
    this.look(look);
  }

  private build(): void {
    const { st } = this;
    const { world } = st;
    const theme = (this.theme = readCanvasTheme());
    this.scene.background = new Color(theme.bg3d);
    this.selectedEdges.color.set(theme.selection);
    this.clear();
    this.models.keep(world?.snapshot.files.model ?? {});
    const solids = world ? solidsOf(st, world, this.models) : [];
    this.meshes = meshesOf(solids, asDrawn, this.faces);
    this.boxes = meshesOf(
      solids.filter((s) => s.model),
      asShape,
      this.faces,
    );
    this.cover = new Cover(solids);
    this.signs = (world?.things() ?? []).flatMap((ref) => {
      const of = world && signOf(ref, world, isSelected(st, ref) ? this.selectedEdges : undefined);
      return of ? [{ ref, of }] : [];
    });
    this.named = world ? this.nameAll(world, solids) : [];
    const grid = new GridHelper(16, 16, theme.gridMajor, theme.gridMinor).rotateX(Math.PI / 2);
    grid.renderOrder = -1; // the ground is behind all that is on it, a floor of a millimetre too
    grid.material.depthWrite = false;
    const axes = new AxesHelper(2).setColors(new Color("#d9534f"), new Color("#5cb85c"), new Color("#4ea1ff"));
    axes.position.z = 0.01;
    const selected = solids.filter((s) => s.selected);
    const shapes = solids.filter((s) => !s.selected && !s.model);
    const lines = [
      ...(selected.length ? [outlines(selected, this.selectedEdges)] : []),
      ...(shapes.length ? [outlines(shapes, this.edges)] : []),
    ];
    for (const { layers } of [axes, ...lines]) layers.set(MARKS);
    this.drawn.add(grid, axes, ...this.meshes, ...this.signs.map(({ of }) => of), ...lines);
  }

  /** Looks at it from where it did at first. */
  reset(): void {
    this.controls.reset();
  }

  /** The eye goes along until it looks at that point, from the same side and as far off. */
  lookAt(p: Vec3): void {
    const by = new Vector3(...p).sub(this.controls.target);
    this.controls.target.add(by);
    this.camera.position.add(by);
    this.controls.update();
  }

  /** Lets go of what the last show() made; what the signs are made of stays. */
  private clear(): void {
    for (const it of this.drawn.children) {
      if (it instanceof LineSegments2) it.geometry.dispose();
      else if (!(it instanceof Group)) (it as InstancedMesh | GridHelper | AxesHelper).dispose();
    }
    this.drawn.clear();
  }

  private nameAll(world: Shown, solids: Solid[]): Named[] {
    const byThing = new Map<string, Solid[]>();
    for (const solid of solids) {
      const key = `${solid.ref.kind} ${solid.ref.name}`;
      byThing.set(key, [...(byThing.get(key) ?? []), solid]);
    }
    const label = (ref: ThingRef) => labelOf(this.st, world, ref, this.theme);
    const ofSigns = this.signs.map(({ ref, of }) => ({ ref, label: label(ref), spots: [of.position] }));
    const ofSolids = [...byThing.values()].map((own): Named => {
      const [{ ref }] = own;
      const around = new Box3();
      for (const { matrix } of own) around.union(UNIT.clone().applyMatrix4(matrix));
      const middle = around.getCenter(new Vector3()).setZ(around.max.z);
      const further = own.flatMap(({ matrix }) =>
        [-0.35, 0.35].flatMap((x) => [-0.35, 0.35].map((y) => new Vector3(x, y, 0.5).applyMatrix4(matrix))),
      );
      return { ref, label: label(ref), spots: [middle, ...further] };
    });
    return [...ofSolids, ...ofSigns];
  }

  /** How large a sign is seen from here, in metres: from far off larger than what it stands for. */
  private sizeOf({ ref, of }: Sign): number {
    const { size, least } = SIGNS[ref.kind] ?? { size: 1, least: 0 };
    return Math.max(size, least / this.eye.scaleAt(of.position.toArray()));
  }

  /** What a view sees, on that canvas: WebGL has but the one here, so it is drawn in a corner of that and copied, before
   * anything else is drawn there. */
  private look({ of, on }: Look): void {
    const { renderer, viewer, canvas, st } = this;
    if (!st.world) return;
    const { p, q } = st.world.pose(of);
    const { fov } = st.world.entry(of) as WorldView;
    viewer.fov = 2 * rad2deg(Math.atan(Math.tan(deg2rad(fov) / 2) / VIEW_ASPECT)); // three's is from top to bottom
    viewer.updateProjectionMatrix();
    viewer.position.set(...p);
    viewer.quaternion.set(...q).multiply(AS_VIEW);
    for (const sign of this.signs) sign.of.scale.setScalar(SIGNS[sign.ref.kind]?.size ?? 1); // as in the world
    const { width, height } = Object.assign(on, pixelsOf(on));
    if (canvas.width < width || canvas.height < height) this.fit(on);
    const ratio = renderer.getPixelRatio(); // it counts in the page's
    const corner = [0, 0, width / ratio, height / ratio] as const;
    renderer.setScissorTest(true);
    renderer.setScissor(...corner);
    renderer.setViewport(...corner);
    renderer.render(this.scene, viewer);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, canvas.width / ratio, canvas.height / ratio);
    on.getContext("2d")?.drawImage(canvas, 0, canvas.height - height, width, height, 0, 0, width, height);
  }

  /** What is drawn is as large as that is on the page. */
  private fit(el: HTMLElement): void {
    const { width, height } = pixelsOf(el);
    if (this.canvas.width === width && this.canvas.height === height) return;
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    this.renderer.setSize(el.clientWidth, el.clientHeight, false);
  }

  private render(): void {
    if (!this.controls.enabled) return;
    const { renderer, camera, controls, canvas } = this;
    this.fit(canvas);
    const [w, h] = [canvas.clientWidth, canvas.clientHeight];
    camera.aspect = w / h;
    camera.fov = 2 * rad2deg(Math.atan(h / (1.9 * Math.min(w, h))));
    // as far off as the scene allows: the depth buffer tells the more finely what lies on what
    camera.near = controls.getDistance() / 50;
    camera.far = 1000;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    for (const sign of this.signs) sign.of.scale.setScalar(this.sizeOf(sign));
    renderer.render(this.scene, camera);
    this.showGrips();
    this.writeNames();
  }

  /** The names, above what they name. */
  private writeNames(): void {
    this.names.clear();
    const labels = this.named.flatMap(({ ref, label, spots }): Label[] => {
      const inView = spots.flatMap((spot) => {
        const at = this.eye.project(spot.toArray());
        const { clientWidth: w, clientHeight: h } = this.canvas;
        return at && at[0] > 0 && at[0] < w && at[1] > 0 && at[1] < h ? [{ spot, at }] : [];
      });
      const isSeen = ({ spot }: { spot: Vector3 }) => !this.cover.hides(spot, this.camera.position, ref);
      const seen = inView.find(isSeen) ?? (label.first ? inView[0] : undefined);
      if (!seen) return [];
      const [x, y] = seen.at;
      const sign = this.signs.find((it) => same(it.ref, ref));
      const over: Point[] = [[x, sign ? y - this.sizeOf(sign) * this.eye.scaleAt(seen.spot.toArray()) : y]];
      return [{ ...label, over, ...(label.first ? { clear: this.grips.lines } : {}) }];
    });
    this.names.write(labels, this.theme.bg3d, 1); // what is higher up is another thing, further off
  }

  // -------------------------------------------------------------------------------------------------- the mouse

  private lookThrough([x, y]: Point): Raycaster {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    this.sight.far = Infinity;
    this.sight.setFromCamera(new Vector2((2 * x) / w - 1, 1 - (2 * y) / h), this.camera);
    return this.sight;
  }

  /** What the line of sight goes through, the nearest first. */
  private found(some: Object3D[]): Found[] {
    return this.sight
      .intersectObjects(some, true)
      .flatMap(({ object, instanceId = 0 }) => foundOn.get(object)?.[instanceId] ?? []);
  }

  /** What a click there is on; what is locked is as if it were not there. */
  private pick(world: Shown, at: Point): Found | undefined {
    this.lookThrough(at);
    const free = (some: Object3D[]) => this.found(some).find(({ ref }) => !world.isLocked(ref));
    return free([...this.meshes, ...this.signs.map(({ of }) => of)]) ?? free(this.boxes);
  }

  /** The place in the world that an event is on: of what is there, or of the ground. */
  pointOf(ev: MouseEvent): Point {
    const { ray } = this.lookThrough(this.hand.at(ev));
    const [on] = this.sight.intersectObjects(this.meshes, false);
    const { x, y } = on?.point ?? ray.intersectPlane(new Plane(UP), new Vector3()) ?? this.controls.target;
    return [x, y];
  }

  /** What there is to take hold of, by the tool that is chosen. */
  private showGrips(): void {
    const { st, hand, eye, grips, theme } = this;
    const { world, part, tool, selected } = st;
    const refs = movable(st);
    const [ref] = refs;
    if (!world || !ref) return grips.show([], [], eye, theme);
    const own = selected.length > 1 ? undefined : world.grips(ref, part, GAP / eye.scaleAt(world.pose(ref).p));
    const { lines = [] } = own ?? {};
    if (tool === "shape") {
      const all = (own?.grips ?? []).map((grip): Handle => ({ grip, take: (at) => hand.pull(world, grip, at) }));
      return grips.show(all, lines, eye, theme);
    }
    const ofPart = part === undefined ? undefined : world.partStand(ref, part);
    const stand = ofPart?.stand ?? world.stand(refs);
    if (!stand || !eye.project(stand.pose.p)) return grips.show([], lines, eye, theme);
    const size = (tool === "move" ? ARROW : RING) / eye.scaleAt(stand.pose.p);
    const movers = moversOf(stand, tool, size, this.camera.position.toArray());
    const all = movers.map((grip): Handle => {
      if (!ofPart) return { grip, take: (at) => hand.lead(world, grip, stand.pose, at) };
      return { grip, take: (at) => hand.pull(world, making(grip, ofPart.put), at) };
    });
    grips.show(all, lines, eye, theme);
  }
}
