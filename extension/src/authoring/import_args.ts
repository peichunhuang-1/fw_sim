// What the import dialog decides, as `fw-sim asset import` flags, and the size it shows before importing. Shared by
// the extension and the dialog's page, so neither vscode nor Node is imported here.

export type Front = "-Y" | "+X" | "+Y" | "-X";

export interface ImportChoice {
  front: Front;
  up: "Y" | "Z";
  unit: number;
  /** `height=2.1`-style, or a factor instead; neither: it is as large as the file says. */
  scaleTo?: string;
  scale?: number;
  placement: string;
  collision: string;
  /** Whether what is on a joint in the file is to move. */
  joints: boolean;
  category: string;
  surfaceAuto: boolean;
  dynamic: boolean;
  mass?: number;
}

/** How long something of a size is along its "height", "width" or "depth", or the "max" of them. */
export function sideOf([width, depth, height]: number[], side: string): number {
  const sides: Record<string, number> = { width, depth, height, max: Math.max(width, depth, height) };
  return sides[side] ?? 0;
}

/** The size once imported: the upright size (front at -Y) turned to the chosen front, then scaled to the given side
 * ("height", "width", "depth" or "max") of `meters`, or by `factor`. Mirrors the importer's normalise(). */
export function sizeAfter(
  sizeM: number[],
  front: string,
  by: { side: string; meters: number } | { factor: number },
): { size: number[]; factor: number } {
  const s = front === "+X" || front === "-X" ? [sizeM[1], sizeM[0], sizeM[2]] : [sizeM[0], sizeM[1], sizeM[2]];
  let f = 0;
  if ("factor" in by) f = by.factor > 0 ? by.factor : 0;
  else {
    const side = sideOf(s, by.side);
    f = side > 0 && by.meters > 0 ? by.meters / side : 0;
  }
  return { size: s.map((v) => v * f), factor: f };
}

/** `fw-sim asset import` arguments for a choice: into this world's libraries (project) or the global ones. */
export function importArgs(
  file: string,
  where: { world: string } | "global",
  lib: string,
  id: string,
  c: ImportChoice,
): string[] {
  return [
    "asset",
    "import",
    file,
    ...(where === "global" ? ["--global"] : ["--world", where.world]),
    "--lib",
    lib,
    "--id",
    id,
    `--front=${c.front}`, // "--front -Y" would read -Y as an option
    "--up",
    c.up,
    "--unit",
    String(c.unit),
    ...(c.scaleTo ? ["--scale-to", c.scaleTo] : c.scale ? ["--scale", String(c.scale)] : []),
    "--placement",
    c.placement,
    "--collision",
    c.collision,
    ...(c.joints ? [] : ["--no-joints"]),
    "--category",
    c.category,
    ...(c.surfaceAuto ? ["--surface-height", "auto"] : []),
    ...(c.dynamic ? ["--dynamic", ...(c.mass ? ["--mass", String(c.mass)] : [])] : []),
  ];
}
