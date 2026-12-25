// The canvas above the plan and the 3D preview, with what is written on them: nothing they draw covers it. The mouse
// goes through it.

import type { EditorSnapshot, ThingRef } from "../../shared/webview_protocol";
import { type Label, placeLabels } from "./labels";
import { type CanvasTheme, type EditorState, isLocked, isSelected, problemColor } from "./state";

/** The name of a thing as it is written, in the plan and in 3D; where it goes is theirs to say. */
export function labelOf(st: EditorState, snap: EditorSnapshot, ref: ThingRef, theme: CanvasTheme): Omit<Label, "over"> {
  const first = isSelected(st, ref);
  const warn = problemColor(snap, ref);
  const [text, own, font] =
    ref.kind === "robot"
      ? [`${ref.name} (${snap.robots[ref.name]?.robot})`, theme.robotLabel, "bold 11px sans-serif"]
      : ref.kind === "layout"
        ? [`layout.${ref.name}`, theme.axisText, "italic 10px sans-serif"]
        : [ref.name, theme.label, "11px sans-serif"];
  const color = first ? theme.labelSelected : isLocked(snap, ref) ? theme.axisText : own;
  return { text, color, font, first, ...(warn ? { warn } : {}) };
}

export class Names {
  private readonly pen: CanvasRenderingContext2D;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const pen = canvas.getContext("2d");
    if (!pen) throw new Error("2D canvas context unavailable");
    this.pen = pen;
  }

  /** Wiped, and as large as it is shown now: in CSS pixels from its top left corner. */
  clear(): CanvasRenderingContext2D {
    const { canvas, pen } = this;
    const dpr = window.devicePixelRatio || 1;
    const [w, h] = [Math.round(canvas.clientWidth * dpr), Math.round(canvas.clientHeight * dpr)];
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    pen.setTransform(dpr, 0, 0, dpr, 0, 0);
    pen.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    return pen;
  }

  /** `halo`: the colour around the letters, by which they are read on a white wall; `lines`: placeLabels has it. */
  write(labels: Label[], halo: string, lines: number): void {
    const { pen, canvas } = this;
    const widthOf = ({ text, font }: Label): number => {
      pen.font = font;
      return pen.measureText(text).width;
    };
    const put = (text: string, x: number, y: number, color: string): void => {
      pen.strokeText(text, x, y);
      pen.fillStyle = color;
      pen.fillText(text, x, y);
    };
    pen.save();
    pen.strokeStyle = halo;
    pen.lineWidth = 3;
    pen.lineJoin = "round";
    for (const { label, x, y } of placeLabels(labels, widthOf, canvas.clientWidth, lines)) {
      const half = widthOf(label) / 2;
      put(label.text, x - half, y, label.color);
      if (!label.warn) continue;
      pen.font = "bold 12px sans-serif";
      put("!", x + half + 3, y, label.warn);
    }
    pen.restore();
  }
}
