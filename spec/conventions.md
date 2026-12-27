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
- An **asset's** `position` is its **base centre** (its own origin). An asset on the floor is at z = 0. (One that is made
  of others has the origin of what it is made of: a group's, or a box's centre.)
- **`position: [x, y]`** (two numbers) lets fw_sim work z out: an asset stands there by its placement (below), a
  primitive on its lowest point. Without a `parent` they stand on the floor.
- A **group**'s children are positioned relative to the group (its position, yaw and rotation).
- With a **`parent`**, `position`, `yaw` and `rotation` are in that thing's frame (next section).
- **`on: <object>`** takes only the height from another object, its highest surface: x and y stay the world's, and it does
  not go along when that is moved. Not together with `parent`.

## `parent`: in the frame of another thing

```yaml
objects:
  desk: { asset: lib/desk, position: [3.55, -1.3], yaw: -90 }
  screen: { asset: lib/screen, position: [0, 0.2], parent: desk }        # on the desk, 0.2 m behind its middle
  door:
    group:
      leaf: { box: [0.9, 0.04, 2], position: [0.45, 0, 1], joint: { type: hinge, at: [-0.45, 0, 0] } }
  handle: { sphere: 0.03, position: [0.4, -0.05, 0], parent: door/leaf } # opens with the door
robots:
  r1: { robot: rover, position: [0, -1, 0], parent: desk }
views:
  desk_cam: { position: [0, -1.2, 1.4], look_at: [0, 0, 0.7], parent: desk }
```

- An object, a robot, a view and a `layout` entry may have one: the name of an object or of a layout entry, or a part of
  one (`door/leaf`), however deep. Not a robot (a view follows one: `follow`), not a view.
- It is a frame and nothing else. A child may be beside its parent, below it or in the air; no scale is passed on.
- `position: [x, y]` stands the child on what the parent has right at that spot (its asset's `surface_height`, else the
  highest point there), or, beside the parent, on the level the parent stands on. In a frame that leans, the child goes
  where it is put as seen from above.
- The children of a `group` are the parts of one thing. A thing with a `parent` stays one of its own, with its own name,
  mass and place in the file.
- `parent` is for what is directly under `objects`, `layout`, `robots` or `views`, not for a part of a group. A ring is
  refused.

What becomes of a child while the world runs:

| Child | Its parent stands still | Its parent moves: free, on a joint, or held by what is |
|---|---|---|
| fixed (the default) | stands there | is held: one piece with it, and goes where it goes |
| with a `joint` | hangs on the world there | hangs on the parent |
| `static: false`, or a robot | starts there | starts there, then is on its own. A robot starts upright |
| a view | looks from there | goes and turns with it |

`locked: true` on any of them: the World Editor leaves it where it is, its children not. No simulator is told of it.

## `views`: cameras to watch with

```yaml
views:
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5] }
  plan: { position: [0, 0, 8], look_at: [0, 0, 0], up: [0, 1, 0] } # y is up in the picture
  chase: { follow: r1, offset: [-3, 0, 1.5], look_at: [1, 0, 0.3] } # behind the robot, looking past it
```

| Key | | Default |
|---|---|---|
| `position`, or `offset` for one that follows a robot | where it is, in the world, its `parent`'s frame or the robot's | `offset`: `[-3, 0, 1.5]` |
| `look_at` | what is in the middle of its picture, in the same frame | `[0, 0, 0]` |
| `up` | the direction that is up in its picture, in the same frame | z; x where it looks straight up or down |
| `fov` | how wide its picture is, in degrees | 70 |
| `free: true` | the mouse moves it in its panel; not one that follows | |
| `follow`, `link` | the robot it goes with, and which link of it | its base |
| `mode` | how it turns with that: `full`, `yaw` (its heading only, so that the picture stays level) or `world` (not at all) | `yaw` |
| `smooth` | how far behind the robot it comes, in s of the simulation | 0 |

They are no part of the simulation: they change as it runs, and no robot sees them.

## `openings`: doors, windows and holes in a box

Any box may have openings: a door and a window in a wall, a stairwell in a floor slab, a hole for the cables in a table
top. What is left of the box is what every simulator gets.

