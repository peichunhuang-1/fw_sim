"""Waiting for fw: reset (P2) and, later, lockstep (P3). Pure Python, no Isaac, no ROS.

reset (sim-protocol.md "reset and start"; fw's tools/fw_sim_mock.py begin_reset / finish_reset_if_ready):
  1. the world stops stepping and publishes {"op": "reset", "epoch": e}, e the new epoch; in lockstep also
     "sent": what it published on each topic in the ending epoch, which the boxes wait for before they are ready
  2. each taking-part box stops and answers {"op": "ready", "launch", "box", "epoch": e}; in
     lockstep also "cmds": the commands it sent world-ward in the ending epoch, its stop values included,
     and "links" as in done; it says ready again when more arrives over a link
  3. the world waits for every box's ready and (lockstep, rule 9) for those commands and links to have arrived,
     up to a timeout (10 s), then resets the scene and the clock and publishes {"op": "start", "epoch": e}
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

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
        self.ready: dict[tuple[Any, Any], dict[str, Any]] = {}  # (launch, box) -> its last ready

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
        participants: Iterable[tuple[Any, Any]],
        received: dict[str, int],
        now: float,
        link_offset: dict[tuple[Any, Any], int] | None = None,
    ) -> tuple[bool, list[str]]:
        """participants: the (launch, box) taking part; received: {topic: commands arrived this epoch,
        offsets (lockstep rule 8) included}; link_offset: LockstepGate's. Returns (finished, log lines): finished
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
    """lockstep (sim-protocol.md "lockstep", the plan's rules 1-9; mock: lockstep_blockers, advance_lockstep).

    After the world publishes step k (data, /clock, then {"op": "step", "k", "t_ns", "sent"}), it steps
    again only when every taking-part box has answered done for k, every link between boxes has its
    receiver's count >= its sender's (rule 3: "not less"), and every command topic has arrived at the
    world >= the boxes' cmds. When all boxes are done but a link or command is still short after
    `timeout` (2 s), the world steps on, reports what was lost, and from then on counts that shortfall
    as arrived (rule 8): links keep their offset across a reset (their counts run since the box started),
    commands drop theirs at a reset (they count per epoch).
    """

    def __init__(self, timeout: float = 2.0) -> None:
        self.timeout = timeout
        self.dones: dict[tuple[Any, Any], dict[str, Any]] = {}  # (launch, box) -> its last done for this epoch
        self.link_offset: dict[tuple[Any, Any], int] = {}  # (launch, link) -> messages counted as arrived
        self.cmd_offset: dict[str, int] = {}  # topic -> commands counted as arrived
        self.waited_since = 0.0
        self.lost_seen: dict[tuple[Any, Any], Any] = {}

    def stepped(self, now: float) -> None:
        """A new step was published: wait for its dones."""
        self.dones.clear()
        self.waited_since = now

    def reset(self) -> None:
        self.dones.clear()
        self.cmd_offset.clear()
        self.lost_seen.clear()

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

    def _inspect(
        self, launches: dict[str, Any], k: int, cmd_received: dict[str, int]
    ) -> tuple[list[str], dict[tuple[Any, ...], int]]:
        """Pure inspection returning `(blocker_messages, shortfalls)` without mutating gate state."""
        if not launches:
            return ["no fw box has said hello"], {}
        out: list[str] = []
        for launch, info in sorted(launches.items()):
            missing = info["boxes"] - info["joined"]
            left = missing & info.get("left", set())
            if left:
                out.append(f"launch {launch}: {', '.join(sorted(left))} said hello and has ended")
            if missing - left:
                out.append(f"launch {launch}: no hello yet from {', '.join(sorted(missing - left))}")
        said: list[tuple[Any, dict[str, Any]]] = []
        cmds: dict[str, int] = {}
        for launch, info in sorted(launches.items()):
            for b in sorted(info["joined"]):
                d = self.dones.get((launch, b))
                if not d or d.get("k") != k:
                    out.append(f"no done for step {k} from {launch}/{b}")
                    continue
                said.append((launch, d))
                for topic, n in (d.get("cmds") or {}).items():
                    cmds[topic] = cmds.get(topic, 0) + n
        short: dict[tuple[Any, ...], int] = {}
        for (launch, name), (s, r) in short_links(said, self.link_offset).items():
            out.append(f"link {name}: {s} sent, {r} received")
            short[("link", launch, name)] = s - r
        for topic, n in sorted(cmds.items()):
            got = cmd_received.get(topic, 0) + self.cmd_offset.get(topic, 0)
            if got < n:
                out.append(f"{topic}: {n} commands sent, {got} arrived")
                short[("cmd", topic)] = n - got
        return out, short

    def blockers(self, launches: dict[str, Any], k: int, cmd_received: dict[str, int]) -> list[str]:
        """launches: {launch: {"boxes": set, "joined": set}} (Participants.launches). What the world is
        still waiting on before step k+1; empty when it may step."""
        out, _ = self._inspect(launches, k, cmd_received)
        return out

    def waiting_for(self, launches: dict[str, Any], k: int, cmd_received: dict[str, int], now: float) -> list[str]:
        """What a person is told the world stands still for ("waiting for ..."); empty when it steps. A box that is not
        there is told at once: the world then steps only at each timeout. The rest (a box that has not answered, a
        message on its way) belongs to every step, and is told once it takes longer than WAITING_AFTER_S."""
        if not launches:
            return ["an fw launch"]
        out: list[str] = []
        for info in (launches[x] for x in sorted(launches)):
            for box in sorted(info["boxes"] - info["joined"]):
                out.append(f"{box} (it has ended)" if box in info.get("left", set()) else f"{box} (no hello yet)")
        if out or now - self.waited_since < WAITING_AFTER_S:
            return out
        for launch in sorted(launches):
            for box in sorted(launches[launch]["joined"]):
                d = self.dones.get((launch, box))
                if not d or d.get("k") != k:
                    out.append(f"{box} (step {k} not done)")
        return out or self.blockers(launches, k, cmd_received)

    def may_step(
        self,
        launches: dict[str, Any],
        k: int,
        cmd_received: dict[str, int],
        now: float,
    ) -> tuple[bool, str | None]:
        """(may step, log line or None). Steps on past the timeout when only links / commands are short."""
        b, short = self._inspect(launches, k, cmd_received)
        if not b:
            return True, None
        if now - self.waited_since > self.timeout and not any(x.startswith("no ") for x in b):
            for key, n in short.items():
                if key[0] == "link":
                    link_key = (key[1], key[2])
                    self.link_offset[link_key] = self.link_offset.get(link_key, 0) + n
                else:
                    cmd_topic = str(key[1])
                    self.cmd_offset[cmd_topic] = self.cmd_offset.get(cmd_topic, 0) + n
            return True, f"step {k}: lost: " + "; ".join(b) + "; stepping on (this run is not deterministic)"
        return False, None
