// Where the names go on the canvas, in the plan and in 3D: each right above what it names, and none across another.
// No DOM: test/labels.test.ts runs it in Node.

export type Point = [number, number];

export interface Label {
  text: string;
  color: string;
  font: string;
  /** What it names, as it is on the canvas (px, y down): a convex outline, or one point. */
  over: Point[];
  /** With a problem: the colour of the "!" after the name. */
  warn?: string;
  /** Selected: it is the others that make way. */
  first?: boolean;
}

const LINE = 13; // px, from a name to the next one above it
const GAP = 5; // px, between a name and what is under it
const MARK = 8; // px, room for the "!", on both sides: the name stays in the middle
const ALONG = [0, -1, 1, -2, 2, -3, 3, -4, 4].map((n) => n / 4); // from the middle of what it names (0) to its ends

/** The highest point of an outline between two x. */
function topBetween(outline: Point[], left: number, right: number): number {
  let top = Infinity;
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length];
    const [a, b] = p[0] <= q[0] ? [p, q] : [q, p];
    if (b[0] < left || a[0] > right) return;
    for (const x of [Math.max(a[0], left), Math.min(b[0], right)]) {
      const along = b[0] > a[0] ? (x - a[0]) / (b[0] - a[0]) : 0;
      top = Math.min(top, a[1] + along * (b[1] - a[1]));
    }
  });
  return top;
}

/** Where the middle of each name's foot goes on a canvas so wide: over the middle of what it names, as far as that is in
 * view, else further along it, else up to so many lines higher: further, nobody could tell whose it is. A name without
 * room is left out, until a closer look makes some. */
export function placeLabels(
  labels: Label[],
  widthOf: (label: Label) => number,
  width: number,
  lines: number,
): { label: Label; x: number; y: number }[] {
  const wanted = labels.flatMap((label) => {
    const xs = label.over.map(([x]) => x);
    const [from, to] = [Math.max(Math.min(...xs), 0), Math.min(Math.max(...xs), width)];
    if (from > to) return []; // out of view
    const half = widthOf(label) / 2 + (label.warn ? MARK : 0);
    const room = Math.max(to - from - 2 * half, 0) / 2;
    const spots = ALONG.map((part) => {
      const x = (from + to) / 2 + part * room;
      return { x, y: Math.round(topBetween(label.over, x - half, x + half)) - GAP };
    });
    // the selected stay where they are; then those that cannot go far along, which leaves the long ones to find room
    const turn = label.first ? 0 : room < 2 * half ? 1 : 2;
    return [{ label, half, spots, turn }];
  });
  wanted.sort((a, b) => a.turn - b.turn || b.spots[0].y - a.spots[0].y); // and from below, as names go up
  const placed: { label: Label; half: number; x: number; y: number }[] = [];
  for (const { label, half, spots } of wanted) {
    const others = (x: number) => placed.filter((p) => Math.abs(p.x - x) < p.half + half).map((p) => p.y);
    const [{ x, y: foot }] = spots;
    const above = others(x)
      .map((other) => ({ x, y: other - LINE }))
      .filter(({ y }) => y < foot && y >= foot - lines * LINE)
      .sort((a, b) => b.y - a.y);
    const spot = [...spots, ...above].find(({ x, y }) => others(x).every((other) => Math.abs(other - y) >= LINE));
    if (spot) placed.push({ label, half, ...spot });
  }
  return placed;
}
