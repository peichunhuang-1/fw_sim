# world.yaml `layout:`: many objects in a few lines

`layout:` entries expand into objects (each entry one group, named after it; its items `<entry>/<item>`). The
extension, the editor, `fw-sim world check` and `render` all see the expanded objects; what is in `objects:`, `robots:` and
`views:` may refer to them (`parent: hall`, `parent: racks/r1_c2`, `parent: hall/door_s_1`). Expansion:
extension/src/world/layout_expand.ts; the keys of each kind, their limits and defaults: extension/src/shared/params.ts.

Beside its kind, any entry may say where all of it is: `position` ([x, y] or [x, y, z]), `yaw`, `rotation`, `parent`, and
`locked`, as an object does (conventions.md). The coordinates of its kind are then in that frame:

```yaml
layout:
  fence: { along: { path: [[0, 0], [6, 0]], every: 1, object: { cylinder: [0.05, 1] } }, position: [4, 2], yaw: 90 }
  chairs: { grid: { count: [3, 1], step: [0.8, 0], asset: lib/chair }, position: [-0.8, -1], parent: table }
objects:
  table: { asset: lib/table, position: [2, 0] }
```

## road: tiles end to end

```yaml
layout:
  main_road: { road: { from: [-36, 0], to: [36, 0], tile: city/road_straight, skip: [[27, 45]] } }
```

- `tile`: an asset whose **length runs along its own x** (yaw 0 = along +x). Its length is its bbox x (or `length:`).
- Tiles go from `from` to `to`, as many as fit (the spacing is stretched to fill exactly), each turned along the road.
- `skip: [[a, b], ...]`: metres along the road (from `from`) to leave empty, e.g. for a crossroad tile you place yourself.
- Items: `n1`, `n2`, ... A ground tile (placement: ground) is sunk to its layer automatically.

## along: items beside a path, or one that fills it

```yaml
layout:
  trees: { along: { path: [[-36, 0], [36, 0]], every: 8, start: 4, offset: 7.2, both: true, spin: 37, asset: city/tree } }
  bollards: { along: { path: [[0, 0], [10, 0], [10, 10]], every: 2, object: { cylinder: [0.1, 1], color: [0.9, 0.8, 0.1] } } }
```

- `path`: two or more points [x, y]; items at `start` (default every / 2), then every `every` m along it.
- `closed: true`: the path goes on from its last point back to its first.
- `offset`: metres to the **left** of the path's direction (negative: right). Going along +x, left is +y.
- `both: true`: also on the right side, mirrored and turned 180° (items `a1..` on the left, `b1..` on the right).
- `yaw`: degrees added to the path's heading (item yaw = heading + yaw; a path along +x has heading 0). An asset
  faces -y at yaw 0, i.e. toward the path's right. So with `yaw: 0` items on the left (offset > 0) **face the path**,
  and with `both: true` the right-side ones (turned 180°) face it too. `yaw: 180` turns them all away from the path.
- `spin`: degrees added per item, so repeated trees do not all look alike.
- `count`: at most this many. `skip`: [[a, b]] metres along the path left empty.
- `asset: <lib>/<id>` or `object: { ...any object: box, cylinder, group... }`. The path says where each one is: of the
  object's own `position` only the height counts, and without one it stands on the ground. Its own `yaw` or `rotation`
  is added to the turn it gets there.

`stretch: true` fills the path instead: walls, a fence, a kerb, a belt. One item goes from each point to the next, or, with
`every`, several of about that length in a row, each stretched along its own x to the length of its place:

```yaml
layout:
  hall: # an L with a door and a window
    along:
      path: [[0, 0], [6, 0], [6, 3], [3, 3], [3, 5], [0, 5]]
      closed: true
      stretch: true
      offset: -0.05 # counter-clockwise the inside is on the left: the walls stand outside the path
      object: { box: [1, 0.1, 2.5], color: [0.92, 0.9, 0.86] } # its length does not matter
      openings:
        front: { at: [1.5, -0.2], size: [1, 2.1] } # 1.5 m along the path, its foot on that of the wall
        window: { at: [7.5, 0.2], size: [1.2, 1] } # on the next wall, which begins at 6 m
objects:
  front_leaf:
    parent: hall/front
    box: [0.98, 0.04, 2.08]
    position: [0, 0]
    joint: { type: hinge, at: [-0.49, 0, 0], range: [0, 110] }
```

- At a corner the two items close it, and neither sticks out of the other.
- `openings` (conventions.md, for a box): `at: [along the path from its start, up from the middle of the box]`. One over a
  corner, or over two items in a row, is cut out of both. Each is a frame called `<entry>/<name>`.
- `start`, `count`, `yaw` and `spin` are not for what is stretched, nor can what is round (`cylinder`, `sphere`) or a
  `file:` be; an asset can.

## grid: rows and columns

```yaml
layout:
  shelves: { grid: { origin: [-9, -1], count: [4, 3], step: [6, 3.6], yaw: 0, asset: wh/rack } }
```

- `count: [nx, ny]` items, the first at `origin`, then `step: [dx, dy]` apart. Items `r<row>_c<col>`.
- `asset:` or `object:`, as beside a path.

## room: walls with doors

```yaml
layout:
  studio: { room: { size: [8, 6], height: 2.5, wall: 0.1, at: [0, 0], yaw: 0, doors: [{ wall: s, at: 2.9, width: 1 }] } }
```

- `size`: the **inside** [x, y]; walls (thickness `wall`, default 0.1) stand outside it, so the inside spans
  `at ± size/2`. `height` default 2.5.
- `doors`: on wall `n` (+y), `s` (-y), `e` (+x), `w` (-x); `at` metres along the wall from the room's centre (x for
  n/s, y for e/w); `width` (0.9), `height` (2.1). A lintel fills above a door lower than the wall. For a window, or a room
  of another shape: walls along a path (above).
- Each doorway is a frame, `<entry>/door_<wall>_<n>`, the ones of a wall numbered from its low end: a leaf with
  `parent: studio/door_s_1` hangs in it.
- `color` of the walls, `floor`: a colour for a 2 mm visual floor (layer 0), or `false` for none.
- Items: `floor`, `wall_n`, `wall_s_1`, `wall_s_2` (a wall cut by doors), `lintel_s_1`, ...
- Furniture goes in `objects:`, with positions in the world, or in the room's frame (`parent: studio`), in which it goes
  along when the room is moved. Inside the room means x in at.x ± size.x/2 (less half its depth if against a wall).

## Automatic heights in objects

```yaml
objects:
  desk:   { asset: lib/desk, position: [3.55, -1.3], yaw: -90 }  # [x, y]: on the floor
  screen: { asset: lib/screen, position: [0, 0.2], parent: desk } # in the desk's frame: on its surface_height there
  rug:    { asset: lib/rug, position: [-2.3, 1], yaw: 90 }         # placement ground: just above the floor
```
