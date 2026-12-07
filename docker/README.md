# fw_sim Per-Backend Runtime Images

Each simulator backend keeps its own isolated, minimal runtime environment instead of bundling all engines into one monolithic image. The `fw_world` Python code is always bind-mounted read-only at `/fw_sim/world` from the extension's `dist/world`, so updating the extension never requires rebuilding these images.

| Backend | Image / Runtime | Approx. Size | GPU Required | Build / Pull |
|---|---|---|---|---|
| **Isaac Sim** | `nvcr.io/nvidia/isaac-sim:6.1.0` | ~10 GB download | Yes (NVIDIA) | `docker pull nvcr.io/nvidia/isaac-sim:6.1.0` |
| **Genesis** | `fw-sim-genesis:humble` (`Dockerfile.genesis`) or isolated venv `~/.local/share/fw_sim/envs/genesis` | ~6–8 GB | Recommended (CUDA/Metal) | `docker build -f docker/Dockerfile.genesis -t fw-sim-genesis:humble .` |
| **MuJoCo** | `fw-sim-mujoco:humble` (`Dockerfile.mujoco`) or isolated venv `~/.local/share/fw_sim/envs/mujoco` | ~1.2 GB Docker / ~80 MB venv | No (OSMesa/EGL) | `docker build -f docker/Dockerfile.mujoco -t fw-sim-mujoco:humble .` |
| **Mock** | Isolated venv `~/.local/share/fw_sim/envs/mock` | ~25 MB | No | Auto-installed by extension (`Prepare / Install`) |
