# fw_sim Asset Library Specification (`fw_asset_lib: 1`)

An Asset Library is a directory (or Git repository) holding reusable 3D props, furniture, obstacles, or room prefabs for `world.yaml`.

## Scopes & Resolution Precedence

`world.yaml` references assets as `asset: "<library>/<asset_id>"`.

1. **Project Scope (highest priority)**: `<world_folder>/libraries/<library>/`
2. **Global Scope**: `<fwSim.assetsRoot>/<library>/` (default `~/.local/share/fw_sim/libraries/<library>/`)

## Directory Layout

```text
<library_name>/
├── library.yaml              # Library metadata & optional asset index
└── assets/
    └── <asset_id>/
        ├── asset.yaml        # Display name, category, model file, bbox, default physics
        ├── thumbnail.png     # Optional preview thumbnail for World Editor
        ├── model.glb         # Raw original model (.glb / .obj / .stl / .usd / .urdf / .xml)
        └── parts/            # Of one that is made of others (object:), the models of these
            └── <part>/       # An asset of its own: asset.yaml, model, pictures
```

### `library.yaml`

```yaml
fw_asset_lib: 1
name: office_pack
version: "1.0.0"
description: "Common indoor office furniture and obstacles"
author: "fw"
license: "MIT"
tags: [indoor, furniture]
```

References (`asset: "<library>/<asset>"`) begin with the name of the library's folder, which is the one world.yaml's
`libraries:` declares it by. Where `library.yaml` has another `name`, references by that one are understood too; when both
fit different libraries of one scope, the folder's counts.

### `asset.yaml`

Version 2 (`fw_asset: 2`, written by `fw-sim asset import`, schema in [asset.schema.json](asset.schema.json)) records
a model per backend and how the asset stands; every v2 asset follows [conventions.md](conventions.md): Z up, metres,
base at z = 0, centred in x/y, **front facing -Y**.

```yaml
fw_asset: 2
id: desk
name: Desk
category: furniture
model:                        # per backend; default for the rest
  default: model.glb          # glTF (Y up, as glTF says)
  isaac: model.usdc           # Z up, metres, one material per colour
  mujoco: mujoco/model.xml    # a visual geom per colour, and what it collides as
  genesis: mujoco/model.xml
bbox: [1.54, 0.82, 0.81]      # m, measured
front: -Y
placement: floor              # floor | ground (flat: roads, rugs) | wall | on_top | ceiling
surface_height: 0.81          # m above its base that things stand on (on: desk)
layer: 1                      # ground pieces: higher is drawn over lower
static: true
collision: box                # pieces | convex_hull | coacd | box | none (conventions.md)
license: CC0-1.0
source: https://kenney.nl/assets/furniture-kit
import: { file: src/desk.glb, sha256: ..., src_up: Y, meters_per_unit: 1, front: -Y, scale_to: { height: 0.81 } }
```

`src/` keeps the original file, with the files that it refers to: `fw-sim asset reimport <ref> --front +X` rebuilds every
model from it.
`fw-sim asset upgrade <library>` turns a library's v1 assets into v2; with `--overwrite` it rebuilds those that were
imported too, each from its `src/`, the ones in `parts/` as well. What an import does not work out itself (`clearance`,
keys of your own) stays, and so do the models of an asset that no import made. An import that fails half way leaves the
asset as it was. `fw-sim asset draw <ref>` makes only the pictures anew (`thumbnail.png`, and `views.png` with its four
sides).

### What can be imported

| File | Read by | What an import takes of it |
|---|---|---|
| `.glb`, `.gltf`, `.obj`, `.stl`, `.ply`, `.dae` | trimesh | what it looks like |
| `.usd`, `.usda`, `.usdc`, `.usdz` | OpenUSD | that, what it collides as, its masses and its joints (UsdPhysics) |
| `.urdf` | fw_sim | the same |
| `.xml`, `.mjcf` (MJCF) | MuJoCo | the same |

- Colours are those of the materials, faces or corners. A picture (texture) is not kept: a face has the colour that the
  picture has there on the mean.
- The files that it is made of go to `src/` too: meshes, pictures, what an MJCF includes. The meshes of a URDF are looked
  for beside it; `package://` also in the folders above it and in `ROS_PACKAGE_PATH` and `AMENT_PREFIX_PATH`. What is not
  there is left out, and the import says so. A xacro has to be made into a URDF first, by the program `xacro`.

### What an asset is made of: `object`

An asset is one model, or it is made of others: a cabinet with doors on hinges, a wall with a window in it, a table with
its chairs. `object` says of what, as world.yaml writes an object (`fw-sim spec world`), only without where it is:

```yaml
fw_asset: 2
name: Cabinet
category: furniture
bbox: [0.6, 0.44, 0.8]
object:
  group:
    frame: { asset: ./parts/frame, position: [0, 0.01, 0] }
    door:
      asset: ./parts/door                                               # parts/door/asset.yaml, in this asset's folder
      position: [0, -0.21, 0]
      joint: { type: hinge, at: [-0.3, 0, 0], range: [-110, 0] }
```

