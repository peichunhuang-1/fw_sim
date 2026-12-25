// Pure Canvas 2D software 3D perspective projector (zero WebGL2 dependency).

import { corners } from "../../shared/assembly";
import type { Vec3, WorldObject } from "../../shared/types";
import { assemblyOf, clamp, deg2rad, type EditorState, getObjBBox, isPartSelected, readCanvasTheme } from "./state";

type Projected = [number, number, number];

interface Face3d {
  proj: Projected[];
  depth: number;
  color: readonly number[];
  shade: number;
  stroke: string;
}

function project3d(canvas: HTMLCanvasElement, st: EditorState, x: number, y: number, z: number): Projected | null {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const { cam3d } = st;
  const cy = Math.cos(cam3d.yaw);
  const sy = Math.sin(cam3d.yaw);
  const cp = Math.cos(cam3d.pitch);
  const sp = Math.sin(cam3d.pitch);
  const ex = cam3d.tx + cam3d.dist * cp * cy;
  const ey = cam3d.ty + cam3d.dist * cp * sy;
  const ez = cam3d.tz + cam3d.dist * sp;

  let fx = cam3d.tx - ex;
  let fy = cam3d.ty - ey;
  let fz = cam3d.tz - ez;
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;

  let rx = fy;
  let ry = -fx;
  const rz = 0;
  const rl = Math.hypot(rx, ry) || 1;
  rx /= rl;
  ry /= rl;

  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  const dx = x - ex;
  const dy = y - ey;
  const dz = z - ez;
  const cx = dx * rx + dy * ry + dz * rz;
  const cy2 = dx * ux + dy * uy + dz * uz;
  const cz = dx * fx + dy * fy + dz * fz;
  if (cz <= 0.1) return null;
  const focal = Math.min(w, h) * 0.95;
  return [w / 2 + (cx / cz) * focal, h / 2 - (cy2 / cz) * focal, cz];
}

function draw3dLine(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  st: EditorState,
  a: [number, number, number],
  b: [number, number, number],
  color: string,
  width = 1,
): void {
  const pa = project3d(canvas, st, a[0], a[1], a[2]);
  const pb = project3d(canvas, st, b[0], b[1], b[2]);
  if (!pa || !pb) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(pa[0], pa[1]);
  ctx.lineTo(pb[0], pb[1]);
  ctx.stroke();
}

function buildBoxFaces(
  canvas: HTMLCanvasElement,
  st: EditorState,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  yawDeg: number,
  baseColor: readonly number[],
  strokeColor: string,
): Face3d[] {
  const r = deg2rad(yawDeg || 0);
  const c = Math.cos(r);
  const s = Math.sin(r);
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const local: [number, number, number][] = [
    [-hx, -hy, -hz],
    [hx, -hy, -hz],
    [hx, hy, -hz],
    [-hx, hy, -hz],
    [-hx, -hy, hz],
    [hx, -hy, hz],
    [hx, hy, hz],
    [-hx, hy, hz],
  ];
  const pts = local.map(([lx, ly, lz]): Vec3 => [cx + lx * c - ly * s, cy + lx * s + ly * c, cz + lz]);
  return boxFaces(canvas, st, pts, baseColor, strokeColor);
}

/** The faces of a box by its corners: four below, then the four above them. */
function boxFaces(
  canvas: HTMLCanvasElement,
  st: EditorState,
  pts: Vec3[],
  baseColor: readonly number[],
  strokeColor: string,
): Face3d[] {
  const quads: Array<{ idx: [number, number, number, number]; shade: number }> = [
    { idx: [4, 5, 6, 7], shade: 1.0 },
    { idx: [0, 3, 2, 1], shade: 0.5 },
    { idx: [0, 1, 5, 4], shade: 0.78 },
    { idx: [1, 2, 6, 5], shade: 0.88 },
    { idx: [2, 3, 7, 6], shade: 0.68 },
    { idx: [3, 0, 4, 7], shade: 0.72 },
  ];
  const out: Face3d[] = [];
  for (const q of quads) {
    const proj: Projected[] = [];
    let ok = true;
    for (const idx of q.idx) {
      const p = project3d(canvas, st, pts[idx][0], pts[idx][1], pts[idx][2]);
      if (!p) {
        ok = false;
        break;
      }
      proj.push(p);
    }
    if (!ok) continue;
    const depth = proj.reduce((acc, p) => acc + p[2], 0) / 4;
    out.push({ proj, depth, color: baseColor, shade: q.shade, stroke: strokeColor });
  }
  return out;
}

function shadeRgb(rgb: readonly number[], k: number): string {
  return `rgb(${rgb
    .slice(0, 3)
    .map((v) => Math.round(clamp(v * k, 0, 1) * 255))
    .join(",")})`;
}

