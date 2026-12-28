# Building a world with fw-sim

A world is a folder with a `world.yaml` (what is in it) and `libraries/` (the 3D assets it uses). You never need
to read fw_sim's source: every rule is in `fw-sim spec` (conventions, world, asset, layout, backends), and every
step below can be checked with a command that says what is wrong and how to fix it.

The same tools are on MCP (`fw-sim mcp`: guide, spec, asset_list, asset_inspect, asset_import, asset_reimport,
asset_save, asset_views, world_new, world_check, world_render, world_set, world_test), with pictures returned as images.

In VS Code the same tools sit behind commands (palette, "fw sim:"), installing their Python environment on first use:
**Create a world here** (blank or a template), **Import 3D Asset File** (the four sides to click the front on, a real
size, placement), **Import an Asset Kit** (a Kenney zip with its preset), **Get a Model from Poly Haven**, **Save as
Asset**, **Upgrade Asset Library**, **Check World** (also on every save, into the Problems panel), **Draw World as a
Picture**, **Load-Test World**, and **Set Up the fw-sim MCP Server** (writes `.mcp.json` so an AI assistant gets the
tools). The World Editor draws layout entries, marks objects with problems, shows each asset's front (a bar on its -Y
edge), gives things a `parent` they go with, has grips for sizes, openings, paths and joints and a field for each key of
world.yaml, and Back against the nearest side, Align and Space (shift+click) and Repeat in a row (which writes a `layout:
along:` entry).

## The rules in five lines (spec/conventions.md)

1. Z up, metres, yaw in degrees counter-clockwise from +x.
2. Every asset's **front faces -y at yaw 0**: yaw 90 faces +x, 180 faces +y, -90 faces -x.
3. An asset's position is its **base centre**; a primitive's (box, cylinder, sphere) is its **centre**.
4. Write `position: [x, y]` to have z worked out (on the floor; flat ground just above it). `parent: <object>` puts a
   thing in that one's frame: a screen with `position: [0, 0.2], parent: desk` stands on the desk and goes where it goes.
5. Sizes come from `fw-sim asset list` (bbox [x, y, z]): at yaw 0 or 180 an asset spans x ± bbox.x/2, y ± bbox.y/2;
   at yaw ±90 the two swap.

## 1. Start a world

```sh
fw-sim world new ~/worlds/lab --template empty      # or room, street, warehouse (with their asset libraries)
```

## 2. See what can be placed

```sh
fw-sim asset list --world ~/worlds/lab
# ref                           bbox x y z (m)     placement surface category
# kenney_furniture/desk         1.54 0.82 0.81     floor     0.81    furniture
```

`surface` is where things stand on it (`parent: desk` puts a screen at 0.81 m). A line `moves: door (hinge)` below an asset
names its parts that move (step 4). `fw-sim asset views <ref>` (MCP: asset_views) shows its four sides: its front is the
"-Y" panel.

## 3. Add a 3D model (only if what you need is not there)

