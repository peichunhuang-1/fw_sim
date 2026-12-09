# fw_sim Per-Backend Runtime Images

Each simulator backend keeps its own isolated, minimal runtime environment instead of bundling all engines into one monolithic image. The `fw_world` Python code is always bind-mounted read-only at `/fw_sim/world` from the extension's `dist/world`, so updating the extension never requires rebuilding these images.

| Backend | Image / Runtime | Approx. Size | GPU Required | Build / Pull |
|---|---|---|---|---|
| **Isaac Sim** | `nvcr.io/nvidia/isaac-sim:6.1.0` | ~10 GB download | Yes (NVIDIA) | `docker pull nvcr.io/nvidia/isaac-sim:6.1.0` |
| **Genesis** | `fw-sim-genesis:humble-<hash>` (`Dockerfile.genesis`) | ~6–8 GB | Yes (NVIDIA, CUDA) | Built by the extension on first start (`docker build -f docker/Dockerfile.genesis -t fw-sim-genesis:humble world` by hand) |
| **MuJoCo** | `fw-sim-mujoco:humble-<hash>` (`Dockerfile.mujoco`) | ~1.2 GB | No (OSMesa) | Built by the extension on first start (`docker build -f docker/Dockerfile.mujoco -t fw-sim-mujoco:humble world` by hand) |
| **Mock** | Isolated venv `~/.local/share/fw_sim/envs/mock` | ~25 MB | No | Auto-installed by extension (`Prepare / Install`); no ROS 2 |

MuJoCo and Genesis run in Docker, not in a local Python, so the world has ROS 2 Humble whatever the host has:
in a local Python without `rclpy` the server starts without ROS 2, and fw never finds `/fw_sim/world`.
Ubuntu only for now (Docker on macOS has no Metal, and DDS does not cross its VM). The image's tag is a hash of
its Dockerfile and requirements, so a change to either builds a new image on the next start.
