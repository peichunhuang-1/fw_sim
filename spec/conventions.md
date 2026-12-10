# fw_sim conventions: axes, units, orientation, positions

Everything in a world (world.yaml), every asset (asset.yaml and its models) and every backend follows these. They
are what `fw-sim asset import` brings a model to, and what `fw-sim world check` assumes.

## Axes and units

- **Z up.** x and y span the floor.
- **Metres, kilograms, seconds.** Angles in world.yaml are **degrees**.
- **yaw** turns about +Z, **counter-clockwise seen from above**, starting at +X: yaw 0 looks along +x, 90 along +y,
  180 along -x, -90 (or 270) along -y.
- `rotation: [roll, pitch, yaw]` (degrees, applied X then Y then Z) for anything not upright; most objects need only yaw.
- The ground plane is z = 0 (`ground: true`). It carries robots and anything resting on the floor.

## An asset's own frame

An imported asset (`fw_asset: 2`) is:

- **Z up, metres.**
- **Base at z = 0**, **centred in x and y**: its bounding box is `[-x/2, x/2] × [-y/2, y/2] × [0, z]` with
  `bbox: [x, y, z]` from asset.yaml.
- **Front facing -Y** at yaw 0: the side a person faces it from (a sofa's seat, a TV's screen, a house's door, a
  cabinet's doors). The importer turns it so. So:

| yaw | the asset's front faces |
|---|---|
| 0 | -y |
| 90 | +x |
| 180 | +y |
| -90 | -x |

  To make an asset face a point, yaw = atan2(dy, dx) + 90°, where (dx, dy) goes from the asset to the point
  (facing -y is a heading of -90°). Against a wall on the north (+y) side, facing into the room (-y): yaw 0. Against
  the south wall, facing +y: yaw 180. Against the east wall, facing -x: yaw -90. Against the west wall: yaw 90.

- Its **left and right** at yaw 0, as for a person facing out of its front (toward -y): its right is -x, its left +x.
  Standing in front of it (at -y, looking at it), its right is on your left.

## Positions in world.yaml

- A **primitive's** `position` (box, cylinder, sphere, plane) is its **centre**. A box `[1, 1, 0.5]` on the floor
  is at z = 0.25.
- An **asset's** `position` is its **base centre** (its own origin). An asset on the floor is at z = 0.
- **`position: [x, y]`** (two numbers) lets fw_sim work z out: an asset by its placement (below), a primitive at
  half its height (on the floor).
- **`on: <object>`** stands it on that object's top surface (its asset's `surface_height`, else its top): a
  screen `on: desk`, a TV `on: tv_cabinet`. Give x, y as usual; the object must be listed before it.
- A **group**'s children are positioned relative to the group (its position and yaw).

## Placement (asset.yaml `placement`)

| placement | what | z when position is [x, y] |
|---|---|---|
| floor | stands on the floor (furniture, buildings, trees) | 0 |
| ground | flat ground (roads, rugs, lawns, paths): no collision | sunk so its walking surface (`surface_height`) is 2 mm × (layer + 1) above the floor |
| wall | hangs on a wall (shelves, pictures) | 0 (give z) |
| on_top | sits on something (screens, lamps, books) | use `on:` |
| ceiling | hangs from the ceiling | give z |

Flat things never share a height: `layer` orders them (lawn 0 < pavement 1 < road 2 < marking 3), 2 mm apart, so the
renderer does not flicker between them (z-fighting). A room's floor (`layout: room`) is layer 0.

## Collision

asset.yaml `collision`: `box` (its bounding box: buildings, furniture), `convex_hull`, `coacd` (convex parts: an arch,
a chair a robot passes under), `none` (visual only: flat ground, rugs, plants a robot drives through). An object in
world.yaml may override it. `static: false` with a `mass` makes it something a robot can push.

## Names

world.yaml names (objects, robots, views, layout entries): lower case `a-z`, `0-9`, `_`, starting with a letter.
Asset refs: `<library>/<asset_id>`, both `a-z 0-9 _ -`.
