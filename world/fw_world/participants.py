"""Who takes part: the fw launches and their boxes, from hello / bye (no Isaac, no ROS).

The protocol: each box publishes hello before it activates, with its launch, the launch's boxes,
its node and ns. A box that stops publishes bye; one that crashes does not, so the world drops a
box whose node has been absent from the ROS graph for 3 s. hello is transient_local, so a world
that opens late also gets the hellos of boxes that have since ended: the node check rules those
out too. A hello that does not fit the world (proto, ros_distro, mode, ns) is refused, and the
reason is kept so the extension can show it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from . import protocol

GONE_AFTER_S = 3.0
BoxKey = tuple[Any, Any]  # (launch, box)


@dataclass
class Launch:
    """One fw launch, by its boxes' names."""

    ns: Any = None
    boxes: set[Any] = field(default_factory=set)  # all of them, as its hellos say
    joined: set[Any] = field(default_factory=set)  # those taking part now
    left: set[Any] = field(default_factory=set)  # those that took part and ended

    @property
    def missing(self) -> set[Any]:
        return self.boxes - self.joined


class Participants:
    def __init__(self) -> None:
        self.launches: dict[Any, Launch] = {}
        self.anew: Any = None  # the launch that took the place of one that ended without a bye (supersede)
        self.nodes: dict[BoxKey, tuple[str, float]] = {}  # its node, and when the ROS graph last had it
        self.refused: dict[BoxKey, dict[str, Any]] = {}  # {"node", "ns", "problems": [...]}, as the extension gets it

    def hello(self, m: dict[str, Any], mode: str, namespaces: set[str], now: float) -> str | None:
        """Handle a hello or bye. Returns a line for the log, or None when nothing changed."""
        launch, box = m.get("launch"), m.get("box")
        key = (launch, box)
        if m.get("op") == "bye":
            self.refused.pop(key, None)
            if launch in self.launches and box in self.launches[launch].joined:
                self.drop(key, left=True)
                return f"bye from {launch}/{box}"
            return None
        if m.get("op") != "hello":
            return None
        problems = protocol.hello_problems(m, mode, namespaces)
        others = sorted(x for x in self.launches if x != launch)
        if others and m.get("mode") != mode:  # why it did not switch the world (takes_mode)
            problems = [p + f" for launch {', '.join(others)}" if p.startswith("mode ") else p for p in problems]
        if problems:
            self.refused[key] = {"node": m.get("node"), "ns": m.get("ns"), "problems": problems}
            self.drop(key)
            return f"hello from {launch}/{box} refused: " + "; ".join(problems)
        self.refused.pop(key, None)
        info = self.launches.setdefault(launch, Launch(ns=m.get("ns")))
        info.boxes |= set(m.get("boxes") or [box])
        info.joined.add(box)
        info.left.discard(box)
        if m.get("node"):
            self.nodes[key] = (m["node"], now)
        return f"hello from {launch}/{box} ({len(info.joined)}/{len(info.boxes)} of its launch)"

    def takes_mode(self, m: dict[str, Any], mode: str) -> str | None:
        """The mode a hello asks a world in `mode` to switch to, or None. The world runs in the mode of the fw launch
        that connects (sim-protocol.md, hello): a hello in the other mode switches it when no other launch takes part;
        else it is refused (hello_problems says why)."""
        want = m.get("mode")
        if m.get("op") != "hello" or want == mode or want not in protocol.MODES:
            return None
        return None if any(launch != m.get("launch") for launch in self.launches) else want

    def supersede(self, m: dict[str, Any]) -> list[str]:
        """A hello whose node name an earlier launch holds: that launch's box is gone without a bye (it was killed) and
        was run again before prune saw it. Its name is in the ROS graph again, so prune never would. Drops it; returns
        log lines."""
        launch, node = m.get("launch"), m.get("node")
        if m.get("op") != "hello" or not node:
            return []
        old = [key for key, (its, _) in self.nodes.items() if its == node and key[0] != launch]
        for key in old:
            self.drop(key, left=True)
        if old:
            self.anew = launch
        return [
            f"{key[0]}/{key[1]}: node {node} now belongs to launch {launch}; no longer waiting for it" for key in old
        ]

    def starts_anew(self) -> bool:
        """True once, when the launch that superseded another takes part alone and complete: a lockstep world, which
        never left lockstep in between, is then reset, so that this launch too starts from step 0."""
        info = self.launches.get(self.anew)
        if self.anew is None or not info or len(self.launches) > 1 or info.missing:
            return False
        self.anew = None
        return True

    def drop(self, key: BoxKey, left: bool = False) -> None:
        """left: the box took part and ended (a bye, or its node is gone), rather than being refused."""
        launch, box = key
        info = self.launches.get(launch)
        if info:
            if left:
                info.left.add(box)
            info.joined.discard(box)
            if not info.joined:
                del self.launches[launch]
        self.nodes.pop(key, None)

    def prune(self, present: set[str], now: float) -> list[str]:
        """Drop boxes whose node has been out of the ROS graph for GONE_AFTER_S. Returns log lines."""
        out: list[str] = []
        for key, (node, seen) in list(self.nodes.items()):
            if node in present:
                self.nodes[key] = (node, now)
            elif now - seen > GONE_AFTER_S:
                self.drop(key, left=True)
                out.append(f"{key[0]}/{key[1]}: node {node} is gone; no longer waiting for it")
        for key, r in list(self.refused.items()):  # a refused box that went away is not news
            if r.get("node") and r["node"] not in present:
                del self.refused[key]
        return out

    def recheck(self, mode: str, namespaces: set[str]) -> list[str]:
        """An instance went away or the mode changed: boxes that no longer fit are refused."""
        out: list[str] = []
        for launch, info in list(self.launches.items()):
            m = {"ros_distro": protocol.ROS_DISTRO, "mode": mode, "ns": info.ns}
            problems = protocol.hello_problems(m, mode, namespaces)
            if problems:
                for box in list(info.joined):
                    node, _ = self.nodes.get((launch, box), (None, 0.0))
                    self.refused[(launch, box)] = {"node": node, "ns": info.ns, "problems": problems}
                    self.drop((launch, box))
                    out.append(f"{launch}/{box}: " + "; ".join(problems))
        return out

    def keys(self) -> set[BoxKey]:
        """The boxes taking part now: those reset and lockstep wait for."""
        return {(launch, box) for launch, info in self.launches.items() for box in info.joined}

    def snapshot(self) -> dict[str, list[dict[str, Any]]]:
        """For the extension: every launch with its boxes, and the refused hellos."""
        return {
            "launches": [
                {
                    "launch": launch,
                    "ns": info.ns,
                    "boxes": sorted(info.boxes),
                    "joined": sorted(info.joined),
                    "missing": sorted(info.missing),
                    "left": sorted(info.left),  # of the missing: said hello, then ended
                }
                for launch, info in sorted(self.launches.items())
            ],
            "refused": [
                {"launch": launch, "box": box, **r}
                for (launch, box), r in sorted(self.refused.items(), key=lambda x: str(x[0]))
            ],
        }