Models: glTF/GLB (best), OBJ, STL, PLY, Collada (.dae), USD, URDF, MJCF (.xml). Good free (CC0) sources: Kenney (kenney.nl:
download the kit's zip in a browser), Poly Haven (polyhaven.com/models), Quaternius. Record the license (`--license CC0-1.0
--source <url>`).

```sh
fw-sim asset inspect chair.glb                 # size, up axis, unit; writes chair_views.png (its four sides)
```

Look at the views picture: which panel shows the side a person would face (the seat of a chair, a screen, a
door)? That panel's axis is `--front`. Then give its real size: a chair seat ~0.45 m, a door 2.1 m, a desk 0.75 m.

```sh
fw-sim asset import chair.glb --world ~/worlds/lab --lib props --front +X --scale-to height=0.9 --category furniture
```

It is now `props/chair`, facing -y, 0.9 m tall, with a model for every backend. Check `views` in the output: the
"-Y" panel must show its front; if not, `fw-sim asset reimport props/chair --world ~/worlds/lab --front -X`.

Flat things (roads, rugs, paths): `--placement ground --layer 2` (no collision; sunk so their surface is just above
the floor). Tables, desks, counters: `--surface-height auto`. Things that sit on others: `--placement on_top`.

It collides as one box, or, if a USD, a URDF or an MJCF has colliders of its own, as these. What other things are to go under
or into (a table with chairs, a shelf) wants `--collision pieces`.

One of these files whose doors and drawers are on joints keeps them (`moves` in the output names them, `warnings` what could
not be kept): the asset has parts then, see step 4. `--no-joints` if it is not to move.

A whole kit: `fw-sim asset presets` lists the kits fw-sim knows (scale, categories, placement by file name), then
`fw-sim asset import-pack kenney_furniture-kit.zip --preset kenney-furniture --world ~/worlds/lab --lib kenney_furniture`.

## 4. Write world.yaml

Either edit the file, or write one entry at a time (checked, comments kept):

```sh
fw-sim world set ~/worlds/lab/world.yaml objects desk '{"asset": "kenney_furniture/desk", "position": [3.55, -1.3], "yaw": -90}'
```

Many objects in a line: `layout:` (spec/layout.md) instead of computing coordinates:

```yaml
layout:
  lab: { room: { size: [8, 6], height: 2.5, doors: [{ wall: s, at: 2.9, width: 1 }] } }   # walls, door, floor
  desks: { grid: { origin: [-2, -1], count: [3, 2], step: [2, 2.5], asset: kenney_furniture/desk } }
  lights: { along: { path: [[-36, 0], [36, 0]], every: 16, offset: 4.5, both: true, asset: city/light } }
  road: { road: { from: [-36, 0], to: [36, 0], tile: city/road_straight } }
objects:
  screen: { asset: kenney_furniture/computer_screen, position: [0, 0.2], parent: desks/r1_c1 } # in that desk's frame
  lab_leaf: # in the first door from the low end of the south wall
    parent: lab/door_s_1
    box: [0.98, 0.04, 2.08]
    position: [0, 0]
    joint: { type: hinge, at: [-0.49, 0, 0], range: [0, 110] }
```

What belongs to another thing gets that as its `parent`: what stands on a desk, what hangs on a wall, a handle on a door's
leaf, the furniture of a room. Then one number moves all of it.

A door or a window in a wall is an opening in a box, or a `doors:` entry of a room; its leaf has the opening as its
`parent` and hangs there on a `joint`. A drawer is a part of a cupboard's group with a `joint`
(`fw-sim spec conventions`: `openings`, What moves).

An asset may be made of parts, some of them on joints: a cabinet with a door. Beside it `parts:` says what is different here,
by the part's path: `parts: { door: { joint: { start: 45 } } }` opens it, `parts: { door: null }` leaves it out.

What is to stand in several places, make once and save as an asset: `fw-sim asset save <world.yaml> wall --id doorway`
takes the wall with all that is in its frame (`parent`), its door and that one's handle; then place `local_assets/doorway`.
Is it only to stand in a line or a grid, `layout:` does without (`object:` in place of `asset:`).

A room that is no rectangle, a corridor, a fence: `along:` with `closed`, `stretch` and `openings` (spec/layout.md).

Placing against a wall: a room `size: [8, 6]` at the origin has its inside from x -4..4, y -3..3. A desk (bbox
1.54 × 0.82) against the east wall (x = 4), facing into the room (-x, yaw -90): at yaw -90 its depth (0.82) runs
along x, so x = 4 - 0.82/2 = 3.59.

## 5. Check, and fix what it says

```sh
fw-sim world check ~/worlds/lab/world.yaml
#   error   inside         desk goes 0.04 m into lab/wall_e: move it 0.05 m away (or turn it)
#   warning floating       screen: its base is at z 0.9 with nothing under it: set z to 0, or to the top of what it stands on
#   warning outside        wall/door: it goes 0.3 m beyond wall: its at is its middle, from the middle of the box
```

Errors (schema, missing assets, a thing that is in a box for certain, a robot spawning inside something) must go;
warnings (bounding boxes that overlap, floating, flickering flat pieces) almost always should. Shapes that are fixed may
overlap, as walls do at a corner: nothing is said of that. Run it after every change.

## 6. Look at it

```sh
fw-sim world render ~/worlds/lab/world.yaml --view top     # x right, y up, names on objects; problems in red
fw-sim world render ~/worlds/lab/world.yaml --view iso
```

Check: every object where you meant it, facing the way you meant (a sofa toward the TV, chairs toward their table),
nothing in a wall, aisles wide enough for the robot (0.8 m or more).

## 7. Load it in a simulator

```sh
fw-sim world test ~/worlds/lab/world.yaml --backend mujoco --render lab.png
```

Loads it on its own (not the sim you may have running), steps it, and reports what does not load or falls, flies
off or explodes; `lab.png` is the simulator's own picture. `--docker` runs it in fw_sim's MuJoCo image.

## Recipe for a model building a world

1. `guide`, `spec conventions`. 2. `world_new` (a template close to what is asked). 3. `asset_list`; import only what
is missing (`asset_inspect` → look at the views → `asset_import` with `front` and `scale_to` → look at the returned
views: the -Y panel shows the front). 4. Write world.yaml: rooms, roads and rows with `layout:`, single objects with
`[x, y]` positions, in the frame of what they belong to (`parent`); compute wall-side positions from bbox (step 4).
What stands in several places, build once and `asset_save` it.
5. `world_check`; fix every error and warning; repeat. 6. `world_render` top and iso; compare with what was asked; fix. 7. `world_test`.
