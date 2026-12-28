"""The views a panel of the extension opens, whatever simulator renders them: those of world.yaml (spectators, by name)
and the robots' cameras and depths ("<instance>/<sensor>"). What world.yaml says of each, where the mouse moved the free
ones and which are open is here; rendering and streaming them is each simulator's."""

from __future__ import annotations

import time
from abc import ABC, abstractmethod
from typing import Any

import numpy as np

from .. import world_schema
from .view_math import (
    DRAG_HOLD_S,
    ORPHAN_S,
    SIZES,
    VIEW_PORTS,
    Pacer,
    SimRate,
    Smoother,
    free_port,
    safe_look,
    view_pose,
)

CHECK_EVERY_S = 0.5  # how often the open views are looked at for one nobody watches
SETTLE_S = 2.0  # opening a view holds the world up for a moment, which says nothing of the rate it can keep


class OpenView(ABC):
    """A view that is open, and its stream."""

    def __init__(self, name: str, kind: str, width: int, height: int) -> None:
        self.name, self.kind, self.width, self.height = name, kind, width, height  # kind: view, camera or depth
        self.seen = time.monotonic()  # when somebody last watched it
        self.moved = float("-inf")  # when the mouse last moved it
        self.dirty = True  # what it shows changed since its last frame: it is due one even while the world stands still
        self.frames = 0  # shown since the last take_stats
        self.sim_rate = SimRate()  # its frames per simulated second, from their stamps
        self.smoother = Smoother(0.0)  # a spectator's way after what it follows
        self.lost = False  # what it goes along with is not there

    @abstractmethod
    def stream(self) -> dict[str, Any]:
        """What a panel needs to show it: url, transport, width, height, ..."""

    @abstractmethod
    def counts(self) -> tuple[int, int]:
        """Frames sent and dropped since it opened."""

    @abstractmethod
    def watched(self) -> bool:
        """Whether a client is connected."""

    @abstractmethod
    def close(self) -> None: ...

    def dragged(self, now: float) -> bool:
        """Whether the mouse is moving it."""
        return now - self.moved < DRAG_HOLD_S


