// 2D Top-Down orthographic CAD canvas renderer for the World Editor webview. Without WebGL, which a VS Code without
// hardware acceleration does not have: the world is edited here, so this must work everywhere.

import { type Assembly, outline } from "../../shared/assembly";
import type { WorldObject } from "../../shared/types";
import { type Label, placeLabels, type Point } from "./labels";
import {
  assemblyOf,
  type CanvasTheme,
  colorCss,
  deg2rad,
  type EditorState,
  footprint,
  fromBelow,
  getObjBBox,
  handlePos2d,
  handleRadius,
  isPartSelected,
  readCanvasTheme,
  screenToWorld,
  worldToScreen,
} from "./state";

const fillOf = (o: WorldObject): string =>
  o.asset ? "#5b79b8" : o.file ? "#4a8c8f" : o.group ? "#3f8f8b" : colorCss(o.color, "#3f8fc4");

/** The parts of a group, or of what a joint moves, where they are at the start; and the hinges of what is selected. */
function drawAssembly(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  st: EditorState,
  assembly: Assembly,
  theme: CanvasTheme,
  selected: boolean,
): void {
  for (const part of fromBelow(assembly.parts)) {
    ctx.beginPath();
    for (const [x, y] of outline(part)) ctx.lineTo(...worldToScreen(canvas, st.cam2d, x, y));
    ctx.closePath();
    ctx.fillStyle = fillOf(part.spec);
    ctx.globalAlpha = part.spec.plane ? 0.35 : 0.72;
    ctx.fill();
    ctx.globalAlpha = 1;
    const chosen = selected && isPartSelected(st, part.name);
    ctx.strokeStyle = chosen ? theme.selection : theme.stroke;
    ctx.lineWidth = chosen ? 2.5 : 1;
    ctx.stroke();
  }
  if (!selected) return;
  for (const joint of assembly.joints) {
    if (joint.spec.type !== "hinge") continue;
    ctx.beginPath();
    ctx.arc(...worldToScreen(canvas, st.cam2d, joint.at[0], joint.at[1]), 3.5, 0, Math.PI * 2);
    ctx.fillStyle = theme.selection;
    ctx.fill();
  }
}

type Span = [from: number, to: number];
const around = (length: number): Span => [-length / 2, length / 2];

/** The corners of a rectangle turned about the point (sx, sy) of the canvas; `x`, `y`: how far it goes from there, in px. */
function turned([sx, sy]: Point, yaw: number, x: Span, y: Span): Point[] {
  const [c, s] = [Math.cos(deg2rad(yaw)), Math.sin(deg2rad(yaw))];
  const at = (x: number, y: number): Point => [sx + x * c - y * s, sy - x * s - y * c];
  return [at(x[0], y[0]), at(x[1], y[0]), at(x[1], y[1]), at(x[0], y[1])];
}

/** `halo`: the colour around the letters, by which they are read on a white wall; `lines`: placeLabels has it. */
export function drawLabels(ctx: CanvasRenderingContext2D, labels: Label[], halo: string, lines: number): void {
  const widthOf = ({ text, font }: Label): number => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
  const write = (text: string, x: number, y: number, color: string): void => {
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  };
  ctx.save();
  ctx.strokeStyle = halo;
  ctx.lineWidth = 3;
  ctx.lineJoin = "round";
  for (const { label, x, y } of placeLabels(labels, widthOf, ctx.canvas.clientWidth, lines)) {
    const half = widthOf(label) / 2;
    write(label.text, x - half, y, label.color);
    if (!label.warn) continue;
    ctx.font = "bold 12px sans-serif";
    write("!", x + half + 3, y, label.warn);
  }
  ctx.restore();
}

