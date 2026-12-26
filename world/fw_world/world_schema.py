"""The world as the extension sends it (WorldIR: world.yaml compiled to JSON), checked and with its defaults filled in.

The extension reads and checks world.yaml itself (extension/src/world/schema.ts); these checks guard the shape for any
other client of the control channel. A ValueError names what does not fit.
"""

from __future__ import annotations

import math
from typing import Any

from .common import is_finite_number as _number
from .common import parse_vec3
from .core.bodies import parents_first
from .robot_schema import NAME

FW_WORLD = 1
FW_WORLD_SUPPORTED = (1, 2)
GEO_ORIGIN = (47.3977, 8.5456, 488.0)  # the world's default WGS84 point of its (0, 0, 0)


def check_geo_origin(lat: Any, lon: Any, alt: Any) -> tuple[float, float, float]:
    """Raises ValueError unless (lat, lon, alt) is a WGS84 point: lat in [-90, 90], lon in [-180, 180]."""
    if not all(_number(x) for x in (lat, lon, alt)) or not -90 <= lat <= 90 or not -180 <= lon <= 180:
        raise ValueError(
            f"geo origin ({lat}, {lon}, {alt}): need lat in [-90, 90], lon in [-180, 180], alt a number (m)"
        )
    return float(lat), float(lon), float(alt)


def _positive(v: Any) -> bool:
    return _number(v) and v > 0


def _positives(v: Any, n: int) -> list[float] | None:
    fits = isinstance(v, list) and len(v) == n and all(_positive(x) for x in v)
    return [float(x) for x in v] if fits else None


def _cylinder(c: Any) -> dict[str, float] | None:
    size = _positives([c.get("radius"), c.get("height")] if isinstance(c, dict) else c, 2)
    return {"radius": size[0], "height": size[1]} if size else None


def _sphere(s: Any) -> dict[str, float] | None:
    size = _positives([s.get("radius") if isinstance(s, dict) else s], 1)
    return {"radius": size[0]} if size else None


# An object's shapes besides box and group: what reads it (None: it does not fit), and what it must be
_SHAPES = {
    "cylinder": (_cylinder, "{radius, height} (> 0)"),
    "sphere": (_sphere, "positive radius or {radius}"),
    "plane": (lambda p: _positives(p, 2), "[x, y] (> 0)"),
    "file": (lambda f: f if isinstance(f, str) and f.strip() else None, "a non-empty path"),
}


JOINT_KEYS = ("type", "axis", "at", "range", "start", "damping", "friction", "stiffness", "rest")


def joint_spec(where: str, j: Any) -> dict[str, Any]:
    """How an object moves (core/bodies.py): a hinge (degrees) or a slide (m) along `axis` through `at`, in the object's
    own frame; its `range`, where it `start`s, its `damping` (N m s/rad or N s/m) and `friction` (N m or N), and a spring of
    `stiffness` (N m/rad or N/m) that pulls it to `rest`."""
    if not isinstance(j, dict) or j.get("type") not in ("hinge", "slide"):
        raise ValueError(f"{where} must be a map with type: hinge or slide")
    for k in j:
        if k not in JOINT_KEYS:
            raise ValueError(f"{where}: unknown key {k} (known: {', '.join(JOINT_KEYS)})")
    out: dict[str, Any] = {"type": j["type"]}
    for k in ("axis", "at"):
        if k in j:
            out[k] = parse_vec3(j[k], f"{where}.{k}")
    if "axis" in out and not any(out["axis"]):
        raise ValueError(f"{where}.axis must not be [0, 0, 0]")
    lowest, highest = (-180.0, 180.0) if j["type"] == "hinge" else (-math.inf, math.inf)
    if "range" in j:
        r = j["range"]
        if not (isinstance(r, list) and len(r) == 2 and all(_number(x) for x in r) and r[0] < r[1]):
            raise ValueError(f"{where}.range must be [lowest, highest], got {r!r}")
        if r[0] < lowest or r[1] > highest:
            raise ValueError(f"{where}.range of a hinge must be within -180 and 180 degrees, got {r!r}")
        out["range"] = [float(x) for x in r]
        lowest, highest = out["range"]
    if "start" in j:
        if not _number(j["start"]) or not lowest <= j["start"] <= highest:
            raise ValueError(f"{where}.start must be a number within its range, got {j['start']!r}")
        out["start"] = float(j["start"])
    for k in ("damping", "friction", "stiffness"):
        if k in j:
            if not _number(j[k]) or j[k] < 0:
                raise ValueError(f"{where}.{k} must be at least 0, got {j[k]!r}")
            out[k] = float(j[k])
    if "rest" in j:
        if not _number(j["rest"]):
            raise ValueError(f"{where}.rest must be a number, got {j['rest']!r}")
        if not out.get("stiffness"):
            raise ValueError(f"{where}.rest is where a spring pulls it: it needs stiffness")
        out["rest"] = float(j["rest"])
    return out


