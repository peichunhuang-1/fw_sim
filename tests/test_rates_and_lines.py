"""Rates, instance names and the control channel's lines for any values (hypothesis draws them)."""

from __future__ import annotations

import contextlib
import json
import math
import os
import socket
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "world"))

from fw_world import protocol
from fw_world.control import ControlServer

try:
    from hypothesis import assume, given, settings
    from hypothesis import strategies as st
except ImportError as e:
    raise unittest.SkipTest("hypothesis is not installed (pip install -e '.[dev]')") from e

STEPS = st.sampled_from([0.0005, 0.001, 0.002, 0.0025, 0.004, 0.005, 0.01, 1 / 60, 1 / 120, 1 / 240])
RATES = st.one_of(st.integers(1, 1000).map(float), st.floats(0.05, 1000.0, allow_nan=False))
N = 1200
seldom = settings(max_examples=60, deadline=None)  # each example counts a thousand steps


class Rates(unittest.TestCase):
    @seldom
    @given(RATES, STEPS)
    def test_after_any_time_a_topic_has_published_as_often_as_its_rate_says(self, rate, dt):
        count = 0
        for k in range(1, N + 1):
            count += protocol.due(rate, k, dt)
            wanted = min(k, math.floor(k * dt * rate + 1e-9)) if rate * dt <= 1 else k
            self.assertEqual(count, wanted, f"by step {k}")

    @seldom
    @given(RATES, STEPS)
    def test_the_time_between_two_messages_is_the_period_to_a_step(self, rate, dt):
        assume(rate * dt <= 1)
        on = [k for k in range(N) if protocol.due(rate, k, dt)]
        for a, b in zip(on, on[1:]):
            self.assertLess(abs((b - a) * dt - 1 / rate), dt * (1 + 1e-6))

    @seldom
    @given(st.lists(RATES, min_size=1, max_size=5), STEPS)
    def test_cameras_keep_their_rate_on_the_grid_of_the_fastest(self, rates, dt):
        rates = [min(r, 1 / dt) for r in rates]
        grid = protocol.render_grid(rates, dt)
        self.assertEqual(grid, max(rates))
        ticks = {k for k in range(1, N + 1) if protocol.due(grid, k, dt)}
        for rate in rates:
            on = [k for k in range(1, N + 1) if protocol.due_on_grid(rate, k, dt, grid)]
            self.assertLessEqual(set(on), ticks, "it is rendered with the others, never alone")
            self.assertLess(abs(len(on) - len(ticks) * rate / grid), 1 + 1e-6)

    @given(st.sets(st.one_of(st.integers(1, 12).map("r{}".format), st.text(max_size=3))))
    def test_a_new_instance_gets_the_first_name_that_is_free(self, used):
        name = protocol.next_ns(used)
        self.assertNotIn(name, used)
        self.assertTrue(all(f"r{k}" in used for k in range(1, int(name[1:]))))


JSON = st.recursive(
    st.none() | st.booleans() | st.integers(-(2**53), 2**53) | st.text(max_size=20),
    lambda inner: st.lists(inner, max_size=3) | st.dictionaries(st.text(max_size=5), inner, max_size=3),
    max_leaves=8,
)


class Lines(unittest.TestCase):
    @settings(max_examples=60, deadline=None)
    @given(st.lists(st.tuples(JSON, st.booleans()), min_size=1, max_size=6), st.lists(st.integers(1, 60), min_size=1))
    def test_every_request_is_answered_in_its_order_wherever_the_lines_are_cut(self, asked, lengths):
        srv = ControlServer()
        self.addCleanup(srv.close)

        def handle(req):
            if req["refuse"]:
                raise ValueError(f"no {req['x']!r}")
            return {"x": req["x"]}

        lines = [
            json.dumps({"id": i, "x": x, "refuse": no}, ensure_ascii=i % 2 == 0) for i, (x, no) in enumerate(asked)
        ]
        data = "\n".join([*lines, ""]).encode()
        with socket.create_connection(("127.0.0.1", srv.listen("127.0.0.1", 0))) as conn:
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)  # each piece goes out as it is
            conn.settimeout(0.001)
            at, i, got, deadline = 0, 0, b"", time.monotonic() + 5
            while got.count(b"\n") < len(asked) and time.monotonic() < deadline:
                if at < len(data):
                    n = lengths[i % len(lengths)]
                    conn.sendall(data[at : at + n])
                    at, i = at + n, i + 1
                srv.poll(handle)
                if at >= len(data):
                    with contextlib.suppress(socket.timeout):
                        got += conn.recv(1 << 16)
        wanted = [
            {"id": i, "ok": False, "error": f"no {x!r}"} if no else {"id": i, "ok": True, "x": x}
            for i, (x, no) in enumerate(asked)
        ]
        self.assertEqual([json.loads(line) for line in got.splitlines()], wanted)


if __name__ == "__main__":
    unittest.main()
