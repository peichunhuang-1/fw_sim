"""The parts that a model with joints is made of, as asset.yaml writes them (object): what is fixed together is one part,
and hangs on another by a joint. Each is as it is with all the joints at 0, wherever the file has them.

Where that cannot say what the file says, the part does not move: what goes round in a loop, or hangs on a joint of a kind
that a world does not have (which the reader has made a fixed one, and said so). What is loose in the file, a cup on a
table, is a piece of the one part that all the others hang on. What has no shape is no part, unless others hang on it.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass, field, replace

import numpy as np

from .model import Joint, Model, Piece, listed

ON_ONE_LINE = 1e-3  # m: two hinges this near to one axis are one
NARROW = 1e-4  # degrees or m: a joint that can go no further is none
FAR = 1000.0  # m: what can slide farther than that has no end there
ITSELF = "body"  # the model of a part that others hang on, among these


@dataclass(eq=False)
class Part:
    name: str
    pieces: list[Piece]  # in the frame of the whole
    mass: float | None = None  # kg; None: the file says nothing of it
    joint: Joint | None = None  # on the part that it is one of, with that at 0; its `drawn` is where it starts
    parts: list[Part] = field(default_factory=list)  # what hangs on it

    def tree(self) -> Iterator[Part]:
        yield self
        for part in self.parts:
            yield from part.tree()


def parts_of(model: Model) -> tuple[Part, list[str]]:
    """The part that stands still, or that all others hang on, with these; and what of the file they do not keep. The
    model is in metres."""
    return _Mechanism(model).whole()


class _Mechanism:
    def __init__(self, model: Model) -> None:
        self.model = model
        self.one = {body: body for body in ("", *model.bodies)}  # what each is fixed to; "": the world
        self.lost: list[str] = []
        for body, about in model.bodies.items():
            if about.still:
                self._fix("", body)
        moving = self._without_twins(self._that_move(list(map(_with_ends, model.joints))))
        self.joints = self._without_loops(self._that_move(moving))
        self.names = {ITSELF}

    def _fix(self, a: str, b: str) -> None:
        keep, gone = sorted((self.one[a], self.one[b]))  # the world, "", is the first of all
        self.one = {body: keep if to == gone else to for body, to in self.one.items()}

    def _ends(self, joint: Joint) -> tuple[str, str]:
        return self.one[joint.parent], self.one[joint.child]

    def _size(self, one: str) -> float:
        """How large what is fixed to that is."""
        reach = [[it.mesh.lo, it.mesh.hi] for it in self.model.pieces if self.one[it.body] == one]
        return float(np.linalg.norm(np.max(reach, axis=0)[1] - np.min(reach, axis=0)[0])) if reach else 0.0

    # -- joints --------------------------------------------------------------------------------------------------------

    def _that_move(self, joints: list[Joint]) -> list[Joint]:
        """Those that let something move; what others hold together is one part."""
        still = [it for it in joints if it.kind == "fixed" or (it.range and it.range[1] - it.range[0] < NARROW)]
        for joint in still:
            self._fix(joint.parent, joint.child)
        return [it for it in joints if it not in still and self._ends(it)[0] != self._ends(it)[1]]

    def _without_twins(self, joints: list[Joint]) -> list[Joint]:
        """With one joint for several on the same axis, as the two hinges of a door are."""
        out: list[Joint] = []
        for joint in joints:
            for i, other in enumerate(out):
                if set(self._ends(other)) == set(self._ends(joint)):
                    same_way = joint if self._ends(other) == self._ends(joint) else _from_the_other(joint)
                    if both := _both(other, same_way):
                        out[i] = both
                        break
            else:
                out.append(joint)
        return out

    def _without_loops(self, joints: list[Joint]) -> list[Joint]:
        """Those that make no loop. A loop is one part."""
        tree: list[Joint] = []
        looped: list[Joint] = []
        for joint in joints:
            between = self._way(tree, *self._ends(joint))
            if between is None:
                tree.append(joint)
                continue
            looped += [*between, joint]
            for it in (*between, joint):
                self._fix(it.parent, it.child)
            tree = [it for it in tree if it not in between]
        for one in dict.fromkeys(self._ends(it)[0] for it in looped):
            names = [it.name for it in joints if it in looped and self._ends(it)[0] == one]
            self.lost.append(f"{listed(names, 'goes', 'go')} round in a loop: what they hold does not move")
        return tree

    def _way(self, tree: list[Joint], start: str, end: str) -> list[Joint] | None:
        """The joints from one part to another; None: they do not hang together."""
        ways: dict[str, list[Joint]] = {start: []}
        for at in (reached := [start]):
            for joint in tree:
                ends = self._ends(joint)
                if at in ends and (other := ends[at == ends[0]]) not in ways:
                    ways[other] = [*ways[at], joint]
                    reached.append(other)
        return ways.get(end)

    # -- parts ---------------------------------------------------------------------------------------------------------

    def _trees(self) -> list[list[str]]:
        """What hangs together, each by its parts."""
        out: list[list[str]] = []
        for one in dict.fromkeys(self.one.values()):
            tree = next((some for some in out if self._way(self.joints, some[0], one) is not None), None)
            if tree is None:
                out.append([one])
            else:
                tree.append(one)
        return out

    def _root(self, tree: list[str]) -> str:
        """The part that the others of a tree hang on of which nothing stands still: what is on none, where the joints say
        so of one; else the largest."""
        hung = {self._ends(it)[1] for it in self.joints}
        on_none = [one for one in tree if one not in hung]
        return on_none[0] if len(on_none) == 1 else max(tree, key=self._size)

    def whole(self) -> tuple[Part, list[str]]:
        world, *others = self._trees()  # the world is the first of all
        roots = sorted(map(self._root, others), key=self._size, reverse=True)
        is_one = len(world) > 1 or any(body and to == "" for body, to in self.one.items())
        kept, loose = ([], roots) if is_one else (roots[:1], roots[1:])
        names = [self.model.bodies[self._largest_in(root)].name for root in loose if self._size(root)]
        for root in kept:
            self._fix("", root)
        called = self._largest_in("")
        for root in loose:
            self._fix("", root)
        whole = self._part("", called or self._largest_in(""), None, np.eye(4))
        if names:
            self.lost.append(f"{listed(names, 'is', 'are')} loose in the file, and here a part of {whole.name}")
        if empty := _without_a_shape(whole):
            self.lost.append(f"{listed(empty, 'has', 'have')} no shape: nothing is there to move")
        return whole, self.lost

    def _largest_in(self, one: str) -> str:
        """The body with a shape among those of a part that is the largest; "": it has none."""
        size: dict[str, float] = {}
        for it in self.model.pieces:
            if it.body and self.one[it.body] == one:
                size[it.body] = max(size.get(it.body, 0.0), float(np.linalg.norm(it.mesh.size)))
        return max(size, key=lambda body: size[body], default="")

    def _part(self, one: str, body: str, joint: Joint | None, back: np.ndarray) -> Part:
        """What is fixed together, named by a `body` of it. `back`: from where the file has it to where it is with all
        that it hangs on at 0, itself too."""
        masses = [about.mass for name, about in self.model.bodies.items() if self.one[name] == one]
        said = [mass for mass in masses if mass]
        name = self._name(self.model.bodies[body].name if body else "base", first=joint is None)
        pieces = [it.moved(back) for it in self.model.pieces if self.one[it.body] == one]
        out = Part(name, pieces, sum(said) if said else None, joint)
        order = list(self.one)
        hung = [it if self._ends(it)[0] == one else _from_the_other(it) for it in self.joints if one in self._ends(it)]
        self.joints = [it for it in self.joints if one not in self._ends(it)]
        for it in sorted(hung, key=lambda it: order.index(it.child)):
            on = it.moved(back)
            zero = _zero(on)
            starts = replace(on, drawn=on.drawn - zero, range=on.range and _less(on.range, zero), rest=on.rest - zero)
            if starts.kind == "hinge" and starts.range and on.range and starts.range[1] - starts.range[0] > 360:
                self.lost.append(
                    f"{starts.name} turns more than a full turn ({on.range[0]:.0f}..{on.range[1]:.0f} deg): "
                    "its stops are left out here"
                )
            there = back @ on.motion(zero - on.drawn)
            out.parts.append(self._part(self.one[it.child], it.child, _started(starts), there))
        return out

    def _name(self, raw: str, first: bool) -> str:
        """A name of the file as one that a world can have, which no other part has."""
        name = re.sub(r"[^a-z0-9_]+", "_", raw.lower()).strip("_")
        name = name if re.match("[a-z]", name) else f"part_{name}".rstrip("_")
        taken = set() if first else self.names
        each = (name if i == 1 else f"{name}_{i}" for i in range(1, len(taken) + 2))
        out = next(it for it in each if it not in taken)
        self.names.add(out)
        return out


def _without_a_shape(part: Part) -> list[str]:
    """Takes out what hangs on a part and has no shape, nor anything on it that has one; returns the names of these."""
    out = [name for it in part.parts for name in _without_a_shape(it)]
    empty = [it for it in part.parts if not it.pieces and not it.parts]
    part.parts = [it for it in part.parts if it not in empty]
    return [*out, *(it.name for it in empty)]


def _with_ends(joint: Joint) -> Joint:
    """The same with ends that are numbers. One that is said to be nowhere, as inf or as 1e16, is FAR for a slide; a hinge
    goes all the way round then (_started)."""
    if joint.kind != "slide" or not joint.range:
        return joint
    low, high = (min(max(end, -FAR), FAR) for end in joint.range)
    return replace(joint, range=None if (low, high) == (-FAR, FAR) else (low, high))


def _less(span: tuple[float, float], by: float) -> tuple[float, float]:
    return span[0] - by, span[1] - by


def _from_the_other(joint: Joint) -> Joint:
    """The same joint as what moves the first body on the second."""
    return replace(joint, parent=joint.child, child=joint.parent, axis=-joint.axis)


def _both(a: Joint, b: Joint) -> Joint | None:
    """Two joints between the same two parts as one; None: they are on two axes, and nothing moves."""
    along = float(a.axis @ b.axis)
    off = b.at - a.at
    if a.kind != b.kind or abs(along) < 1 - 1e-6:
        return None
    if a.kind == "hinge" and np.linalg.norm(off - (off @ a.axis) * a.axis) > ON_ONE_LINE:
        return None
    way = 1.0 if along > 0 else -1.0
    shift = a.drawn - way * b.drawn  # from where the other is to where this one is then

    def seen(value: float) -> float:
        return way * value + shift

    spans = [span for span in (a.range, b.range and tuple(sorted(map(seen, b.range)))) if span]
    stiffness = a.stiffness + b.stiffness
    return replace(
        a,
        range=(max(low for low, _ in spans), min(high for _, high in spans)) if spans else None,
        stiffness=stiffness,
        rest=(a.stiffness * a.rest + b.stiffness * seen(b.rest)) / stiffness if stiffness else a.rest,
        damping=a.damping + b.damping,
        friction=a.friction + b.friction,
    )


def _zero(joint: Joint) -> float:
    """Where the 0 of a joint is to be, as the file has it: a world has the range of a hinge within half a turn each way,
    and so where one starts that has none."""
    if joint.kind != "hinge":
        return 0.0
    if not joint.range or joint.range[1] - joint.range[0] > 360:
        return 360.0 * round(joint.drawn / 360)
    low, high = joint.range
    return 0.0 if low >= -180 and high <= 180 else (low + high) / 2


def _started(joint: Joint) -> Joint:
    """A joint that starts within its range: what is drawn beyond that is put there."""
    if not joint.range:
        return joint
    low, high = joint.range
    drawn = joint.drawn
    if joint.kind == "hinge":
        if high - low > 360:
            return replace(joint, range=None)
        drawn += 360 * round(((low + high) / 2 - drawn) / 360)
    return replace(joint, drawn=min(max(drawn, low), high))