export function draw3d(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, st: EditorState): void {
  const theme = readCanvasTheme();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.fillStyle = theme.bg3d;
  ctx.fillRect(0, 0, w, h);

  for (let i = -8; i <= 8; i++) {
    const col = i === 0 ? theme.gridMajor : theme.gridMinor;
    draw3dLine(ctx, canvas, st, [i, -8, 0], [i, 8, 0], col, 1);
    draw3dLine(ctx, canvas, st, [-8, i, 0], [8, i, 0], col, 1);
  }
  draw3dLine(ctx, canvas, st, [0, 0, 0.01], [2, 0, 0.01], "#d9534f", 2);
  draw3dLine(ctx, canvas, st, [0, 0, 0.01], [0, 2, 0.01], "#5cb85c", 2);
  draw3dLine(ctx, canvas, st, [0, 0, 0.01], [0, 0, 2], "#4ea1ff", 2);

  const snap = st.snapshot;
  if (!snap) return;

  const faces: Face3d[] = [];
  const labels: Array<{ x: number; y: number; text: string; color: string }> = [];
  const defaultStroke = "rgba(220,235,255,0.45)";

  const colorOf = (o: WorldObject): readonly number[] =>
    Array.isArray(o.color) && o.color.length >= 3 ? o.color : o.asset ? [0.36, 0.47, 0.72] : [0.25, 0.56, 0.77];
  for (const [name, o] of Object.entries(snap.objects)) {
    const bb = getObjBBox(st, name);
    const isSel = st.selected?.kind === "object" && st.selected.name === name;
    const assembly = assemblyOf(st, name);
    if (assembly) {
      let top = o.position[2];
      for (const part of assembly.parts) {
        const box = corners(part);
        const chosen = isSel && (st.selected?.part === undefined || isPartSelected(st, part.name));
        faces.push(...boxFaces(canvas, st, box, colorOf(part.spec), chosen ? theme.selection : defaultStroke));
        top = Math.max(top, ...box.map((p) => p[2]));
      }
      const lp = project3d(canvas, st, o.position[0], o.position[1], top + 0.15);
      if (lp) labels.push({ x: lp[0], y: lp[1], text: name, color: isSel ? theme.labelSelected : theme.label });
      continue;
    }
    const rgb = colorOf(o);
    const cz = o.asset || o.file ? o.position[2] + bb[2] / 2 : o.position[2];
    faces.push(
      ...buildBoxFaces(
        canvas,
        st,
        o.position[0],
        o.position[1],
        cz,
        bb[0],
        bb[1],
        bb[2],
        o.yaw ?? 0,
        rgb,
        isSel ? theme.selection : defaultStroke,
      ),
    );
    const lp = project3d(canvas, st, o.position[0], o.position[1], cz + bb[2] / 2 + 0.15);
    if (lp) labels.push({ x: lp[0], y: lp[1], text: name, color: isSel ? theme.labelSelected : theme.label });
  }

  for (const pc of snap.layoutPieces) {
    const rgb: readonly number[] =
      Array.isArray(pc.color) && pc.color.length >= 3 ? pc.color : pc.ground ? [0.3, 0.32, 0.36] : [0.45, 0.48, 0.55];
    const height = Math.max(pc.bbox[2], 0.01);
    const cz = pc.base ? pc.position[2] + height / 2 : pc.position[2];
    faces.push(
      ...buildBoxFaces(
        canvas,
        st,
        pc.position[0],
        pc.position[1],
        cz,
        pc.bbox[0],
        pc.bbox[1],
        height,
        pc.yaw || 0,
        rgb,
        defaultStroke,
      ),
    );
  }

  for (const [ns, r] of Object.entries(snap.robots)) {
    const isSel = st.selected?.kind === "robot" && st.selected.name === ns;
    faces.push(
      ...buildBoxFaces(
        canvas,
        st,
        r.position[0],
        r.position[1],
        r.position[2] + 0.2,
        0.55,
        0.42,
        0.35,
        r.yaw,
        [0.94, 0.58, 0.21],
        isSel ? theme.selection : defaultStroke,
      ),
    );
    const lp = project3d(canvas, st, r.position[0], r.position[1], r.position[2] + 0.55);
    if (lp) labels.push({ x: lp[0], y: lp[1], text: ns, color: isSel ? theme.labelSelected : theme.robotLabel });
  }

  faces.sort((a, b) => b.depth - a.depth);
  for (const f of faces) {
    ctx.fillStyle = shadeRgb(f.color, f.shade);
    ctx.strokeStyle = f.stroke;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(f.proj[0][0], f.proj[0][1]);
    for (let i = 1; i < f.proj.length; i++) ctx.lineTo(f.proj[i][0], f.proj[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  ctx.font = "11px sans-serif";
  ctx.textAlign = "center";
  for (const l of labels) {
    ctx.fillStyle = l.color;
    ctx.fillText(l.text, l.x, l.y);
  }
  ctx.textAlign = "left";
}
