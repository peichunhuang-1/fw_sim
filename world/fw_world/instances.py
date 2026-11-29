"""Robots placed in the world: import a robot.yaml's model, put it at /World/<ns>, describe it.

S1 places the robot only: what the world builds from robot.yaml (sensors S2/S4, actuators S3,
truth S2) is added stage by stage, and /fw_sim/world lists only what was built, as the protocol
requires (fw goes by that list).
"""

import os

from . import protocol

USD_OUT = "/tmp/fw_sim/usd"  # where URDFs are imported to: the world makes it at boot, as the image's user


class Instance:
    def __init__(self, ns, robot, prim, usd, position=(0.0, 0.0, 0.0), yaw=0.0):
        self.ns, self.robot, self.prim, self.usd = ns, robot, prim, usd
        self.position, self.yaw = [float(x) for x in position], float(yaw)  # where it was placed (world.yaml)
        self.sensors, self.actuators, self.truth = [], [], []  # names actually built

    def describe(self):
        return protocol.describe_instance(self.ns, self.robot, self.sensors, self.actuators, self.truth)

    def summary(self):
        r = self.robot
        return {"ns": self.ns, "robot": r["name"], "path": r["path"], "prim": self.prim, "position": self.position, "yaw": self.yaw,
                "built": {"sensors": self.sensors, "actuators": self.actuators, "truth": self.truth},
                "topics": protocol.instance_topics(self.ns, r),
                # the built cameras and depths: what a view can show ("<ns>/<name>", views.CameraView)
                "cameras": {n: {"kind": e["kind"], "width": int(e.get("width", 640)), "height": int(e.get("height", 480)),
                                "rate": e.get("rate")}
                            for n, e in sorted(r["sensors"].items()) if n in self.sensors and e["kind"] in ("camera", "depth")},
                "declared": {"sensors": sorted(r["sensors"]), "actuators": sorted(r["actuators"]), "truth": r["truth"]}}


class Instances:
    def __init__(self, log):
        self.log = log
        self.by_ns = {}

    def namespaces(self):
        return set(self.by_ns)

    def describe(self):
        return [self.by_ns[ns].describe() for ns in sorted(self.by_ns)]

    def add(self, robot_yaml, ns=None, position=None, yaw=0.0):
        robot = protocol.load_robot(robot_yaml)
        ns = ns or protocol.next_ns(self.namespaces())
        if not protocol.NAME.match(ns):
            raise ValueError(f"instance name '{ns}': {protocol.ROBOT_NAME_RULE}")
        if ns in self.by_ns:
            raise ValueError(f"instance {ns!r} is already in the world")
        usd = self.model_usd(robot, ns)
        prim = f"/World/{ns}"
        if position is None:
            position = [0.0, 1.0 * len(self.by_ns), 0.0]  # side by side, 1 m apart
        self.place(usd, prim, position, yaw)
        inst = Instance(ns, robot, prim, usd, position, yaw)
        self.by_ns[ns] = inst
        self.log(f"placed {robot['name']} as {ns} at {prim} ({position[0]:g}, {position[1]:g}, {position[2]:g}), yaw {yaw:g}°")
        return inst

    def model_usd(self, robot, ns):
        model = robot["model"]
        if not model.lower().endswith(".urdf"):
            return model
        from isaacsim.asset.importer.urdf import URDFImporter, URDFImporterConfig

        out = os.path.join(USD_OUT, ns)
        os.makedirs(out, exist_ok=True)
        config = URDFImporterConfig(urdf_path=model, usd_path=out, fix_base=False)
        usd = URDFImporter(config).import_urdf()
        self.log(f"{robot['name']}: imported {os.path.basename(model)} to {usd}")
        return usd

    def place(self, usd, prim, position, yaw=0.0):
        import isaacsim.core.experimental.utils.stage as stage_utils
        from pxr import Gf, UsdGeom

        p = stage_utils.add_reference_to_stage(usd_path=usd, path=prim)
        # The URDF importer puts rigid bodies, joints and the articulation root behind a "Physics"
        # variant set (mujoco / none / physics / physx) with nothing selected: without "physx" the
        # robot is not in PhysX at all. A user's .usd with that set gets the same choice.
        vsets = p.GetVariantSets()
        if "Physics" in vsets.GetNames() and "physx" in vsets.GetVariantSet("Physics").GetVariantNames():
            vsets.GetVariantSet("Physics").SetVariantSelection("physx")
        xf = UsdGeom.XformCommonAPI(p)
        xf.SetTranslate(Gf.Vec3d(*[float(x) for x in position]))
        xf.SetRotate(Gf.Vec3f(0.0, 0.0, float(yaw)))  # degrees about z

    def get(self, ns):
        inst = self.by_ns.get(ns)
        if inst is None:
            raise ValueError(f"no instance {ns!r} (there are: {', '.join(sorted(self.by_ns)) or 'none'})")
        return inst

    def link_path(self, ns, link):
        """The prim of the link named `link` in instance `ns`: robot.yaml's `frame`. The URDF importer
        nests links (/World/r1/Geometry/base_link/fl_wheel), so it is found by name in the subtree."""
        import isaacsim.core.experimental.utils.stage as stage_utils
        from pxr import Usd

        inst = self.get(ns)
        root = stage_utils.get_current_stage().GetPrimAtPath(inst.prim)
        for prim in Usd.PrimRange(root):
            if prim.GetName() == link and prim.IsA(__import__("pxr").UsdGeom.Xformable):
                return str(prim.GetPath())
        raise ValueError(f"{ns}: no link {link!r} under {inst.prim}")

    def remove(self, ns):
        import isaacsim.core.experimental.utils.stage as stage_utils

        inst = self.by_ns.pop(ns, None)
        if inst is None:
            raise ValueError(f"no instance {ns!r} (there are: {', '.join(sorted(self.by_ns)) or 'none'})")
        stage_utils.delete_prim(inst.prim)
        self.log(f"removed {ns}")
        return inst
