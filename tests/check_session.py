#!/usr/bin/env python3
"""A world that runs, used at random as a person does with the extension: views opened, moved and closed, robots and
objects placed, changed and removed, doors opened, pause, resume, reset.

    python3 tests/check_session.py [--port 47812] [--seconds 30] [--seed 1]

It keeps a list of what is in the world, and so knows what the world must do and what it must refuse. It expects those
answers, the same list in the world's status, and a world that still steps at the end. tests/test_sessions.py asks this
of the server without an engine; this is for what an engine does with edits in any order.
Exit status 0 when everything holds.
"""

from __future__ import annotations

import argparse
import collections
import os
import random
import sys
import time
from typing import Any

sys.path.insert(0, os.path.dirname(__file__))
from world_ctl import request

VIEWS = {
    "top": {"position": [0, 0, 9], "look_at": [0, 0, 0], "free": True},
    "chase": {"follow": "r1", "offset": [-2, 0, 1], "smooth": 0.2},
    "lost": {"follow": "nobody"},
}

LEAF = {"box": [0.04, 0.9, 2], "position": [0, 0.45, 1.02], "mass": 5}
THINGS: dict[str, dict[str, Any]] = {
    # that have a joint, by its name below: a door that stands, a cart with a drawer
    "door": {
        "group": {
            "frame": {"box": [0.1, 0.1, 2], "position": [0, -0.05, 1]},
            "leaf": {**LEAF, "joint": {"type": "hinge", "at": [0, -0.45, 0], "range": [-110, 110]}},
        }
    },
    "cart": {
        "static": False,
        "mass": 20,
        "group": {
            "body": {"box": [0.6, 0.4, 0.4]},
            "drawer": {
                "box": [0.5, 0.02, 0.2],
                "position": [0, -0.21, 0],
                "mass": 1,
                "joint": {"type": "slide", "axis": [0, -1, 0], "range": [0, 0.3]},
            },
        },
    },
    # that are held by those: fixed on the leaf, fixed on the cart, and on that by a joint of its own
    "handle": {"sphere": 0.05, "mass": 0.2, "parent": "door/leaf"},
    "lamp": {"group": {"foot": {"cylinder": [0.1, 0.4]}, "arm": {"box": [0.3, 0.05, 0.05]}}, "parent": "cart"},
    "lid": {
        "box": [0.2, 0.2, 0.02],
        "mass": 0.5,
        "parent": "lamp/foot",
        "joint": {"type": "hinge", "axis": [1, 0, 0], "range": [-90, 90]},
    },
}
TOLERANCE = {"hinge": 0.1, "slide": 0.002}  # degrees, metres: what a joint that was set may be off by
JOINTS = {"door/leaf": (-110.0, 110.0), "cart/drawer": (0.0, 0.3), "lid": (-90.0, 90.0)}
HOLDER = {name: spec["parent"].split("/")[0] for name, spec in THINGS.items() if "parent" in spec}


