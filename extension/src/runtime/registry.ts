// Runtime factory creating the SimulatorRuntime matching the configured backend.

import { Docker } from "../docker";
import { BackendKind } from "../shared/types";
import { DockerIsaacRuntime } from "./docker_runtime";
import { LocalProcessRuntime } from "./local_runtime";
import { RemoteRuntime } from "./remote_runtime";
import { SimulatorRuntime } from "./types";

export const BACKEND_DESCRIPTORS: Record<BackendKind, { label: string; description: string }> = {
  isaac: { label: "Isaac Sim (Docker)", description: "NVIDIA Isaac Sim headless in Docker (GPU)" },
  genesis: { label: "Genesis (Local Python)", description: "Genesis physics & rendering engine (local Python)" },
  mujoco: { label: "MuJoCo (Local Python)", description: "MuJoCo rigid-body physics & renderer (local Python)" },
  mock: { label: "Mock (Local Headless)", description: "Lightweight pure-Python kinematic backend (no GPU/Docker)" },
  remote: { label: "Remote Server", description: "Connect to an existing remote fw_world server" },
};

export function createRuntime(kind: BackendKind, docker = new Docker(), noRos = false): SimulatorRuntime {
  switch (kind) {
    case "isaac":
      return new DockerIsaacRuntime(docker);
    case "genesis":
    case "mujoco":
    case "mock":
      return new LocalProcessRuntime(kind, noRos);
    case "remote":
      return new RemoteRuntime();
  }
}
