"""`fw-sim world test`: load a world into a backend on its own (no ROS, no fw, never the user's running sim), step it,
and say what went wrong: what does not load, what falls through the floor, flies off or explodes; and a picture from
the backend itself. With --docker it runs in a throw-away container of fw_sim's backend image (the one the extension
built), its paths mounted read-only at the same place, no ports published.

  python -m fw_world.authoring.loadtest <ir.json> --backend mujoco --steps 500 [--render out.png]   (in-process)
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
WORLD_CODE = HERE.parents[1]  # the folder holding fw_world


def _backend(kind: str) -> Any:
    if kind == "mujoco":
        from ..backends.mujoco import MuJoCoBackend

        return MuJoCoBackend()
    if kind == "genesis":
        from ..backends.genesis import GenesisBackend

        return GenesisBackend()
    if kind == "mock":
        from ..backends.mock import MockBackend

        return MockBackend()
    raise ValueError(f"backend {kind!r}: mujoco, genesis or mock")


def overview_view(ir: dict[str, Any]) -> dict[str, Any]:
    """A fixed view that sees every object: from the south-west, above."""
    from ..core.bodies import flatten_objects

    pts = [o["position"] for _, o in flatten_objects(ir.get("objects") or {})]
    pts += [r["position"] for r in (ir.get("robots") or {}).values()]
    if not pts:
        pts = [[0.0, 0.0, 0.0]]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    cx, cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
    r = max(max(xs) - min(xs), max(ys) - min(ys), 4.0) / 2
    d = r * 1.6 + 2
    return {"position": [cx - d * 0.6, cy - d * 0.8, d * 0.8], "look_at": [cx, cy, 0.0], "fov": 70}


def run_ir(ir: dict[str, Any], *, backend: str, steps: int, render: str | None) -> dict[str, Any]:
    """Loads a WorldIR (paths readable here) into the backend, steps it, reports."""
    from .. import world_schema

    spec = world_schema.world_spec(ir)
    b = _backend(backend)
    try:
        try:
            b.startup(spec)
        except Exception as e:  # what does not load: the backend's own message
            return {"ok": False, "backend": backend, "loaded": False, "error": f"{type(e).__name__}: {e}"}
        dt = spec["physics_dt"]
        s0 = b.export_state(0)
        for _ in range(steps):
            b.step(dt)
        s1 = b.export_state(int(steps * dt * 1e9))
        moved: list[dict[str, Any]] = []
        for name, p1 in s1.objects.items():
            p0 = s0.objects.get(name)
            if p0 is None:
                continue
            d = math.dist(p0.position, p1.position)
            bad = any(not math.isfinite(x) for x in p1.position)
            if bad or d > 0.05:
                what = (
                    "exploded (NaN)"
                    if bad
                    else "fell through the floor"
                    if p1.position[2] < -0.5
                    else "flew off"
                    if d > 5
                    else "moved"
                )
                moved.append(
                    {
                        "object": name,
                        "what": what,
                        "from": [round(x, 3) for x in p0.position],
                        "to": [round(x, 3) for x in p1.position],
                        "distance": round(d, 3) if not bad else None,
                    }
                )
        robots = {}
        for ns, r in s1.robots.items():
            p = r.root_pose.position
            r_bad = any(not math.isfinite(x) for x in p)
            r0 = s0.robots.get(ns)
            r_dist = None if r_bad or r0 is None else math.dist(r0.root_pose.position, p)
            robots[ns] = {
                "position": [round(x, 3) if math.isfinite(x) else None for x in p],
                "fell": (not r_bad) and p[2] < -0.5,
                "exploded": r_bad,
                "flew_off": (not r_bad) and (abs(p[2]) > 10 or (r_dist is not None and r_dist > 5)),
            }
        out: dict[str, Any] = {
            "ok": not any(
                m["what"] in ("exploded (NaN)", "fell through the floor", "flew off")
                or (m["distance"] is not None and m["distance"] > 0.5)
                for m in moved
            )
            and not any(r["fell"] or r["exploded"] or r["flew_off"] for r in robots.values()),
            "backend": backend,
            "loaded": True,
            "objects": len(s1.objects),
            "steps": steps,
            "seconds": round(steps * dt, 3),
            "moved": moved,
            "robots": robots,
        }
        if render:
            try:
                view = world_schema.view_spec("test", overview_view(spec))
                frame = b.render_view(view, 1280, 720, 0)
                if frame is not None:
                    from PIL import Image  # pyright: ignore[reportMissingImports]

                    Image.fromarray(frame.rgb).save(render)
                    out["image"] = str(Path(render).resolve())
            except Exception as e:  # rendering needs EGL / OSMesa; the physics result stands without it
                out["render_error"] = f"{type(e).__name__}: {e}"
        return out
    finally:
        with contextlib.suppress(Exception):
            b.shutdown()


def _image(backend: str) -> str:
    r = subprocess.run(
        ["docker", "images", "--format", "{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}", f"fw-sim-{backend}"],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if r.returncode != 0:
        raise RuntimeError(f"docker images failed: {(r.stderr or r.stdout).strip()}")
    tags = sorted(
        (line.split("\t") for line in r.stdout.splitlines() if line.strip()), key=lambda t: t[1], reverse=True
    )
    if not tags:
        raise RuntimeError(
            f"no fw-sim-{backend} image: prepare the {backend} backend once in VS Code (fw sim: Prepare)"
        )
    return tags[0][0]


def _paths_in(ir: dict[str, Any]) -> set[str]:
    out: set[str] = set()

    def walk(objs: dict[str, Any]) -> None:
        for o in objs.values():
            if "file" in o:
                out.add(str(Path(o["file"]).parent))
            if "group" in o:
                walk(o["group"])

    walk(ir.get("objects") or {})
    for r in (ir.get("robots") or {}).values():
        out.add(str(Path(r["robot_yaml"]).parent.parent))
    return out


def run_docker(ir: dict[str, Any], *, backend: str, steps: int, render: str | None) -> dict[str, Any]:
    if not shutil.which("docker"):
        raise RuntimeError("docker is not on PATH")
    image = _image(backend)
    with tempfile.TemporaryDirectory(prefix="fw-sim-test-") as tmp:
        (Path(tmp) / "ir.json").write_text(json.dumps(ir))
        out_json = Path(tmp) / "result.json"
        name = f"fw-sim-test-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        mounts = {str(WORLD_CODE), *_paths_in(ir)}
        argv = [
            "docker",
            "run",
            "--rm",
            "--name",
            name,
            "--network",
            "none",
            "--entrypoint",
            "",
            "-v",
            f"{tmp}:{tmp}",
        ]
        for m in sorted(mounts):
            argv += ["-v", f"{m}:{m}:ro"]
        out_png = f"{tmp}/render.png" if render else None
        argv += [
            "-e",
            f"PYTHONPATH={WORLD_CODE}",
            image,
            "python3",
            "-m",
            "fw_world.authoring.loadtest",
            f"{tmp}/ir.json",
            "--backend",
            backend,
            "--steps",
            str(steps),
            "--out",
            str(out_json),
        ]
        if out_png:
            argv += ["--render", out_png]
        try:
            r = subprocess.run(argv, capture_output=True, text=True, timeout=300, check=False)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(Exception):
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=15, check=False)
            raise
        try:
            if out_json.is_file():
                res = json.loads(out_json.read_text(encoding="utf-8"))
            else:
                res = json.loads(r.stdout.strip().splitlines()[-1])
        except (json.JSONDecodeError, IndexError):
            return {"ok": False, "backend": backend, "loaded": False, "error": (r.stderr or r.stdout)[-3000:]}
        if render and out_png and Path(out_png).exists():
            shutil.copy(out_png, render)
            res["image"] = str(Path(render).resolve())
        res["docker_image"] = image
        return res


def run(
    world_yaml: str | Path,
    *,
    backend: str = "mujoco",
    steps: int = 500,
    render: str | None = None,
    docker: bool = False,
    assets_root: str | None = None,
    robots_root: str | None = None,
) -> dict[str, Any]:
    from . import worldc

    robots_root = robots_root or os.environ.get("FW_SIM_ROBOTS_ROOT")
    if not robots_root:
        candidate = Path(os.environ.get("FW_ASSETS_DIR", str(Path.home() / ".local/share/fw/assets"))) / "robots"
        if candidate.is_dir():
            robots_root = str(candidate)
    ir = worldc.run(
        "wire", str(Path(world_yaml).resolve()), assets_root=assets_root, robots_root=robots_root, backend=backend
    )
    ir.pop("_sources", None)
    notes = []
    if ir.get("robots") and not robots_root:
        notes.append(f"robots left out ({', '.join(ir['robots'])}): pass --robots-root (or FW_SIM_ROBOTS_ROOT)")
        ir["robots"] = {}
    res = (
        run_docker(ir, backend=backend, steps=steps, render=render)
        if docker
        else run_ir(ir, backend=backend, steps=steps, render=render)
    )
    if notes:
        res["notes"] = notes
    return res


def format_result(res: dict[str, Any]) -> str:
    if not res.get("loaded"):
        return f"{res.get('backend')}: did not load: {res.get('error')}"
    lines = [
        f"{res['backend']}: loaded {res['objects']} objects, {res['steps']} steps ({res['seconds']} s): "
        f"{'OK' if res['ok'] else 'PROBLEMS'}"
    ]
    lines += [f"  {m['object']}: {m['what']} {m['from']} -> {m['to']}" for m in res["moved"]]
    for ns, r in res.get("robots", {}).items():
        flags = [
            label for label, key in (("EXPLODED", "exploded"), ("FELL", "fell"), ("FLEW OFF", "flew_off")) if r.get(key)
        ]
        suffix = f" {' '.join(flags)}" if flags else ""
        lines.append(f"  robot {ns}: at {r['position']}{suffix}")
    lines += [f"  note: {n}" for n in res.get("notes", [])]
    if res.get("image"):
        lines.append(f"  picture: {res['image']}")
    if res.get("render_error"):
        lines.append(f"  no picture: {res['render_error']}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="loadtest")
    p.add_argument("ir")
    p.add_argument("--backend", default="mujoco")
    p.add_argument("--steps", type=int, default=500)
    p.add_argument("--render")
    p.add_argument("--out")
    a = p.parse_args(argv)
    res = run_ir(json.loads(Path(a.ir).read_text()), backend=a.backend, steps=a.steps, render=a.render)
    payload = json.dumps(res)
    if a.out:
        Path(a.out).write_text(payload, encoding="utf-8")
    print(payload)
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
