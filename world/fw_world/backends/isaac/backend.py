"""Isaac Sim SimBackend adapter implementing the core PhysicsEngine + RenderEngine contract.

Bridges existing Isaac Sim USD/PhysX/Replicator modules behind `fw_world.core.interfaces`
without breaking the existing `fw_world.main` entrypoint or Docker startup flow.
"""

from __future__ import annotations

from typing import Any

from ...core.interfaces import (
    BackendCapabilities,
    BodyPose,
    RobotState,
    SceneState,
    SimBackend,
    ViewFrame,
)

ISAAC_CAPABILITIES = BackendCapabilities(
    lockstep=True,
    hot_edit_pose=True,
    hot_edit_topology="in_place",
    views_stream=("rtsp_h264",),
    model_formats=(".urdf", ".usd", ".usda", ".usdc"),
    sensors=("imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps"),
    particles=False,
    asset_model_key="isaac",
    mesh_formats=(".usd", ".usda", ".usdc", ".glb", ".gltf", ".obj", ".stl"),
    keeps_colors="yes (UsdPreviewSurface)",
    keeps_textures="USD: yes; glTF/OBJ through omni.kit.asset_converter (cached, metres, Z up)",
    collision_approx="PhysX convex decomposition / convex hull / box (asset.yaml collision)",
)


class IsaacBackend(SimBackend):
    """Thin SimBackend adapter around a running Isaac `WorldServer` instance."""

    backend_name = "isaac"
    render_backend_name = "isaac"

    def __init__(self, server: Any | None = None) -> None:
        self._server = server

    def _require_server(self) -> Any:
        if self._server is None:
            raise RuntimeError("IsaacBackend requires an initialized Isaac WorldServer")
        return self._server

    def capabilities(self) -> BackendCapabilities:
        return ISAAC_CAPABILITIES

    def startup(self, world_ir: dict[str, Any]) -> None:
        self._require_server()

    def step(self, dt: float) -> None:
        self._require_server().sim.step()

    def reset(self) -> None:
        self._require_server().reload_physics()

    def shutdown(self) -> None:
        if self._server is not None:
            self._server.close()

    def export_state(self, t_ns: int) -> SceneState:
        srv = self._require_server()
        obj_poses = {name: BodyPose(position=list(o["position"])) for name, o in srv.objects.items()}
        robots: dict[str, RobotState] = {}
        for ns, inst in srv.instances.by_ns.items():
            robots[ns] = RobotState(ns=ns, root_pose=BodyPose(position=list(inst.position)))
        return SceneState(t_ns=t_ns, objects=obj_poses, robots=robots)

    def apply_state(self, state: SceneState) -> None:
        # In unified Isaac mode physics and rendering share the same USD/Fabric stage (zero-copy).
        return

    def objects_spec(self) -> dict[str, Any]:
        return dict(self._require_server().objects)

    def instances_describe(self) -> list[dict[str, Any]]:
        return self._require_server().instances.describe()

    def instances_summary(self) -> list[dict[str, Any]]:
        return self._require_server().instance_summaries()

    def namespaces(self) -> set[str]:
        return self._require_server().instances.namespaces()

    def upsert_object(self, name: str, spec: dict[str, Any]) -> dict[str, Any]:
        srv = self._require_server()
        if name in srv.objects:
            srv.remove_box(name)
        path = srv.make_box(name, spec.get("box", [1, 1, 1]), spec.get("position", [0, 0, 0.5]))
        srv.instances_changed()
        return {"path": path}

    def update_object_pose(
        self,
        name: str,
        position: list[float],
        yaw: float | None = None,
        rotation: list[float] | None = None,
    ) -> dict[str, Any]:
        return self._require_server().update_box_pose(name, position)

    def remove_object(self, name: str) -> None:
        srv = self._require_server()
        srv.remove_box(name)
        srv.instances_changed()

    def add_instance(
        self,
        robot_yaml: str,
        ns: str | None = None,
        position: list[float] | None = None,
        yaw: float = 0.0,
    ) -> dict[str, Any]:
        res = self._require_server().handle(
            {"cmd": "add_instance", "robot_yaml": robot_yaml, "ns": ns, "position": position, "yaw": yaw}
        )
        return res["instance"]

    def remove_instance(self, ns: str) -> None:
        self._require_server().handle({"cmd": "remove_instance", "ns": ns})

    def reload_world(self, world_ir: dict[str, Any]) -> None:
        raise NotImplementedError("IsaacBackend supports in_place edits; full reload is unnecessary")

    def render_view(self, view_spec: dict[str, Any], width: int, height: int, t_ns: int) -> ViewFrame | None:
        # Isaac streams spectator views directly via NVENC RTSP (views.py).
        return None
