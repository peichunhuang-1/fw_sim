"""Waiting for fw: reset (P2) and, later, lockstep (P3). Pure Python, no Isaac, no ROS.

reset (sim-protocol.md "reset 與 start"; fw's tools/fw_sim_mock.py begin_reset / finish_reset_if_ready):
  1. the world stops stepping and publishes {"op": "reset", "epoch": e}, e the new epoch
  2. each taking-part box stops and answers {"op": "ready", "launch", "box", "epoch": e}; in
     lockstep also "cmds": the commands it sent world-ward in the ending epoch, its stop values included
  3. the world waits for every box's ready and (lockstep, rule 9) for those commands to have arrived,
     up to a timeout (10 s), then resets the scene and the clock and publishes {"op": "start", "epoch": e}
"""


class ResetWait:
    def __init__(self, timeout=10.0):
        self.timeout = timeout
        self.epoch = None  # the epoch being started; None: no reset pending
        self.since = 0.0
        self.ready = {}  # (launch, box) -> {topic: commands it sent in the ending epoch}

    @property
    def pending(self):
        return self.epoch is not None

    def begin(self, epoch, now):
        self.epoch, self.since, self.ready = epoch, now, {}

    def on_ready(self, m):
        """A /fw_sim/status message (parsed). Returns True when it is a ready for this reset."""
        if not self.pending or m.get("op") != "ready" or m.get("epoch") != self.epoch:
            return False
        self.ready[(m.get("launch"), m.get("box"))] = dict(m.get("cmds") or {})
        return True

    def check(self, participants, received, now):
        """participants: the (launch, box) taking part; received: {topic: commands arrived this epoch,
        offsets (lockstep rule 8) included}. Returns (finished, log lines): finished when every box is
        ready and its commands arrived, or the timeout passed (then the lines say what was missing)."""
        waiting = set(participants) - set(self.ready)
        sent = {}
        for cmds in self.ready.values():
            for topic, n in cmds.items():
                sent[topic] = sent.get(topic, 0) + n
        short = {t: n - received.get(t, 0) for t, n in sent.items() if n - received.get(t, 0) > 0}
        if (waiting or short) and now - self.since < self.timeout:
            return False, []
        lines = []
        if waiting:
            lines.append("reset: no ready from " + ", ".join(f"{l}/{b}" for l, b in sorted(waiting, key=str)) + "; starting anyway")
        for topic, n in sorted(short.items()):
            lines.append(f"reset: {n} command(s) on {topic} did not arrive; starting anyway (this run is not deterministic)")
        self.epoch = None
        return True, lines
