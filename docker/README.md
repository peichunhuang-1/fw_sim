# fw_sim Per-Backend Runtime Images

Each simulator backend keeps its own isolated, minimal runtime environment instead of bundling all engines into one monolithic image. The `fw_world` Python code is always bind-mounted read-only at `/fw_sim/world` from the extension's `dist/world`, so updating the extension never requires rebuilding these images.

| Backend | Image / Runtime | Approx. Size | GPU Required | Build / Pull |
|---|---|---|---|---|
| **Isaac Sim** | `nvcr.io/nvidia/isaac-sim:6.1.0` | ~10 GB download | Yes (NVIDIA) | `docker pull nvcr.io/nvidia/isaac-sim:6.1.0` |
| **Genesis** | `fw-sim-genesis:humble-<hash>` (`Dockerfile.genesis`) | ~18 GB | No; one draws the pictures faster | Built by the extension on first start (`docker build -f docker/Dockerfile.genesis -t fw-sim-genesis:humble world` by hand) |
| **MuJoCo** | `fw-sim-mujoco:humble-<hash>` (`Dockerfile.mujoco`) | ~1.2 GB | No; one draws the pictures faster | Built by the extension on first start (`docker build -f docker/Dockerfile.mujoco -t fw-sim-mujoco:humble world` by hand) |
| **Mock** | Isolated venv `~/.local/share/fw_sim/envs/mock` | ~25 MB | No | Auto-installed by extension (`Prepare / Install`); no ROS 2 |

MuJoCo and Genesis run in Docker, not in a local Python, so the world has ROS 2 Humble whatever the host has:
in a local Python without `rclpy` the server starts without ROS 2, and fw never finds `/fw_sim/world`.
Ubuntu only for now (Docker on macOS has no Metal, and DDS does not cross its VM). The image's tag is a hash of
its Dockerfile and requirements, so a change to either builds a new image on the next start.

## Shared OmniPerception LiDAR Scan Cache

Livox non-repetitive scan tables (`mid360`, `avia`, `horizon`, `hap`, `mid40`, `mid70`, `tele`, ~43 MB total from
`aCodeDog/OmniPerception` @ `a1059ae3`) are never stored in git, `.vsix`, or duplicated inside Docker images.
Instead, a single shared cache lives on the host at `~/.local/share/fw_sim/packages/omniperception` (override via
`FW_SIM_OMNIPERCEPTION_DIR`) and is bind-mounted read-only at `/opt/omniperception` into Isaac Sim, Genesis, and
MuJoCo containers. The VS Code extension automatically fetches any needed table once (with SHA-256 verification)
before starting a world or adding a robot; from the CLI you can also run `fw-sim sensor list` or
`fw-sim sensor fetch mid360` (or `all`).