def _parent(v: Any, where: str) -> str | None:
    """The name of what something is in the frame of, if there is one."""
    if v is not None and (not isinstance(v, str) or not v):
        raise ValueError(f"{where}.parent must be an object, or a part of one (door/leaf), got {v!r}")
    return v


def _place(o: dict[str, Any], where: str) -> dict[str, Any]:
    """Where something is: its `position`, and the `yaw` or `rotation` (degrees) that it is given with."""
    out: dict[str, Any] = {"position": parse_vec3(o.get("position", [0, 0, 0]), f"{where}.position")}
    if o.get("yaw") is not None:
        if not _number(o["yaw"]):
            raise ValueError(f"{where}.yaw must be a number (degrees), got {o['yaw']!r}")
        out["yaw"] = float(o["yaw"])
    if o.get("rotation") is not None:
        out["rotation"] = parse_vec3(o["rotation"], f"{where}.rotation")
    return out


def object_spec(name: str, o: Any) -> dict[str, Any]:
    """One object: a box, cylinder, sphere, plane, model file, or group of objects, and where it stands: in the world, or
    in the frame of its `parent`, another object or a part of one ("door/leaf"), with which it goes (core/bodies.py)."""
    where = f"objects.{name}"
    if not isinstance(o, dict):
        raise ValueError(f"{where} must be an object map")
    out = _place(o, where)
    shape = next((s for s in ("box", *_SHAPES, "group") if s in o), None)
    if shape is None:
        raise ValueError(f"{where} must have box, cylinder, sphere, plane, file, or group")
    if shape == "box":
        out["box"] = parse_vec3(o["box"], f"{where}.box", True)
    elif shape == "group":
        if not isinstance(o["group"], dict):
            raise ValueError(f"{where}.group must be a map")
        out["group"] = {k: object_spec(f"{name}.{k}", v) for k, v in o["group"].items()}
        if own := [k for k, v in out["group"].items() if "parent" in v]:
            raise ValueError(f"{where}.{own[0]}: what is in a group is in its frame, and has no parent")
    else:
        read, what = _SHAPES[shape]
        out[shape] = read(o[shape])
        if out[shape] is None:
            raise ValueError(f"{where}.{shape} must be {what}, got {o[shape]!r}")

    if o.get("scale") is not None:
        out["scale"] = parse_vec3(o["scale"], f"{where}.scale", True)
    if o.get("color") is not None:
        col = o["color"]
        if not (isinstance(col, list) and len(col) in (3, 4) and all(_number(x) and 0.0 <= x <= 1.0 for x in col)):
            raise ValueError(f"{where}.color must be [r, g, b(, a)] in [0, 1], got {col!r}")
        out["color"] = [float(x) for x in col]
    if o.get("static") is not None:
        if not isinstance(o["static"], bool):
            raise ValueError(f"{where}.static must be a boolean")
        out["static"] = o["static"]
    if (parent := _parent(o.get("parent"), where)) is not None:
        if out.get("static") is False:
            raise ValueError(f"{where}: what is free (static: false) goes with no parent")
        out["parent"] = parent
    if o.get("mass") is not None:
        if not _positive(o["mass"]):
            raise ValueError(f"{where}.mass must be > 0, got {o['mass']!r}")
        out["mass"] = float(o["mass"])
    if o.get("collision") is not None:
        out["collision"] = o["collision"]
    if o.get("joint") is not None:
        out["joint"] = joint_spec(f"{where}.joint", o["joint"])
        if "static" in out:
            raise ValueError(f"{where}: static is not for an object with a joint, which moves by it")
    return out


