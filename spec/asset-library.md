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
        └── model.glb         # Raw original model (.glb / .obj / .stl / .usd / .urdf / .xml)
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
  mujoco: mujoco/model.xml    # a visual geom per colour, collision geoms (box / hull / CoACD parts)
  genesis: mujoco/model.xml
bbox: [1.54, 0.82, 0.81]      # m, measured
front: -Y
placement: floor              # floor | ground (flat: roads, rugs) | wall | on_top | ceiling
surface_height: 0.81          # m above its base that things stand on (on: desk)
layer: 1                      # ground pieces: higher is drawn over lower
static: true
collision: box
license: CC0-1.0
source: https://kenney.nl/assets/furniture-kit
import: { file: src/desk.glb, sha256: ..., src_up: Y, meters_per_unit: 1, front: -Y, scale_to: { height: 0.81 } }
```

`src/` keeps the original file: `fw-sim asset reimport <ref> --front +X` rebuilds every model from it.
`fw-sim asset upgrade <library>` turns a library's v1 assets into v2; with `--overwrite` it rebuilds those that were
imported too, each from its `src/`. What an import does not work out itself (`clearance`, keys of your own) stays, and so
do the models of an asset that no import made. Version 1 still reads:

```yaml
name: Wooden Desk
category: furniture
tags: [desk, table, indoor]
model: model.glb              # Relative path inside this asset folder
bbox: [1.4, 0.7, 0.75]        # Approximate [x, y, z] dimensions in metres
up_axis: Z                    # Z | Y
static: true
mass: 25.0                    # Optional (used when static: false)
collision: coacd              # coacd | convex_hull | box | none (or relative mesh path override)
```

## Minimal On-Demand Conversion Strategy

v2 assets carry each backend's model, so nothing is converted when a world loads. For v1 assets and `file:`
objects the backends convert on demand:
- **Genesis**: loads `.glb`/`.obj`/`.stl`/`.urdf`/`.xml` directly using built-in `gs.morphs.Mesh(convexify=True, decimate=True)` (CoACD).
- **Isaac Sim**: loads `.usd`/`.urdf` natively; converts `.glb`/`.obj`/`.stl` via `omni.kit.asset_converter` + PhysX `convexDecomposition` (cached).
- **MuJoCo**: loads `.xml`/`.urdf`/`.obj`/`.stl` natively; a `.glb`/`.gltf` is turned Z up into an MJCF with a geom per colour (cached by content hash).