- A world places it like any other asset (`asset: my_library/cabinet`). It then stands for what `object` says: what has a
  joint moves, `cabinet/door` can be a `parent`, and the simulators get its parts. What is to be different in that world,
  the world says beside it (`parts:`, conventions.md).
- `object` may be anything that an object of a world is (`group`, `box` with `openings`, another `asset`, ...), with a
  `joint`, `static`, `mass`, `color` and so on. Not `position`, `yaw`, `rotation`, `on`, `parent` and `locked` at its top:
  the world says these. And no `file:`: a model in it is an asset too.
- A reference that begins with a dot starts from the asset's own folder: `./parts/door` is in it, `../desk` is the asset
  beside it in the same library. Others are as in a world, `<library>/<asset_id>`. Only the whole is listed as an asset of
  the library, not what is in `parts/`.
- Its origin is that of `object`: a group's own, a box's centre. Best is the middle of its base, with its front facing -Y,
  as with a model. `bbox` is worked out where it is not given: how large all of it is, with each joint at its start.
- `name`, `category`, `tags`, `front`, `placement` and `clearance` are about all of it. `static`, `mass`, `collision`,
  `surface_height` and `layer` belong to one model, so they are in the asset.yaml of a part or in `object`. If there is a
  `model` beside `object`, it is not used.

Two ways to make one of what is in a world, besides writing it: in the World Editor select what it is to be, then **Save as
asset**; or

```sh
fw-sim asset save ~/worlds/lab/world.yaml wall --lib my_library --id doorway     # the wall, and the door that hangs in it
```

Both take the things that are named with all that is in their frames (`parent`), copy the models into `parts/` and draw the
pictures. The world stays as it is. The asset then needs nothing else that is installed.

### A file with joints

A USD, a URDF or an MJCF that has joints is imported as such an asset, and moves in every simulator:

```sh
fw-sim asset inspect cabinet.usd        # moves: door (hinge, -110 to 0 deg), drawer (slide, 0 to 0.3 m)
fw-sim asset import cabinet.usd --world ~/worlds/lab
```

- Of a USD, the model is what a reference to the file brings: its default prim if it names one. What is beside that, such as
  a ground or a table to show it on, is left out, and the import says so. So is the ground without an end of an MJCF.
- Each rigid body is a part, named as in the file. Those that a fixed joint holds together are one. What is of no body, or
  loose in the file, is of the part that all the others hang on. One that the file has no looks for shows what it collides
  as.
- A joint keeps its axis, its range, its spring, damping and friction. One that has neither of the last two in the file
  gets the damping by which it loses most of its speed in half a second, be it a gate or a finger: in N m s/rad twice the
  inertia of what is on it about its axis (kg m^2), or in N s/m twice the mass of that (kg). What the file has open starts
  open. A body with several joints (MJCF) is on one after another. An end more than 1000 m away is none.
- `collision` is `pieces` if nothing else is said, so things can be put in a drawer.
- `mass`: what the file says; `--mass` is all of it, shared out over the parts. What has no shape, a body between two joints,
  weighs a hundredth of what hangs on it where the file says nothing.
- What a world cannot have is left out, and the import says so (`warnings`). Ball joints, and joints that go round in a loop,
  stand still. What has joints move together (`mimic`, a tendon, an equality) is gone, and each moves by itself. So are the
  motors.
- `--no-joints` makes one model of all of it, that does not move. `fw-sim asset reimport <ref> --joints` brings them back.

`import.made` in asset.yaml tells whether `object` or a part's asset.yaml was changed by hand since. If so, `reimport` and
`upgrade` leave the asset alone and say so; `fw-sim asset import <its src/ file> --overwrite` makes it anew without the
changes. What is different in one world only is better said there (`parts:`).

### Version 1

It still reads:

```yaml
name: Wooden Desk
category: furniture
tags: [desk, table, indoor]
model: model.glb              # Relative path inside this asset folder
bbox: [1.4, 0.7, 0.75]        # Approximate [x, y, z] dimensions in metres
up_axis: Z                    # Z | Y
static: true
mass: 25.0                    # Optional (used when static: false)
collision: coacd              # pieces | convex_hull | coacd | box | none (or relative mesh path override)
```

## Minimal On-Demand Conversion Strategy

v2 assets carry each backend's model, so nothing is converted when a world loads. For v1 assets and `file:`
objects the backends convert on demand:
- **Genesis**: loads `.glb`/`.obj`/`.stl`/`.urdf`/`.xml` directly using built-in `gs.morphs.Mesh(convexify=True, decimate=True)` (CoACD).
- **Isaac Sim**: loads `.usd`/`.urdf` natively; converts `.glb`/`.obj`/`.stl` via `omni.kit.asset_converter` + PhysX `convexDecomposition` (cached).
- **MuJoCo**: loads `.xml`/`.urdf`/`.obj`/`.stl` natively; a `.glb`/`.gltf` is turned Z up into an MJCF with a geom per colour (cached by content hash).