def world_spec(d: Any) -> dict[str, Any]:
    """The whole world: its settings, objects, robots and views."""
    if not isinstance(d, dict) or d.get("fw_world") not in FW_WORLD_SUPPORTED or isinstance(d.get("fw_world"), bool):
        raise ValueError(f"the world must be an object with fw_world: {FW_WORLD}")

    def names(section: str) -> dict[str, Any]:
        m = d.get(section) or {}
        if not isinstance(m, dict) or not all(isinstance(k, str) and NAME.match(k) for k in m):
            raise ValueError(f"{section}: a map of names (a-z, 0-9 and _)")
        return m

    g = d.get("geo_origin") or {}
    geo = check_geo_origin(g.get("lat", GEO_ORIGIN[0]), g.get("lon", GEO_ORIGIN[1]), g.get("alt", GEO_ORIGIN[2]))
    dt = d.get("physics_dt", 0.002)
    light = d.get("light", 1000.0)
    if not _positive(dt) or not _number(light) or light < 0:
        raise ValueError(f"physics_dt must be above 0 and light at least 0, got {dt!r}, {light!r}")
    objects = {n: object_spec(n, o) for n, o in names("objects").items()}
    parents_first(objects)
    robots = {}
    for ns, r in names("robots").items():
        if not isinstance(r.get("robot_yaml"), str) or not _number(r.get("yaw", 0)):
            raise ValueError(f"robots.{ns}: needs robot_yaml (a path in the world), and yaw a number (degrees)")
        robots[ns] = {
            "robot_yaml": r["robot_yaml"],
            "position": parse_vec3(r.get("position", [0, 0, 0]), f"robots.{ns}.position"),
            "yaw": float(r.get("yaw", 0)),
        }
    name = d.get("name", "fw_sim")
    if not isinstance(name, str) or not name:
        raise ValueError(f"name must be a non-empty string, got {name!r}")
    views = {n: view_spec(n, v) for n, v in names("views").items()}
    return {
        "name": name,
        "physics_dt": float(dt),
        "geo_origin": geo,
        "ground": bool(d.get("ground", True)),
        "light": float(light),
        "objects": objects,
        "robots": robots,
        "views": views,
    }


VIEW_MODES = ("full", "yaw", "world")  # a follow view rides on its frame, on its position and heading, on its position
VIEW_DEFAULTS = {
    "look_at": [0.0, 0.0, 0.0],
    "up": [0.0, 0.0, 1.0],
    "link": None,
    "mode": "yaw",
    "offset": [-3.0, 0.0, 1.5],
    "smooth": 0.0,
    "fov": 70.0,
}