class Session:
    def __init__(self, port: int, seed: int, robot_yaml: str):
        self.port, self.random, self.robot_yaml = port, random.Random(seed), robot_yaml
        self.views = dict(VIEWS)
        self.ask("set_views", views=self.views)
        status = self.ask("status")
        self.paused = status["paused"]
        self.objects = set(status["objects"])
        self.robots = {i["ns"] for i in status["instances"]}
        self.open_views = set(status.get("open_views", {}))

    def ask(self, cmd: str, **fields: Any) -> dict[str, Any]:
        return request(self.port, cmd, **fields)

    def next(self) -> tuple[str, dict[str, Any], bool | None]:
        """A command, its fields, and whether the world must do it; None: it may refuse it."""
        pick = self.random.choice
        at = [round(self.random.uniform(-4, 4), 2) for _ in range(2)]
        name, ns, height = pick(["b1", "b2", *THINGS]), pick(["r1", "r2"]), round(self.random.uniform(0.3, 2), 2)
        spec = THINGS.get(name) or {"box": [0.4, 0.4, 0.4], "static": pick([True, False])}
        spec = {**spec, "position": [round(v / 10, 3) for v in [*at, height]] if "parent" in spec else [*at, height]}
        joint, (lowest, highest) = pick([*JOINTS.items()])
        value = round(self.random.uniform(lowest, 1.2 * highest), 3)  # now and then more than it can
        turns = self.paused and joint.split("/")[0] in self.objects and value <= highest
        view = pick([*VIEWS, "r1/no_such", *self.cameras()])
        known, there = name in self.objects, ns in self.robots
        has_holder = name not in HOLDER or HOLDER[name] in self.objects
        holds = any(HOLDER.get(other) == name for other in self.objects)
        views = pick([VIEWS, {n: v for n, v in VIEWS.items() if n != "chase"}])
        return pick(
            [
                *3 * [("open_view", {"name": view, "width": 640, "height": 360}, self.shows(view))],
                *2 * [("close_view", {"name": view}, True)],
                ("move_view", {"name": "top", "position": [*at, 5], "look_at": [0, 0, 0]}, True),
                ("set_views", {"views": views}, True),
                *2 * [("pause", {}, True)],
                *3 * [("resume", {}, True)],
                ("reset", {}, True),
                *2 * [("upsert_object", {"name": name, "spec": spec}, self.paused and has_holder)],
                *2 * [("set_object_joint", {"name": joint, "position": value}, turns)],
                (
                    "update_object_pose",
                    {"name": name, "position": [*at, height], "yaw": 1.0},
                    self.paused and known and name not in HOLDER,
                ),
                ("remove_object", {"name": name}, self.paused and known and not holds),
                (
                    "add_instance",
                    {"ns": ns, "robot_yaml": self.robot_yaml, "position": [*at, 0]},
                    self.paused and not there,
                ),
                ("remove_instance", {"ns": ns}, self.paused and there),
            ]
        )

    def cameras(self) -> list[str]:
        """Of the robots, as a viewer lists them."""
        return [f"{i['ns']}/{camera}" for i in self.ask("status")["instances"] for camera in i["cameras"]]

    def shows(self, view: str) -> bool:
        if view == "r1/no_such":
            return False
        return "/" in view or view in self.views or view in self.open_views

    def done(self, cmd: str, fields: dict[str, Any]) -> None:
        if cmd in ("pause", "resume"):
            self.paused = cmd == "pause"
        elif cmd == "set_views":
            self.views = fields["views"]
            self.open_views = {v for v in self.open_views if "/" in v or v in self.views}
        elif cmd == "open_view":
            self.open_views.add(fields["name"])
        elif cmd == "close_view":
            self.open_views.discard(fields["name"])
        elif cmd == "upsert_object":
            self.objects.add(fields["name"])
        elif cmd == "remove_object":
            self.objects.discard(fields["name"])
        elif cmd == "add_instance":
            self.robots.add(fields["ns"])
        elif cmd == "remove_instance":
            self.robots.discard(fields["ns"])
            self.open_views = {v for v in self.open_views if not v.startswith(f"{fields['ns']}/")}

    def differs(self) -> str:
        """How what the world says is in it differs from the list, which goes on from there; empty: it does not."""
        status = self.ask("status")
        says = (status["paused"], set(status["objects"]), {i["ns"] for i in status["instances"]})
        expected = (self.paused, self.objects, self.robots)
        self.paused, self.objects, self.robots = says
        return "" if says == expected else f"paused, objects and robots are {says}, not {expected}"


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47812)
    p.add_argument("--seconds", type=float, default=30.0)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--robot-yaml", default="/robots/rover/robot.yaml")
    a = p.parse_args()

    session = Session(a.port, a.seed, a.robot_yaml)
    counts: collections.Counter[str] = collections.Counter()
    slowest = (0.0, "")
    fails = 0
    end = time.monotonic() + a.seconds
    while time.monotonic() < end:
        cmd, fields, expected = session.next()
        t0 = time.monotonic()
        reply = session.ask(cmd, **fields)
        slowest = max(slowest, (time.monotonic() - t0, cmd))
        counts["done" if reply["ok"] else "refused"] += 1
        if reply["ok"]:
            session.done(cmd, fields)
        wrong = "" if expected in (None, reply["ok"]) else f"answered {reply.get('error', 'ok')!r}"
        if cmd == "set_object_joint" and reply["ok"]:
            tol = TOLERANCE[reply["joint"]["type"]]
            if abs(reply["joint"]["position"] - fields["position"]) > tol:
                wrong = f"the joint is at {reply['joint']['position']}"
        wrong = wrong or session.differs()
        if wrong:
            print(f"FAIL {cmd} {fields}: {wrong}")
            fails += 1
        time.sleep(session.random.choice([0, 0, 0.01, 0.05, 0.2]))

    before = session.ask("resume")["k"]
    time.sleep(1.0)
    steps = session.ask("status")["k"] - before
    if steps <= 0:
        print("FAIL the world does not step any more")
        fails += 1
    print(
        f"{'FAIL' if fails else 'ok  '} seed {a.seed}: {counts['done']} commands done, {counts['refused']} refused, "
        f"{fails} wrong; the slowest took {slowest[0]:.2f} s ({slowest[1]}); {steps} steps in the second after them"
    )
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
