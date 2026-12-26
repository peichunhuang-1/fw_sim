# What each backend does with a model

Generated from each backend's `BackendCapabilities` (`python -m fw_world.authoring.backends`); `fw-sim spec backends --json` gives the same as JSON.

An asset imported with `fw-sim asset import` carries a model for each backend (asset.yaml `model:` map), so it looks and collides the same everywhere: `isaac` a USD with a UsdPreviewSurface per colour, `mujoco` and `genesis` an MJCF with a visual geom per colour, both with the same boxes and convex hulls to collide as, and `default` a standard glTF. A raw `file:` (or a v1 asset with one model) goes through the conversions below, which lose more.

| | isaac | mujoco | genesis | mock |
|---|---|---|---|---|
| asset.yaml model key it loads | isaac | mujoco | genesis | mock |
| model files (file:, model:) | .urdf, .usd, .usda, .usdc | .urdf, .xml, .mjcf | .urdf, .xml, .mjcf, .obj, .glb | .urdf, .usd, .usda, .usdc, .xml |
| mesh files | .usd, .usda, .usdc, .glb, .gltf, .obj, .stl | .obj, .stl, .glb, .gltf | .glb, .gltf, .obj, .stl, .ply |  |
| colours | yes (UsdPreviewSurface) | MJCF: one rgba per geom (imported assets: a geom per colour); a bare mesh: one colour | MJCF: one rgba per geom (imported assets: a geom per colour); a raw mesh: its materials | n/a (nothing is drawn: boxes stand in) |
| textures | USD: yes; glTF/OBJ through omni.kit.asset_converter (cached, metres, Z up) | no (baked to face colours on import) | imported assets: baked to face colours (MJCF); a raw mesh: as Genesis's loader reads it | no |
| collision shapes | its own colliders (imported assets have them); a model without any: PhysX convex decomposition / convex hull / box of its meshes (asset.yaml collision) | MJCF: its collision geoms; a glTF: as asset.yaml's collision says; a bare mesh: its convex hull | MJCF: its collision geoms; a mesh: convex decomposition (CoACD, convexify=True) | its bounding box |

Axes and units: every backend takes metres and Z up. glTF files are Y-up by their spec: an imported asset is already turned, and a raw `.glb` `file:` is turned by Isaac's converter and by the MuJoCo path. OBJ/STL say neither. Import models as assets rather than placing raw files, and confirm with `fw-sim world test`.