export function draw2d(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, st: EditorState): void {
  const theme = readCanvasTheme();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.fillStyle = theme.bg2d;
  ctx.fillRect(0, 0, w, h);

  // Adaptive grid
  const [xMin, yMax] = screenToWorld(canvas, st.cam2d, 0, 0);
  const [xMax, yMin] = screenToWorld(canvas, st.cam2d, w, h);
  const minor = st.cam2d.ppm >= 60 ? 0.25 : st.cam2d.ppm >= 24 ? 0.5 : 1;
  ctx.lineWidth = 1;
  for (let x = Math.floor(xMin / minor) * minor; x <= xMax; x += minor) {
    const isMajor = Math.abs(x - Math.round(x)) < 1e-4;
    const [sx] = worldToScreen(canvas, st.cam2d, x, 0);
    ctx.strokeStyle = isMajor ? theme.gridMajor : theme.gridMinor;
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
    ctx.stroke();
  }
  for (let y = Math.floor(yMin / minor) * minor; y <= yMax; y += minor) {
    const isMajor = Math.abs(y - Math.round(y)) < 1e-4;
    const [, sy] = worldToScreen(canvas, st.cam2d, 0, y);
    ctx.strokeStyle = isMajor ? theme.gridMajor : theme.gridMinor;
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(w, sy);
    ctx.stroke();
  }

  // Origin axes (+X red, +Y green)
  const [ox, oy] = worldToScreen(canvas, st.cam2d, 0, 0);
  const [xx] = worldToScreen(canvas, st.cam2d, 1.5, 0);
  const [, yy] = worldToScreen(canvas, st.cam2d, 0, 1.5);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#d9534f";
  ctx.beginPath();
  ctx.moveTo(ox, oy);
  ctx.lineTo(xx, oy);
  ctx.stroke();
  ctx.strokeStyle = "#5cb85c";
  ctx.beginPath();
  ctx.moveTo(ox, oy);
  ctx.lineTo(ox, yy);
  ctx.stroke();
  ctx.fillStyle = theme.axisText;
  ctx.font = "10px monospace";
  ctx.fillText("+X", xx + 4, oy + 3);
  ctx.fillText("+Y", ox + 4, yy - 4);

  const snap = st.snapshot;
  if (!snap) return;

  const labels: Label[] = []; // drawn last: nothing covers them

  // Layout pieces (roads, rows, rooms): drawn, not picked; ground pieces under the rest
  const pieces = snap.layoutPieces.slice().sort((a, b) => (b.ground ? 1 : 0) - (a.ground ? 1 : 0));
  const labelled = new Set<string>();
  for (const pc of pieces) {
    const [sx, sy] = worldToScreen(canvas, st.cam2d, pc.position[0], pc.position[1]);
    const pw = pc.bbox[0] * st.cam2d.ppm;
    const ph = pc.bbox[1] * st.cam2d.ppm;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(-deg2rad(pc.yaw || 0));
    ctx.globalAlpha = pc.ground ? 0.28 : 0.5;
    ctx.fillStyle = colorCss(pc.color, pc.ground ? "#4a4f5a" : "#6d7485");
    if (pc.round) {
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(3, pw / 2), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillRect(-pw / 2, -ph / 2, pw, ph);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    if (!labelled.has(pc.layout)) {
      labelled.add(pc.layout);
      labels.push({
        text: `layout.${pc.layout}`,
        color: theme.axisText,
        font: "italic 10px sans-serif",
        over: turned([sx, sy], pc.round ? 0 : pc.yaw, around(pw), around(ph)),
      });
    }
  }

  // Draw objects
  for (const [name, o] of Object.entries(snap.objects)) {
    const bb = getObjBBox(st, name);
    const isSel = st.selected?.kind === "object" && st.selected.name === name;
    const [sx, sy] = worldToScreen(canvas, st.cam2d, o.position[0], o.position[1]);
    const assembly = assemblyOf(st, name);
    const reach = handleRadius(st, { kind: "object", name });
    const [pw, ph] = (assembly ? [2 * reach, 2 * reach] : [bb[0], bb[1]]).map((m) => m * st.cam2d.ppm);
    if (assembly) drawAssembly(ctx, canvas, st, assembly, theme, isSel);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(-deg2rad(o.yaw ?? 0));

    ctx.fillStyle = fillOf(o);
    ctx.globalAlpha = o.plane ? 0.35 : 0.72;
    if (assembly) {
      // its parts are drawn
    } else if (o.cylinder || o.sphere) {
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(4, pw / 2), 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillRect(-pw / 2, -ph / 2, pw, ph);
    }

    ctx.globalAlpha = 1;
    const isExtra = st.extra.includes(name);
    const probs = snap.problems[name] ?? [];
    const bad = probs.some((p) => p.severity === "error")
      ? "#f14c4c"
      : probs.some((p) => p.severity === "warning")
        ? "#e5a33a"
        : null;
    ctx.lineWidth = isSel || isExtra ? 2.5 : bad ? 2 : 1.2;
    ctx.strokeStyle = isSel ? theme.selection : isExtra ? theme.selectionSoft : (bad ?? theme.stroke);
    if (o.plane || assembly) ctx.setLineDash([4, 3]);
    let [x, y] = [around(pw), around(ph)];
    if (assembly) {
      const { x: along, y: across } = footprint(o, assembly);
      [x, y] = [along, across].map(([from, to]): Span => [from * st.cam2d.ppm - 3, to * st.cam2d.ppm + 3]);
      ctx.strokeRect(x[0], -y[1], x[1] - x[0], y[1] - y[0]);
    } else if (o.cylinder || o.sphere) {
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(4, pw / 2), 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.strokeRect(-pw / 2, -ph / 2, pw, ph);
    }
    ctx.setLineDash([]);

    if (o.asset) {
      // Assets face -Y at yaw 0: draw a bar along the front edge
      ctx.strokeStyle = isSel ? theme.selection : theme.frontBar;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-pw / 2 + 2, ph / 2 - 2);
      ctx.lineTo(pw / 2 - 2, ph / 2 - 2);
      ctx.stroke();
      ctx.lineWidth = 1.2;
    } else {
      // Heading tick along local +X
      ctx.strokeStyle = isSel ? theme.selection : theme.frontBar;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.max(8, pw / 2), 0);
      ctx.stroke();
    }
    ctx.restore();

    labels.push({
      text: name,
      color: isSel ? theme.labelSelected : theme.label,
      font: "11px sans-serif",
      over: turned([sx, sy], !assembly && (o.cylinder || o.sphere) ? 0 : (o.yaw ?? 0), x, y),
      first: isSel || isExtra,
      ...(bad ? { warn: bad } : {}),
    });

    if (isSel) {
      const [hx, hy] = handlePos2d(canvas, st.cam2d, o.position, o.yaw ?? 0, reach);
      ctx.strokeStyle = theme.selection;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(hx, hy);
      ctx.stroke();
      ctx.fillStyle = theme.selection;
      ctx.beginPath();
      ctx.arc(hx, hy, 5.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Draw robots
  for (const [ns, r] of Object.entries(snap.robots)) {
    const isSel = st.selected?.kind === "robot" && st.selected.name === ns;
    const [sx, sy] = worldToScreen(canvas, st.cam2d, r.position[0], r.position[1]);
    const rad = Math.max(10, 0.3 * st.cam2d.ppm);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(-deg2rad(r.yaw));
    ctx.fillStyle = "#f09436";
    ctx.beginPath();
    ctx.arc(0, 0, rad, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = isSel ? 2.5 : 1.5;
    ctx.strokeStyle = isSel ? theme.selectionSoft : "#22160c";
    ctx.stroke();
    ctx.fillStyle = "#1a120a";
    ctx.beginPath();
    ctx.moveTo(rad * 0.8, 0);
    ctx.lineTo(-rad * 0.45, -rad * 0.48);
    ctx.lineTo(-rad * 0.2, 0);
    ctx.lineTo(-rad * 0.45, rad * 0.48);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    labels.push({
      text: `${ns} (${r.robot})`,
      color: isSel ? theme.labelSelected : theme.robotLabel,
      font: "bold 11px sans-serif",
      over: turned([sx, sy], 0, around(2 * rad), around(2 * rad)),
      first: isSel,
    });

    if (isSel) {
      const [hx, hy] = handlePos2d(canvas, st.cam2d, r.position, r.yaw, 0.35);
      ctx.strokeStyle = theme.selectionSoft;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(hx, hy);
      ctx.stroke();
      ctx.fillStyle = theme.selectionSoft;
      ctx.beginPath();
      ctx.arc(hx, hy, 5.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  drawLabels(ctx, labels, theme.bg2d, 3);
}
