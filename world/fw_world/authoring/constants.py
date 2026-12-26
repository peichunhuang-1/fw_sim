"""Zero-dependency authoring schema constants shared across CLI, manifests, mesh normalisation, and export."""

from __future__ import annotations

FRONTS = ("-Y", "+X", "+Y", "-X")
PLACEMENTS = ("floor", "ground", "wall", "on_top", "ceiling")
COLLISIONS = ("pieces", "coacd", "convex_hull", "box", "none")
VIEW_NAMES = ("top", "iso", "front", "side")
DEFAULT_RGB = (0.7, 0.7, 0.7)
QUANTISE_STEPS = 31
