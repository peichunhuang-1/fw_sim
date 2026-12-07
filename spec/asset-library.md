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

### `asset.yaml`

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

Libraries keep raw source models without pre-compiling 3 formats up front:
- **Genesis**: loads `.glb`/`.obj`/`.stl`/`.urdf`/`.xml` directly using built-in `gs.morphs.Mesh(convexify=True, decimate=True)` (CoACD).
- **Isaac Sim**: loads `.usd`/`.urdf` natively; converts `.glb`/`.obj`/`.stl` via `omni.kit.asset_converter` + PhysX `convexDecomposition` (cached).
- **MuJoCo**: loads `.xml`/`.urdf`/`.obj`/`.stl` natively, or uses `obj2mjcf --decompose` / `usd2mjcf` on demand with content-hash caching.
