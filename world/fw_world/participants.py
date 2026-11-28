"""Who takes part: the fw launches and their boxes, from hello / bye (no Isaac, no ROS).

The protocol: each box publishes hello before it activates, with its launch, the launch's boxes,
its node and ns. A box that stops publishes bye; one that crashes does not, so the world drops a
box whose node has been absent from the ROS graph for 3 s. hello is transient_local, so a world
that opens late also gets the hellos of boxes that have since ended: the node check rules those
out too. A hello that does not fit the world (proto, ros_distro, mode, ns) is refused, and the
reason is kept so the extension can show it.
"""

from . import protocol

GONE_AFTER_S = 3.0


class Participants:
    def __init__(self):
        self.launches = {}  # launch -> {"boxes": set, "joined": set, "ns": str}
        self.nodes = {}     # (launch, box) -> [node, last time seen in the graph]
        self.refused = {}   # (launch, box) -> {"node":..., "ns":..., "problems": [...]}

    def hello(self, m, mode, namespaces, now):
        """Handle a hello or bye. Returns a line for the log, or None when nothing changed."""
        launch, box = m.get("launch"), m.get("box")
        key = (launch, box)
        if m.get("op") == "bye":
            self.refused.pop(key, None)
            if launch in self.launches and box in self.launches[launch]["joined"]:
                self.drop(key)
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
        info = self.launches.setdefault(launch, {"boxes": set(), "joined": set(), "ns": m.get("ns")})
        info["boxes"] |= set(m.get("boxes") or [box])
        info["joined"].add(box)
        if m.get("node"):
            self.nodes[key] = [m["node"], now]
        return f"hello from {launch}/{box} ({len(info['joined'])}/{len(info['boxes'])} of its launch)"

    def takes_mode(self, m, mode, present):
        """The mode a hello switches the world to, or None. The world runs in the mode of the fw launch that connects
        (sim-protocol.md, hello): a hello in the other mode switches it when no other launch takes part. Not a bye, nor
        a mode it does not know, nor an old hello (transient_local) of a node that is no longer in the ROS graph
        (`present`): only a box that is there now chooses the mode."""
        want = m.get("mode")
        if m.get("op") != "hello" or want == mode or want not in protocol.MODES:
            return None
        if any(launch != m.get("launch") for launch in self.launches):
            return None  # another launch runs in this mode: the hello is refused (hello_problems says why)
        return want if m.get("node") in present else None

    def drop(self, key):
        launch, box = key
        info = self.launches.get(launch)
        if info:
            info["joined"].discard(box)
            if not info["joined"]:
                del self.launches[launch]
        self.nodes.pop(key, None)

    def prune(self, present, now):
        """Drop boxes whose node has been out of the ROS graph for GONE_AFTER_S. Returns log lines."""
        out = []
        for key, seen in list(self.nodes.items()):
            if seen[0] in present:
                seen[1] = now
            elif now - seen[1] > GONE_AFTER_S:
                self.drop(key)
                out.append(f"{key[0]}/{key[1]}: node {seen[0]} is gone; no longer waiting for it")
        for key, r in list(self.refused.items()):  # a refused box that went away is not news
            if r.get("node") and r["node"] not in present:
                del self.refused[key]
        return out

    def recheck(self, mode, namespaces):
        """An instance went away or the mode changed: boxes that no longer fit are refused."""
        out = []
        for launch, info in list(self.launches.items()):
            m = {"ros_distro": protocol.ROS_DISTRO, "mode": mode, "ns": info["ns"]}
            problems = protocol.hello_problems(m, mode, namespaces)
            if problems:
                for box in list(info["joined"]):
                    node = (self.nodes.get((launch, box)) or [None])[0]
                    self.refused[(launch, box)] = {"node": node, "ns": info["ns"], "problems": problems}
                    self.drop((launch, box))
                    out.append(f"{launch}/{box}: " + "; ".join(problems))
        return out

    def keys(self):
        """The (launch, box) taking part now: those reset and lockstep wait for."""
        return {(l, b) for l, info in self.launches.items() for b in info["joined"]}

    def snapshot(self):
        """For the extension: every launch with its boxes, and the refused hellos."""
        return {
            "launches": [
                {"launch": l, "ns": i["ns"], "boxes": sorted(i["boxes"]), "joined": sorted(i["joined"]),
                 "missing": sorted(i["boxes"] - i["joined"])}
                for l, i in sorted(self.launches.items())
            ],
            "refused": [{"launch": l, "box": b, **r} for (l, b), r in sorted(self.refused.items(), key=lambda x: str(x[0]))],
        }
