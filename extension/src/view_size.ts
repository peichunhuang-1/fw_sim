// What size a spectator view streams at (the world's views.SIZES), and how a view's name says what it is. Nothing
// here imports vscode (test/unit.test.ts).

/** A spectator's sizes: the world renders and streams one of these. */
export const VIEW_SIZES: [number, number][] = [
  [640, 360],
  [960, 540],
  [1280, 720],
];

/** The spectator size for a panel `width` device pixels wide: the smallest about as wide, up to the largest. */
export function sizeFor(width: number): [number, number] {
  return VIEW_SIZES.find(([w]) => w >= width * 0.9) ?? VIEW_SIZES[VIEW_SIZES.length - 1];
}

/** A robot camera's view is "<instance>/<sensor>"; a view of world.yaml's has no "/". */
export const isCamera = (name: string) => name.includes("/");
