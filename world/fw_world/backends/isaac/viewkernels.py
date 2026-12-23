"""The kernels that make a view's frame, on the GPU: BGRA, as the RTSP server takes it (omni.kit.livestream.rtsp), each
of the source's pixels `s` x `s`."""

from typing import Any

import numpy as np
import warp as wp  # pyright: ignore[reportMissingImports]


@wp.kernel
def rgba(src: wp.array3d(dtype=wp.uint8), dst: wp.array3d(dtype=wp.uint8), s: int):
    """An RGB or RGBA image."""
    i, j = wp.tid()
    y = i // s
    x = j // s
    dst[i, j, 0] = src[y, x, 2]
    dst[i, j, 1] = src[y, x, 1]
    dst[i, j, 2] = src[y, x, 0]
    dst[i, j, 3] = wp.uint8(255)


@wp.kernel
def depth(
    src: wp.array2d(dtype=wp.float32),
    lut: wp.array2d(dtype=wp.uint8),
    dst: wp.array3d(dtype=wp.uint8),
    s: int,
    far: float,
):
    """A depth image (m) in false colour (lut: 256 BGR colours, near to far); nothing (inf, nan, 0) black."""
    i, j = wp.tid()
    d = src[i // s, j // s]
    if d > 0.0 and d < 1.0e30:
        c = int(wp.clamp(d / far, 0.0, 1.0) * 255.0)
        dst[i, j, 0] = lut[c, 0]
        dst[i, j, 1] = lut[c, 1]
        dst[i, j, 2] = lut[c, 2]
    else:
        dst[i, j, 0] = wp.uint8(0)
        dst[i, j, 1] = wp.uint8(0)
        dst[i, j, 2] = wp.uint8(0)
    dst[i, j, 3] = wp.uint8(255)


@wp.kernel
def fill(dst: wp.array3d(dtype=wp.uint8), b: wp.uint8, g: wp.uint8, r: wp.uint8):
    i, j = wp.tid()
    dst[i, j, 0] = b
    dst[i, j, 1] = g
    dst[i, j, 2] = r
    dst[i, j, 3] = wp.uint8(255)


def warm_up(device: Any) -> None:
    """Compile them now (warp does at a kernel's first launch; it keeps them on disk), not at a view's first frame."""
    image = wp.zeros((2, 2, 4), dtype=wp.uint8, device=device)
    out = wp.zeros((2, 2, 4), dtype=wp.uint8, device=device)
    metres = wp.zeros((2, 2), dtype=wp.float32, device=device)
    colours = wp.zeros((256, 3), dtype=wp.uint8, device=device)
    wp.launch(rgba, dim=(2, 2), device=device, inputs=[image, out, 1])
    wp.launch(depth, dim=(2, 2), device=device, inputs=[metres, colours, out, 1, 1.0])
    wp.launch(fill, dim=(2, 2), device=device, inputs=[out, wp.uint8(0), wp.uint8(0), wp.uint8(0)])
    wp.synchronize_device(device)


def lut(device: Any, colours: np.ndarray) -> Any:
    """The false-colour table on the device: colours (256, 3) RGB uint8, stored BGR."""
    return wp.array(np.ascontiguousarray(colours[:, ::-1]), dtype=wp.uint8, device=device)