```yaml
objects:
  wall:
    box: [4, 0.1, 2.7]
    position: [0, 2]
    openings:
      door: { at: [1, -0.3], size: [1, 2.1] }    # its foot on that of the wall: -0.3 - 2.1 / 2 = -2.7 / 2
      window: { at: [-1, 0.2], size: [1.2, 1] }
  leaf:                                          # the door's leaf, on a hinge on the opening's left side
    parent: wall/door
    box: [0.98, 0.04, 2.08]
    position: [0, 0]
    joint: { type: hinge, at: [-0.49, 0, 0], range: [0, 110] }
```

| Key | | Default |
|---|---|---|
| `at` | its middle, [along, up] from the middle of the box (m) | `[0, 0]` |
| `size` | [width, height] (m) | |
| `through` | `x`, `y` or `z`: which of the box's axes it goes through along | the one along which the box is the thinnest |

- Along and up are the box's two other axes, in the order x, y, z: a wall along its x has [x, z], a floor slab [x, y].
- An opening is a frame, `<box>/<name>`, that others may have as their `parent`: its origin is the opening's middle, its
  axes are the box's. `position: [x, y]` there stands on the opening's lower edge.
- It may go beyond the box, which is then open there (`outside` in the world check, as that is mostly a mistake), and into
  another one. Something of the box must be left.
- What fills a path (`layout: along:` with `stretch`) has openings along that path (layout.md), and the doorways of a
  `room` are such frames, too.

## `parts`: what is different about the parts of an asset

An asset is one model, or it is made of others (asset.yaml `object`, asset-library.md): a cabinet of a frame and a door on
a hinge. `fw-sim asset list` tells the parts that move, `fw-sim --json asset list` all of them with what is said of each. A
world places both kinds alike, and may say of a part what is to be different here, by its path:

```yaml
objects:
  cabinet:
    asset: my_library/cabinet
    position: [1, 2]
    parts:
      door: { joint: { start: -30, friction: 0.5 } }    # 30 degrees open, and it stays where it is left
      door/handle: null                                 # without this one, which is in the door
  shut: { asset: my_library/cabinet, position: [3, 2], parts: { door: { joint: null } } }    # its door does not move
  cup: { cylinder: [0.04, 0.1], position: [0, 0], parent: cabinet/frame }                    # on its frame
```

- What is said takes the place of what the asset says, key by key and however deep: the joint above keeps its axis and its
  range. `null` takes away what the asset says, or a whole part. A list is one value.
- A part may be given any key of an object but `on`, `parent`, `locked` and `parts`: also a `position`, which is in the frame
  of what it is in, or another `asset`. A path that is not there is an error that names the parts there are.
- What is said beside `asset:` is of all of it, as with any object (`scale`, `color`, `static: false`, a `joint`), and takes
  the place of what the asset says too: of an asset that is a wall, `box: [6, 0.1, 2.5]` makes a longer wall.
- The asset itself never changes by that. The World Editor writes the same: what is changed of a part goes into `parts`.

## Placement (asset.yaml `placement`)

| placement | what | z when position is [x, y] |
|---|---|---|
| floor | stands on the floor (furniture, buildings, trees) | 0 |
| ground | flat ground (roads, rugs, lawns, paths): no collision | sunk so its walking surface (`surface_height`) is 2 mm × (layer + 1) above the floor |
| wall | hangs on a wall (shelves, pictures) | 0 (give z) |
| on_top | sits on something (screens, lamps, books) | 0 (give it a `parent`) |
| ceiling | hangs from the ceiling | give z |

Flat things never share a height: `layer` orders them (lawn 0 < pavement 1 < road 2 < marking 3), 2 mm apart, so the
renderer does not flicker between them (z-fighting). A room's floor (`layout: room`) is layer 0.

## Colour

`color: [r, g, b]` or `[r, g, b, a]`, each from 0 to 1. It is for a shape, and for what a model's file gives no colour: a
model's own colours stay. What a group says of `color` and of `collision` holds for all in it that say none of their own.

## Collision

asset.yaml `collision` says what a model collides as, which is always a number of convex shapes:

