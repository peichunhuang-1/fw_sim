"""Robots placed in the world: import a robot.yaml's model, put it at /World/<ns>, describe it.

S1 places the robot only: what the world builds from robot.yaml (sensors S2/S4, actuators S3,
truth S2) is added stage by stage, and /fw_sim/world lists only what was built, as the protocol
requires (fw goes by that list).
"""

from __future__ import annotations

import os
from collections.abc import Callable, Sequence
from typing import Any

from . import protocol

USD_OUT = "/tmp/fw_sim/usd"  # where URDFs are imported to: the world makes it at boot, as the image's user


class Instance:
    def __init__(
        self,
        ns: str,
        robot: dict[str, Any],
        prim: str,
        usd: str,
        position: Sequence[float] = (0.0, 0.0, 0.0),
        yaw: float = 0.0,
    ) -> None:
        self.ns, self.robot, self.prim, self.usd = ns, robot, prim, usd
        self.position = [float(x) for x in position]
        self.yaw = float(yaw)
        self.sensors: list[str] = []
        self.actuators: list[str] = []
        self.truth: list[str] = []

    def describe(self) -> dict[str, Any]:
        return protocol.describe_instance(self.ns, self.robot, self.sensors, self.actuators, self.truth)

    def summary(self) -> dict[str, Any]:
        r = self.robot
        return {
            "ns": self.ns,
            "robot": r["name"],
            "path": r["path"],
            "prim": self.prim,
            "position": self.position,
            "yaw": self.yaw,
            "built": {"sensors": self.sensors, "actuators": self.actuators, "truth": self.truth},
            "topics": protocol.instance_topics(self.ns, r),
            "cameras": {
                n: {
                    "kind": e["kind"],
                    "width": int(protocol.camera_model(e)["width"]),
                    "height": int(protocol.camera_model(e)["height"]),
                    "rate": e.get("rate"),
                }
                for n, e in sorted(r["sensors"].items())
                if n in self.sensors and e["kind"] in ("camera", "depth")
            },
            "declared": {
                "sensors": sorted(r["sensors"]),
                "actuators": sorted(r["actuators"]),
                "truth": r["truth"],
            },
        }


class Instances:
    def __init__(self, log: Callable[..., None]) -> None:
        self.log = log
        self.by_ns: dict[str, Instance] = {}

    def namespaces(self) -> set[str]:
        return set(self.by_ns)

    def describe(self) -> list[dict[str, Any]]:
        return [self.by_ns[ns].describe() for ns in sorted(self.by_ns)]

    def add(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: Sequence[float] | None = None,
        yaw: float = 0.0,
    ) -> Instance:
        robot = protocol.load_robot(robot_yaml)
        ns = ns or protocol.next_ns(self.namespaces())
        if not protocol.NAME.match(ns):
            raise ValueError(f"instance name '{ns}': {protocol.ROBOT_NAME_RULE}")
        if ns in self.by_ns:
            raise ValueError(f"instance {ns!r} is already in the world")
        usd = self.model_usd(robot, ns)
        prim = f"/World/{ns}"
        pos = list(position) if position is not None else [0.0, 1.0 * len(self.by_ns), 0.0]
        self.place(usd, prim, pos, yaw)
        inst = Instance(ns, robot, prim, usd, pos, yaw)
        self.by_ns[ns] = inst
        self.log(f"placed {robot['name']} as {ns} at {prim} ({pos[0]:g}, {pos[1]:g}, {pos[2]:g}), yaw {yaw:g}°")
        return inst

    def model_usd(self, robot: dict[str, Any], ns: str) -> str:
        model: str = robot["model"]
        if not model.lower().endswith(".urdf"):
            return model
        from isaacsim.asset.importer.urdf import URDFImporter, URDFImporterConfig  # pyright: ignore[reportMissingImports]

        out = os.path.join(USD_OUT, ns)
        os.makedirs(out, exist_ok=True)
        config = URDFImporterConfig(urdf_path=model, usd_path=out, fix_base=False)
        usd: str = URDFImporter(config).import_urdf()
        self.log(f"{robot['name']}: imported {os.path.basename(model)} to {usd}")
        return usd

    def place(self, usd: str, prim: str, position: Sequence[float], yaw: float = 0.0) -> None:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
        from pxr import Gf, UsdGeom  # pyright: ignore[reportMissingImports]

        p = stage_utils.add_reference_to_stage(usd_path=usd, path=prim)
        vsets = p.GetVariantSets()
        if "Physics" in vsets.GetNames() and "physx" in vsets.GetVariantSet("Physics").GetVariantNames():
            vsets.GetVariantSet("Physics").SetVariantSelection("physx")
        xf = UsdGeom.XformCommonAPI(p)
        xf.SetTranslate(Gf.Vec3d(*[float(x) for x in position]))
        xf.SetRotate(Gf.Vec3f(0.0, 0.0, float(yaw)))

    def get(self, ns: str) -> Instance:
        inst = self.by_ns.get(ns)
        if inst is None:
            raise ValueError(f"no instance {ns!r} (there are: {', '.join(sorted(self.by_ns)) or 'none'})")
        return inst

    def link_path(self, ns: str, link: str) -> str:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]
        from pxr import Usd, UsdGeom  # pyright: ignore[reportMissingImports]

        inst = self.get(ns)
        root = stage_utils.get_current_stage().GetPrimAtPath(inst.prim)
        for prim in Usd.PrimRange(root):
            if prim.GetName() == link and prim.IsA(UsdGeom.Xformable):  # pyright: ignore[reportCallIssue, reportArgumentType]  types-usd: the schema class is taken too
                return str(prim.GetPath())
        raise ValueError(f"{ns}: no link {link!r} under {inst.prim}")

    def remove(self, ns: str) -> Instance:
        import isaacsim.core.experimental.utils.stage as stage_utils  # pyright: ignore[reportMissingImports]

        inst = self.by_ns.pop(ns, None)
        if inst is None:
            raise ValueError(f"no instance {ns!r} (there are: {', '.join(sorted(self.by_ns)) or 'none'})")
        stage_utils.delete_prim(inst.prim)
        self.log(f"removed {ns}")
        return inst