class Views(ABC):
    """`world` is the server whose loop calls: `tick` at every pass, `stepped` after each step's data, `pace` once a
    second while it runs in realtime."""

    def __init__(self, world: Any, base_port: int, specs: dict[str, Any]) -> None:
        self.world, self.base_port = world, base_port
        self.specs: dict[str, Any] = dict(specs)  # world.yaml's views
        self.moves: dict[str, dict[str, Any]] = {}  # where the mouse moved the free ones
        self.open: dict[str, Any] = {}
        self.pacer = Pacer()
        self._next_check = 0.0
        self._opened = float("-inf")  # when the last view opened

    # -- each simulator's --------------------------------------------------------------------------
    @abstractmethod
    def _open_spectator(self, name: str, width: int, height: int, port: int) -> OpenView: ...

    @abstractmethod
    def _open_camera(self, name: str, ns: str, sensor: str, port: int) -> OpenView: ...

    @abstractmethod
    def tick(self, now: float) -> None:
        """Show what is due."""

    def stepped(self) -> None:  # noqa: B027  not every simulator's views care
        """A step's data was published."""

    @abstractmethod
    def take_stats(self, window_s: float) -> dict[str, dict[str, Any]]:
        """Where each open view's frames went over the window: the viewer panel sets it beside its own fps."""

    def respec(self, v: Any) -> None:
        """What spectator `v` looks at changed; also as it opens."""
        v.smoother = Smoother(self.specs[v.name].get("smooth", 0.0))
        v.dirty = True

    def gone(self, _v: Any) -> str | None:
        """Why open view `v` has nothing to show any more, if so."""
        return None

    # -- what they look at -------------------------------------------------------------------------
    def spec(self, name: str) -> dict[str, Any]:
        """View `name` as it is now: world.yaml's, where the mouse moved it."""
        return {**self.specs[name], **self.moves.get(name, {})}

    def camera(self, name: str) -> dict[str, Any]:
        """Where a view is now, as world.yaml says it: in the frame it is given in; and whether the mouse moved it
        there."""
        s = self.spec(name)
        return {**{k: s[k] for k in ("free", "position", "look_at", "up", "fov")}, "moved": name in self.moves}

    def look(self, v: Any) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
        """Where spectator `v` looks from and to now, and what is up; None: what it goes along with is not there."""
        spec = self.spec(v.name)
        frame = self.world.scene.frame_of(spec)
        if frame is None:
            if not v.lost:
                v.lost = True
                link = f"link {spec['link']!r}" if spec.get("link") else "base"
                gone = f"{link} of {spec['follow']} to follow" if spec.get("follow") else f"{spec['parent']} to be on"
                self.world.log(f"view {v.name}: there is no {gone}", "warn")
            return None
        v.lost = False
        eye, target, up, forward = view_pose(spec, frame)
        eye, target = v.smoother(self.world.t_ns / 1e9, eye, target)
        return safe_look(eye, target, up, forward)

    def set_specs(self, specs: dict[str, Any]) -> None:
        """world.yaml's views changed: they are no simulation, so they change at once, running or not. A free view whose
        spec changed goes back to world.yaml's pose."""
        old, self.specs = self.specs, dict(specs)
        for name in list(self.moves):
            if old.get(name) != self.specs.get(name):
                del self.moves[name]
        for name, v in list(self.open.items()):
            if v.kind != "view":
                continue
            if name not in self.specs:
                self.close_view(name, "it is no longer in world.yaml")
            elif old.get(name) != self.specs[name]:
                self.respec(v)

    def move_view(self, name: str, req: dict[str, Any]) -> dict[str, Any]:
        """A free view moved by the viewer panel's mouse ({position, look_at}, or {reset: true}): kept until the world
        stops or world.yaml changes the view, as it does when the panel is told to save it."""
        move = world_schema.view_move(self.specs.get(name), name, req)
        if move is None:
            self.moves.pop(name, None)
        else:
            self.moves[name] = move
        v = self.open.get(name)
        if v is not None:
            self.respec(v)
            v.moved = time.monotonic()
        return {"name": name, **self.camera(name)}

    def mark_dirty(self) -> None:
        """Something in the world changed."""
        for v in self.open.values():
            v.dirty = True

    def reset(self) -> None:
        """A new epoch: the views that follow something are where it is at once, and do not glide there."""
        self.mark_dirty()
        for v in self.open.values():
            v.smoother.reset()

    # -- opening and closing -----------------------------------------------------------------------
    def open_view(self, name: str, width: int | None = None, height: int | None = None) -> dict[str, Any]:
        """Open view `name` for a panel, a spectator at width x height. Open already: the same one, or opened again at
        the new size."""
        size = int(width or SIZES[0][0]), int(height or SIZES[0][1])
        v = self.open.get(name)
        if v is not None:
            if v.kind != "view" or (v.width, v.height) == size:
                v.seen = time.monotonic()
                return self._reply(v)
            self.close_view(name, f"opened again at {size[0]}x{size[1]}")
        if len(self.open) >= VIEW_PORTS:
            raise ValueError(f"{VIEW_PORTS} views are open already: close one first")
        if "/" in name:
            ns, sensor = name.split("/", 1)
            have = self.world.scene.instance(ns).cameras()
            if sensor not in have:
                raise ValueError(f"{ns} has no camera or depth {sensor!r} built (it has: {', '.join(have) or 'none'})")
            v = self._open_camera(name, ns, sensor, self._free_port())
        elif name in self.specs:
            v = self._open_spectator(name, *size, self._free_port())
        else:
            raise ValueError(f"no view {name!r} in world.yaml (it has: {', '.join(sorted(self.specs)) or 'none'})")
        self.open[name] = v
        self._opened = time.monotonic()
        return self._reply(v)

    def _free_port(self) -> int:
        """The first of the world's VIEW_PORTS that nobody holds, else any: the system may have given all of them away,
        to connections that programs of this machine make to others."""
        used = {v.stream()["port"] for v in self.open.values()}
        ours = [p for p in range(self.base_port, self.base_port + VIEW_PORTS) if p not in used]
        port = next(filter(None, map(free_port, [*ours, 0])), None)
        if port is None:
            raise ValueError("no port is free for the view")
        return port

    def _reply(self, v: OpenView) -> dict[str, Any]:
        reply = {"name": v.name, "kind": v.kind, **v.stream()}
        return {**reply, "camera": self.camera(v.name)} if v.kind == "view" else reply

    def close_view(self, name: str, why: str = "closed") -> None:
        if name not in self.open:
            return
        self.world.settle()  # a picture may be on its way to it
        v = self.open.pop(name)
        try:
            v.close()
        except Exception as e:
            self.world.log(f"view {name}: closing it: {type(e).__name__}: {e}", "warn")
        self.world.log(f"view {name} closed: {why}")
        self.world.control.broadcast({"event": "view", "name": name, "open": False, "why": why})

    def close_all(self) -> None:
        for name in list(self.open):
            self.close_view(name, "the world stops")

    def describe(self) -> dict[str, Any]:
        """What the extension shows: the views of world.yaml, the free ones' poses now, and the open ones of any kind."""
        open_views: dict[str, dict[str, Any]] = {}
        for name, v in sorted(self.open.items()):
            sent, dropped = v.counts()
            open_views[name] = {"kind": v.kind, **v.stream(), "sent": sent, "dropped": dropped}
        return {
            "views": self.specs,
            "cameras": {name: self.camera(name) for name in sorted(self.specs) if self.specs[name].get("free")},
            "open_views": open_views,
            "view_fps": round(self.pacer.fps, 1),
        }

    # -- the world's loop --------------------------------------------------------------------------
    def spectators(self) -> list[Any]:
        return [v for v in self.open.values() if v.kind == "view"]

    def idle(self) -> bool:
        """The world stands still, and nothing it waits for minds a render: it is paused, or in lockstep with no fw."""
        w = self.world
        return not w.reset_wait.pending and (w.paused or (w.mode == "lockstep" and not w.participants.launches))

    def drop_unwatched(self, now: float) -> None:
        """Close the views with nothing to show, at once, and those nobody has watched for a while: a panel gone without a
        word (VS Code closed)."""
        look = now >= self._next_check
        if look:
            self._next_check = now + CHECK_EVERY_S
        for name, v in list(self.open.items()):
            why = self.gone(v)
            if why:
                self.close_view(name, why)
            elif look and v.watched():
                v.seen = now
            elif look and now - v.seen > ORPHAN_S:
                self.close_view(name, f"nobody watched it for {ORPHAN_S:g} s")

    def pace(self, rtf: float, target: float) -> None:
        """The spectators give way while the world is slower than it should be. With robot cameras they render on those
        cameras' grid, so their rate moves a whole step of it at a time (40 <-> 60, not 45, 50)."""
        if self.spectators() and time.monotonic() - self._opened > SETTLE_S:
            grid = self.world.render_grid
            self.pacer.update(rtf, target, quantum=grid * target if grid and target > 0 else None)
