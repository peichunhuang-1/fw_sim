"""Camera and depth post-processing Warp kernels (imported only inside Isaac Sim).

Keeps Replicator CUDA annotator buffers on the GPU: strips RGBA -> RGB (cutting PCIe
download volume by 25% and eliminating CPU strided slicing) and runs deterministic depth
range clamping, Gaussian noise, and dropout directly on the GPU.
"""

from __future__ import annotations

from typing import Any

import warp as wp  # pyright: ignore[reportMissingImports]


@wp.kernel
def rgba_to_rgb(src: wp.array3d(dtype=wp.uint8), dst: wp.array3d(dtype=wp.uint8)):
    """Pack an HxWx4 RGBA uint8 CUDA image into contiguous HxWx3 RGB uint8."""
    i, j = wp.tid()
    dst[i, j, 0] = src[i, j, 0]
    dst[i, j, 1] = src[i, j, 1]
    dst[i, j, 2] = src[i, j, 2]


@wp.kernel
def depth_process(
    src: wp.array2d(dtype=wp.float32),
    dst: wp.array2d(dtype=wp.float32),
    width: int,
    rmin: float,
    rmax: float,
    range_sigma: float,
    range_scale: float,
    dropout: float,
    seed: int,
    inf_val: float,
):
    """Apply range clamping (`[rmin, rmax]`, `rmax < 0` disables upper bound), deterministic
    Gaussian depth noise (`sigma = range_sigma + range_scale * d`), and random dropout on GPU."""
    i, j = wp.tid()
    d = src[i, j]
    if not (d > 0.0 and d < 1.0e30):
        dst[i, j] = inf_val
        return
    if (rmin > 0.0 and d < rmin) or (rmax > 0.0 and d > rmax):
        dst[i, j] = inf_val
        return
    if seed != 0:
        state = wp.rand_init(seed, i * width + j)
        if range_sigma > 0.0 or range_scale > 0.0:
            sigma = range_sigma + range_scale * d
            d = d + wp.randn(state) * sigma
            if d <= 0.0 or (rmin > 0.0 and d < rmin) or (rmax > 0.0 and d > rmax):
                dst[i, j] = inf_val
                return
        if dropout > 0.0 and wp.randf(state) < dropout:
            dst[i, j] = inf_val
            return
    dst[i, j] = d


_WARMED: set[str] = set()


def warm_up(device: Any) -> None:
    """Compile camera kernels once per device (cached on disk by Warp after first run)."""
    key = str(device)
    if key in _WARMED:
        return
    wp.launch(
        rgba_to_rgb,
        dim=(2, 2),
        device=device,
        inputs=[
            wp.zeros((2, 2, 4), dtype=wp.uint8, device=device),
            wp.zeros((2, 2, 3), dtype=wp.uint8, device=device),
        ],
    )
    wp.launch(
        depth_process,
        dim=(2, 2),
        device=device,
        inputs=[
            wp.zeros((2, 2), dtype=wp.float32, device=device),
            wp.zeros((2, 2), dtype=wp.float32, device=device),
            2,
            0.0,
            -1.0,
            0.0,
            0.0,
            0.0,
            0,
            float("inf"),
        ],
    )
    wp.synchronize_device(device)
    _WARMED.add(key)
