// Runtime factory creating the SimulatorRuntime matching the configured backend.

import { Docker } from "../docker";
import { type BackendKind } from "../shared/types";
import { DockerBackendRuntime, DockerIsaacRuntime } from "./docker_runtime";
import { LocalProcessRuntime } from "./local_runtime";
import { RemoteRuntime } from "./remote_runtime";
import { type SimulatorRuntime } from "./types";

export const BACKEND_DESCRIPTORS: Record<BackendKind, { label: string; description: string }> = {
  isaac: { label: "Isaac Sim (Docker)", description: "NVIDIA Isaac Sim headless in Docker (GPU)" },
  genesis: {
    label: "Genesis (Docker)",
    description: "Genesis physics & rendering engine in Docker with ROS 2 Humble (GPU)",
  },
  mujoco: { label: "MuJoCo (Docker)", description: "MuJoCo rigid-body physics & renderer in Docker with ROS 2 Humble" },
  mock: { label: "Mock (Local Headless)", description: "Lightweight pure-Python kinematic backend (no GPU/Docker)" },
  remote: { label: "Remote Server", description: "Connect to an existing remote fw_world server" },
};

export function createRuntime(kind: BackendKind, docker = new Docker(), noRos = false): SimulatorRuntime {
  switch (kind) {
    case "isaac":
      return new DockerIsaacRuntime(docker);
    case "genesis":
    case "mujoco":
      return new DockerBackendRuntime(kind, docker);
    case "mock":
      return new LocalProcessRuntime(kind, noRos);
    case "remote":
      return new RemoteRuntime();
  }
}
