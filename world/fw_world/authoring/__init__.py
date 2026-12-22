"""World authoring tools: import 3D models as normalised assets, check and render worlds (fw-sim CLI and MCP).

The conventions every asset and world follows (spec/conventions.md): Z up, metres, an asset's base at z = 0 and centred
in x/y, its front facing -Y at yaw 0. Imports bring a model to them; nothing at run time has to guess.

Needs the `authoring` extra (trimesh, usd-core, pillow, matplotlib; mcp for the MCP server): world/requirements/authoring.txt.
"""