def view_spec(name: str, v: Any) -> dict[str, Any]:
    """A view of world.yaml's `views` (views.py), its defaults filled in: fixed, {position, look_at, free} in the world,
    or on its `parent`, an object that moves or a part of one, with which it goes (free: true, the viewer panel moves it
    with the mouse: move_view); in the frame of that, or in a `frame` {position, yaw or rotation} there; or following a
    robot, {follow: <instance>, link (default its root link), mode (full | yaw | world, default yaw), offset, look_at (in
    the followed frame), smooth (s)}; fov (horizontal, degrees) and up (what is up in its picture, in the same frame)
    either way."""
    if not isinstance(v, dict) or ("position" in v) == ("follow" in v):
        raise ValueError(f"views.{name}: either position (a fixed view) or follow (an instance) is needed, not both")

    out: dict[str, Any] = {**VIEW_DEFAULTS, **dict.fromkeys(("position", "parent", "frame", "follow")), "free": False}
    for k in v:
        if k not in out:
            raise ValueError(f"views.{name}: unknown key {k} (known: {', '.join(out)})")
    for k in ("look_at", "up"):
        out[k] = parse_vec3(v.get(k, VIEW_DEFAULTS[k]), f"views.{name}.{k}")
    if not any(out["up"]):
        raise ValueError(f"views.{name}.up must not be [0, 0, 0]")
    out["fov"] = v.get("fov", VIEW_DEFAULTS["fov"])
    if not _number(out["fov"]) or not 1 <= out["fov"] <= 170:
        raise ValueError(f"views.{name}.fov must be degrees in [1, 170], got {out['fov']!r}")
    out["fov"] = float(out["fov"])
    if "position" in v:
        for k in ("link", "mode", "offset", "smooth"):
            if k in v:
                raise ValueError(f"views.{name}: {k} is for a view that follows a robot (follow:), not a fixed one")
        out["position"] = parse_vec3(v["position"], f"views.{name}.position")
        out["parent"] = _parent(v.get("parent"), f"views.{name}")
        if v.get("frame") is not None:
            if not isinstance(v["frame"], dict):
                raise ValueError(f"views.{name}.frame must be a map of position, and yaw or rotation")
            out["frame"] = _place(v["frame"], f"views.{name}.frame")
        if not isinstance(v.get("free", False), bool):
            raise ValueError(f"views.{name}.free must be true or false, got {v.get('free')!r}")
        out["free"] = v.get("free", False)
        return out
    for k in ("free", "parent", "frame"):
        if k in v:
            raise ValueError(f"views.{name}: {k} is for a fixed view (position:), not one that follows a robot")
    if not isinstance(v["follow"], str) or not NAME.match(v["follow"]):
        raise ValueError(f"views.{name}.follow must be an instance's name, got {v['follow']!r}")
    out["follow"] = v["follow"]
    if v.get("link") is not None and not isinstance(v["link"], str):
        raise ValueError(f"views.{name}.link must be a link's name, got {v['link']!r}")
    out["link"] = v.get("link")
    if v.get("mode", "yaw") not in VIEW_MODES:
        raise ValueError(f"views.{name}.mode must be one of {', '.join(VIEW_MODES)}, got {v.get('mode')!r}")
    out["mode"] = v.get("mode", "yaw")
    out["offset"] = parse_vec3(v.get("offset", VIEW_DEFAULTS["offset"]), f"views.{name}.offset")
    if not _number(v.get("smooth", 0.0)) or v.get("smooth", 0.0) < 0:
        raise ValueError(f"views.{name}.smooth must be seconds of at least 0, got {v.get('smooth')!r}")
    out["smooth"] = float(v.get("smooth", 0.0))
    return out


def view_move(spec: dict[str, Any] | None, name: str, req: dict[str, Any]) -> dict[str, Any] | None:
    """move_view's {position, look_at} for free view `name` (spec: its view_spec), checked; None: {reset: true}, back
    to world.yaml's pose."""
    if spec is None:
        raise ValueError(f"no view {name!r} in world.yaml")
    if not spec.get("free"):
        raise ValueError(f"view {name} is not free (free: true in world.yaml): the mouse does not move it")
    if req.get("reset"):
        return None
    return {
        "position": parse_vec3(req.get("position"), f"move_view {name}: position"),
        "look_at": parse_vec3(req.get("look_at"), f"move_view {name}: look_at"),
    }
