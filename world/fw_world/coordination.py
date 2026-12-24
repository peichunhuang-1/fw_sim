"""Waiting for fw: what a reset and a lockstep step wait for (sim-protocol.md). No Isaac, no ROS.

A reset:
  1. the world stops stepping and publishes {"op": "reset", "epoch": e}, e the new epoch; in lockstep also "sent": what
     it published on each topic in the ending epoch, which the boxes wait for before they are ready
  2. each taking-part box stops and answers {"op": "ready", "launch", "box", "epoch": e}; in lockstep also "cmds": the
     commands it sent world-ward in the ending epoch, its stop values included, and "links" as in done; it says ready
     again when more arrives over a link
  3. the world waits for every box's ready and (lockstep) for those commands and links to have arrived, up to a
     timeout, then resets the scene and the clock and publishes {"op": "start", "epoch": e}
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable
from typing import Any

from .participants import BoxKey, Launch

WAITING_AFTER_S = 1.0  # a step that takes longer is told to the person (LockstepGate.waiting_for)


def short_links(
    said: Iterable[tuple[Any, dict[str, Any]]], offset: dict[tuple[Any, Any], int]
) -> dict[tuple[Any, Any], tuple[int, int]]:
    """said: (launch, a done or ready of one of its boxes). A link's two ends report a half each, [sent, received]:
    {(launch, link): (sent, received)} for those whose receiver has fewer, `offset` counted as received."""
    links: dict[tuple[Any, Any], list[int | None]] = {}
    for launch, m in said:
        for name, pair in (m.get("links") or {}).items():
            s, r = (list(pair) + [None, None])[:2]
            cur = links.setdefault((launch, name), [None, None])
            if s is not None:
                cur[0] = s
            if r is not None:
                cur[1] = r
    out: dict[tuple[Any, Any], tuple[int, int]] = {}
    for key, (s, r) in sorted(links.items(), key=str):
        got = (r or 0) + offset.get(key, 0)
        if s is not None and got < s:
            out[key] = (s, got)
    return out


class ResetWait:
    def __init__(self, timeout: float = 10.0) -> None:
        self.timeout = timeout
        self.epoch: int | None = None  # the epoch being started; None: no reset pending
        self.since = 0.0
        self.ready: dict[BoxKey, dict[str, Any]] = {}  # each box's last ready

    @property
    def pending(self) -> bool:
        return self.epoch is not None

    def begin(self, epoch: int, now: float) -> None:
        self.epoch, self.since, self.ready = epoch, now, {}

    def on_ready(self, m: dict[str, Any]) -> bool:
        """A /fw_sim/status message (parsed). Returns True when it is a ready for this reset."""
        if not self.pending or m.get("op") != "ready" or m.get("epoch") != self.epoch:
            return False
        self.ready[(m.get("launch"), m.get("box"))] = m
        return True

    def check(
        self,
        participants: Iterable[BoxKey],
        received: dict[str, int],
        now: float,
        link_offset: dict[tuple[Any, Any], int] | None = None,
    ) -> tuple[bool, list[str]]:
        """participants: the boxes taking part; received: {topic: commands arrived this epoch, those
        LockstepGate counts as arrived included}; link_offset: LockstepGate's. Returns (finished, log lines): finished
        when every box is ready and what it sent arrived, or the timeout passed (then the lines say what was missing,
        and link_offset counts what a link lost as arrived: links count on into the new epoch)."""
        boxes = set(participants)
        waiting = boxes - set(self.ready)
        offset = {} if link_offset is None else link_offset
        links = short_links(((k[0], m) for k, m in self.ready.items() if k in boxes), offset)
        sent: dict[str, int] = {}
        for m in self.ready.values():
            for topic, n in (m.get("cmds") or {}).items():
                sent[topic] = sent.get(topic, 0) + n
        short = {t: n - received.get(t, 0) for t, n in sent.items() if n - received.get(t, 0) > 0}
        if (waiting or short or links) and now - self.since < self.timeout:
            return False, []
        lines: list[str] = []
        if waiting:
            lines.append(
                "reset: no ready from "
                + ", ".join(f"{launch}/{box}" for launch, box in sorted(waiting, key=str))
                + "; starting anyway"
            )
        for topic, n in sorted(short.items()):
            lines.append(
                f"reset: {n} command(s) on {topic} did not arrive; starting anyway (this run is not deterministic)"
            )
        for (launch, name), (s, r) in links.items():
            lines.append(f"reset: link {name}: {s} sent, {r} received; starting anyway (this run is not deterministic)")
            offset[(launch, name)] = offset.get((launch, name), 0) + s - r
        self.epoch = None
        return True, lines


class LockstepGate:
    """When a lockstep world may step again.

    After the world publishes step k (data, /clock, then {"op": "step", "k", "t_ns", "sent"}), it steps again only when
    every box of every launch has answered done for k, every link between boxes has its receiver's count at least its
    sender's, and every command the boxes sent has arrived. A box is waited for without end: one that is gone is dropped
    when its node leaves the ROS graph. When only links or commands are still short `timeout` after the last done, the
    world steps on, says what was lost, and from then on counts it as arrived: links keep that offset across a reset
    (their counts run since the box started), commands drop theirs (they count per epoch).

    Step 1 carries an epoch's first data, and what a publisher sends before DDS matched it with a subscription is lost
    to that subscription: before it, the world also waits, as long at most, until its publishers matched the boxes'.
    """

    def __init__(self, timeout: float = 2.0) -> None:
        self.timeout = timeout
        self.dones: dict[BoxKey, dict[str, Any]] = {}  # each box's last done for this epoch
        self.link_offset: dict[tuple[Any, Any], int] = {}  # (launch, link) -> messages counted as arrived
        self.cmd_offset: dict[str, int] = {}  # topic -> commands counted as arrived
        self.waited_since = 0.0  # when the step was published
        self.done_since: float | None = None  # since when every box has answered it
        self.lost_seen: dict[BoxKey, Any] = {}

    def stepped(self, now: float) -> None:
        """A new step was published: wait for its dones."""
        self.dones.clear()
        self.waited_since, self.done_since = now, None

    def reset(self) -> None:
        self.dones.clear()
        self.cmd_offset.clear()
        self.lost_seen.clear()

    def with_lost(self, received: dict[str, int]) -> dict[str, int]:
        """{topic: commands arrived}, those counted as arrived included."""
        out = dict(received)
        for topic, n in self.cmd_offset.items():
            out[topic] = out.get(topic, 0) + n
        return out

    def on_done(self, m: dict[str, Any], epoch: int) -> str | None:
        """A /fw_sim/done message (parsed). Returns a line to log when the box reports a new loss."""
        if m.get("op") != "done" or m.get("epoch") != epoch:
            return None
        key = (m.get("launch"), m.get("box"))
        self.dones[key] = m
        lost = m.get("lost")
        if lost and lost != self.lost_seen.get(key):
            self.lost_seen[key] = lost
            return f"{key[0]}/{key[1]} lost {lost} at step {m.get('k')} (this run is not deterministic)"
        return None

    def subscribed(self) -> dict[str, int]:
        """{topic: boxes that subscribe to it}, as their done of an epoch's first step says (ins)."""
        out: dict[str, int] = {}
        for m in self.dones.values():
            for topic in m.get("ins") or []:
                out[topic] = out.get(topic, 0) + 1
        return out

    def next_due(self) -> float:
        """When (simulated ns) the first of the boxes has something to do, as their dones say (next_ns); inf: none has."""
        due = [m.get("next_ns", 0) for m in self.dones.values()]
        return min((math.inf if t is None else float(t) for t in due), default=0.0)

    def _absent(self, launches: dict[Any, Launch], k: int) -> list[str]:
        """The boxes that have not answered step k."""
        if not launches:
            return ["no fw box has said hello"]
        out: list[str] = []
        for launch, info in sorted(launches.items()):
            missing, left = info.missing, info.missing & info.left
            if left:
                out.append(f"launch {launch}: {', '.join(sorted(left))} said hello and has ended")
            if missing - left:
                out.append(f"launch {launch}: no hello yet from {', '.join(sorted(missing - left))}")
        for launch, info in sorted(launches.items()):
            out += [
                f"no done for step {k} from {launch}/{box}"
                for box in sorted(info.joined)
                if self.dones.get((launch, box), {}).get("k") != k
            ]
        return out

    def _short(self, launches: dict[Any, Launch], k: int, received: dict[str, int]) -> list[tuple[Any, int, str]]:
        """What the boxes that answered step k sent and has not arrived: (the link or topic, how many, a text)."""
        said = [
            (launch, m)
            for (launch, box), m in sorted(self.dones.items(), key=str)
            if m.get("k") == k and launch in launches and box in launches[launch].joined
        ]
        out: list[tuple[Any, int, str]] = [
            ((launch, name), s - r, f"link {name}: {s} sent, {r} received")
            for (launch, name), (s, r) in short_links(said, self.link_offset).items()
        ]
        cmds: dict[str, int] = {}
        for _, m in said:
            for topic, n in (m.get("cmds") or {}).items():
                cmds[topic] = cmds.get(topic, 0) + n
        arrived = self.with_lost(received)
        for topic, n in sorted(cmds.items()):
            got = arrived.get(topic, 0)
            if got < n:
                out.append((topic, n - got, f"{topic}: {n} commands sent, {got} arrived"))
        return out

    def blockers(self, launches: dict[Any, Launch], k: int, received: dict[str, int]) -> list[str]:
        """What the world is still waiting on before step k+1; empty when it may step."""
        return self._absent(launches, k) + [text for _, _, text in self._short(launches, k, received)]

    def waiting_for(self, launches: dict[Any, Launch], k: int, received: dict[str, int], now: float) -> list[str]:
        """What a person is told the world stands still for ("waiting for ..."); empty when it steps. A box that is not
        there is told at once. The rest (a box that has not answered, a message on its way) belongs to every step, and
        is told once it takes longer than WAITING_AFTER_S."""
        if not launches:
            return ["an fw launch"]
        absent = [
            f"{box} (it has ended)" if box in info.left else f"{box} (no hello yet)"
            for _, info in sorted(launches.items())
            for box in sorted(info.missing)
        ]
        if absent or now - self.waited_since < WAITING_AFTER_S:
            return absent
        late = [
            f"{box} (step {k} not done)"
            for launch, info in sorted(launches.items())
            for box in sorted(info.joined)
            if self.dones.get((launch, box), {}).get("k") != k
        ]
        return late or self.blockers(launches, k, received)

    def may_step(
        self,
        launches: dict[Any, Launch],
        k: int,
        received: dict[str, int],
        now: float,
        unmatched: Callable[[dict[str, int]], list[str]] = lambda _subscribed: [],
    ) -> tuple[bool, str | None]:
        """(may step, a line to log or None). `unmatched(subscribed)`: the world's publishers that have not matched as
        many subscriptions as there are."""
        if self._absent(launches, k):
            self.done_since = None
            return False, None
        if self.done_since is None:
            self.done_since = now
        late = now - self.done_since > self.timeout
        short = self._short(launches, k, received)
        if short and not late:
            return False, None
        if short:
            for key, n, _ in short:
                offsets: dict[Any, int] = self.cmd_offset if isinstance(key, str) else self.link_offset
                offsets[key] = offsets.get(key, 0) + n
            lost = "; ".join(text for _, _, text in short)
            return True, f"step {k}: lost: {lost}; stepping on (this run is not deterministic)"
        waiting = unmatched(self.subscribed()) if k == 0 else []
        if waiting and not late:
            return False, None
        if waiting:
            return True, f"not matched: {'; '.join(waiting)}; stepping on: they miss its data"
        return True, None