| `collision` | what | for |
|---|---|---|
| `box` | one box around all of it | buildings, most furniture; what an import makes if nothing else is said |
| `pieces` | the colliders that its file has; without any, a convex hull for each piece of geometry that hangs together | a table that chairs go under, a cabinet of boards that things are put in; what an import makes of a file with joints or with colliders of its own |
| `convex_hull` | one hull around all of it | a sofa, a bin that nothing is put in |
| `coacd` | the convex shapes that [CoACD](https://github.com/SarahWeiii/CoACD) cuts it into | what is hollow in one piece: an arch, a bowl |
| `none` | nothing | flat ground, rugs, plants that a robot drives through |

An import writes these shapes into the models (`fw-sim asset reimport <ref> --collision pieces` makes others), the same for
every simulator, and `collision_boxes` in asset.yaml says where they are, for the checks of a world: a thing that stands in
a cabinet is not in its boards. In world.yaml `collision: none` switches off those of an object. What else it says there is
for a model file that has no colliders of its own.

## What moves

`static: false` with a `mass` makes an object something a robot can push. A group with `static: false` moves in one piece,
and its `mass` is that of all its parts; without one, each part and each group in it weighs what that says. What has it as
its `parent` is held by it and weighs its own `mass` on top.

`joint:` puts an object, or a whole group, on a hinge or a slide:

```yaml
objects:
  door:
    position: [2, 0, 0]
    group:
      frame: { box: [0.1, 0.1, 2.1], position: [-0.05, 0, 1.05] }
      leaf:
        box: [0.9, 0.04, 2.0]
        position: [0.45, 0, 1.0]
        mass: 15
        joint: { type: hinge, at: [-0.45, 0, 0], range: [0, 110] }   # upright, along the leaf's edge
  desk:
    position: [0, 3, 0]
    group:
      body: { box: [1.2, 0.6, 0.7], position: [0, 0, 0.35] }
      drawer:
        position: [0, -0.31, 0.55]
        joint: { type: slide, axis: [0, -1, 0], range: [0, 0.4] }
        group:                                                        # in one piece: the front and its knob
          front: { box: [0.5, 0.02, 0.15] }
          knob: { sphere: 0.015, position: [0, -0.025, 0] }
```

| Key | | Default |
|---|---|---|
| `type` | `hinge` (degrees) or `slide` (m) | |
| `axis` | what it turns about or slides along, in the object's own frame | `[0, 0, 1]` |
| `at` | a point of the hinge's line, m from the object's origin (a box's centre, an asset's base) | `[0, 0, 0]` |
| `range` | `[lowest, highest]`; a hinge's within -180 and 180 | no end |
| `start` | where it is at the start and after a reset | 0, or the end of the range next to it |
| `damping` | N m s/rad or N s/m: how soon it comes to rest | 1 |
| `friction` | N m or N: it takes more than this to move it, and it stays where it is left | 0 |
| `stiffness` | N m/rad or N/m: a spring that pulls it to `rest` | 0 |
| `rest` | where the spring pulls it (degrees or m). Beyond the range, it presses against its end | 0, or the end of the range next to it |

- What has a joint hangs on the group it is in, or on its `parent`; with neither, on the world.
- What hangs together so does not collide with itself: a door leaf with its frame, or with the wall that is its `parent`,
  or with the other leaf there; a drawer with its cupboard. Only `range` stops it. It collides with all else, what has the
  same `parent` but no joint too: a chair stops the door of the room it stands in.
  `parent: room` is all of the room, `parent: room/wall_s` that part alone.
- What is on a joint of something that stands still collides as 1 mm smaller all round than it looks, or by a twentieth of
  its thickness where that is less: a door that only just touches the floor, or the cupboard next to it, opens. One that is
  deeper in it is stuck.
- A model file (`file:`) keeps the joints it brings along: URDF on Isaac Sim, MuJoCo and Genesis, USD on Isaac Sim, MJCF on
  MuJoCo and Genesis. With `static: true` its base is fixed. Imported as an asset, each of them moves on all three
  (asset-library.md).
  Such a model may also be a part of a group that moves: its base is then fixed on the group.
- A paused world opens a door on `set_object_joint` (control-protocol-v2.md).
- The mock computes no forces: there things move only when told to (`update_object_pose`, `set_object_joint`).

## Names

world.yaml names (objects, robots, views, layout entries): lower case `a-z`, `0-9`, `_`, starting with a letter.
Asset refs: `<library>/<asset_id>`, both `a-z 0-9 _ -`.
