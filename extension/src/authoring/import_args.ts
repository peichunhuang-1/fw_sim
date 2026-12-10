// What the import dialog decides, as `fw-sim asset import` flags, and the size it shows before importing. No vscode:
// the size function also runs in the dialog's page (its source is put in the page), so both are tested here.

export type Front = "-Y" | "+X" | "+Y" | "-X";

export interface ImportChoice {
  front: Front;
  up: "Y" | "Z";
  unit: number;
  /** `height=2.1`-style, or undefined when a factor is used. */
  scaleTo?: string;
  scale?: number;
  placement: string;
  collision: string;
  category: string;
  surfaceAuto: boolean;
  dynamic: boolean;
  mass?: number;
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
    const sides: Record<string, number> = { width: s[0], depth: s[1], height: s[2], max: Math.max(s[0], s[1], s[2]) };
    const side = sides[by.side];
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
    ...(c.scaleTo ? ["--scale-to", c.scaleTo] : ["--scale", String(c.scale ?? 1)]),
    "--placement",
    c.placement,
    "--collision",
    c.collision,
    "--category",
    c.category,
    ...(c.surfaceAuto ? ["--surface-height", "auto"] : []),
    ...(c.dynamic ? ["--dynamic", ...(c.mass ? ["--mass", String(c.mass)] : [])] : []),
  ];
}
