#!/usr/bin/env python3
"""Do the views stream? (plan 2026-11-28-plan-viewer-and-world-folder.md, V-1) Against the test world that
tests/check_views.sh starts: the rover r1 and two views of world.yaml's (overview, fixed; chase, following r1).
Opens views over the control channel as a viewer panel does and receives them over RTSP (tests/rtsp_client.py):

  1. world.yaml's views and r1's camera are listed
  2. a fixed view and a following one at once: H.264 from a key frame on, at the paced rate; the world keeps its speed
  3. r1's camera (64x48): its published frames, enlarged to 384x288, at its 10 Hz
  4. opened again bigger: a new stream of the new size
  5. paused: the views still send (the last frame again), and one opened while paused shows the scene
  6. a reset with a following view open (the physics is loaded again under it): the world goes on, the view too
  7. a view taken out of world.yaml closes; closed views free their ports

    python3 tests/check_views.py [--port 47812]
"""

import argparse
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
from rtsp_client import receive, summary  # noqa: E402
from world_ctl import request  # noqa: E402

FAILS = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok:
        FAILS.append(what)
    return ok


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47812)
    a = p.parse_args()
    ctl = lambda cmd, **kw: request(a.port, cmd, **kw)  # noqa: E731

    st = ctl("status")
    r1 = next((i for i in st["instances"] if i["ns"] == "r1"), None)
    check(
        set(st.get("views", {})) == {"overview", "chase"},
        f"world.yaml's views are listed: {sorted(st.get('views', {}))}",
    )
    check(
        r1 is not None and r1.get("cameras", {}).get("front", {}).get("kind") == "camera",
        f"r1's camera is listed: {r1 and r1.get('cameras')}",
    )

    # 2: two spectators at once
    ov = ctl("open_view", name="overview", width=640, height=360)
    ch = ctl("open_view", name="chase", width=640, height=360)
    check(
        ov.get("ok") and ch.get("ok") and ov["port"] != ch["port"],
        f"two views open on their own ports: {ov.get('url')}, {ch.get('url')}",
    )
    time.sleep(1.0)  # the first render of a new render product stalls once
    got = summary(receive(ov["url"], 4.0))
    print(f"     overview: {got}")
    check(
        got["aus"] >= 15 and got["first_nal_types"] and {5, 7} <= set(got["first_nal_types"]),
        f"overview: {got['aus']} access units in 4 s, from a key frame with its SPS ({got['first_nal_types']})",
    )
    got = summary(receive(ch["url"], 3.0))
    check(
        got["aus"] >= 10 and 5 in (got["first_nal_types"] or []),
        f"chase (follows r1): {got['aus']} access units in 3 s",
    )
    st = ctl("status")
    print(
        f"     rtf {st['rtf']} with two views open, the views at {st['view_fps']} fps; render {st['render_ms']} ms, {st['renders_per_s']} renders/s"
    )
    check(st["rtf"] >= 0.85, f"the world keeps its speed with two views open: rtf {st['rtf']}")
    check(set(st["open_views"]) == {"overview", "chase"}, f"status lists the open views: {sorted(st['open_views'])}")

    # 3: a robot's camera
    cam = ctl("open_view", name="r1/front")
    check(
        cam.get("ok") and (cam.get("width"), cam.get("height")) == (384, 288),
        f"r1/front opens at 384x288 (64x48 x6): {cam.get('width')}x{cam.get('height')}",
    )
    got = summary(receive(cam["url"], 3.0))
    print(f"     r1/front: {got}")
    check(
        7 <= got["aus"] <= 40 and 5 in (got["first_nal_types"] or []),
        f"r1/front: its published frames ({got['aus']} in 3 s, the camera is 10 Hz)",
    )
    bad = ctl("open_view", name="r1/imu")
    check(
        not bad["ok"] and "no camera or depth 'imu'" in bad["error"],
        f"a sensor that is no camera is refused: {bad.get('error')}",
    )
    bad = ctl("open_view", name="nowhere")
    check(not bad["ok"] and "no view 'nowhere'" in bad["error"], f"an unknown view is refused: {bad.get('error')}")

    # 4: bigger
    big = ctl("open_view", name="overview", width=960, height=540)
    check(
        big.get("ok") and (big["width"], big["height"]) == (960, 540),
        f"overview opened again at 960x540: {big.get('url')}",
    )
    time.sleep(0.5)
    got = summary(receive(big["url"], 2.0))
    check(
        got["aus"] >= 5 and 5 in (got["first_nal_types"] or []),
        f"overview at 960x540 streams: {got['aus']} access units",
    )

    # 5: paused
    ctl("pause")
    ctl("close_view", name="chase")
    ch = ctl("open_view", name="chase", width=640, height=360)
    got = summary(receive(ch["url"], 3.5))
    check(
        got["aus"] >= 2 and 5 in (got["first_nal_types"] or []),
        f"paused: a view opened now shows the scene, sent again each second ({got['aus']} in 3.5 s)",
    )
    got = summary(receive(big["url"], 2.5))
    check(got["aus"] >= 1, f"paused: an open view still sends its last frame ({got['aus']} in 2.5 s)")
    ctl("resume")

    # 6: a reset under a following view
    epoch = ctl("status")["epoch"]
    ctl("reset")
    for _ in range(60):
        st = ctl("status")
        if st["epoch"] == epoch + 1 and not st["resetting"]:
            break
        time.sleep(0.25)
    check(
        st["epoch"] == epoch + 1 and "chase" in st["open_views"],
        f"a reset with chase open: epoch {epoch} -> {st['epoch']}, chase still open",
    )
    got = summary(receive(ch["url"], 2.0))
    check(got["aus"] >= 5, f"chase streams after the reset: {got['aus']} access units")

    # 7: out of world.yaml, closed
    ctl("set_views", views={"overview": {"position": [-6, -6, 4], "look_at": [0, 0, 0]}})
    st = ctl("status")
    check(
        set(st["open_views"]) == {"overview", "r1/front"},
        f"chase, gone from world.yaml, closed: open {sorted(st['open_views'])}",
    )
    ports = [v["url"] for v in st["open_views"].values()] + [ch["url"]]
    for n in list(st["open_views"]):
        ctl("close_view", name=n)
    time.sleep(0.5)
    st = ctl("status")
    check(not st["open_views"], "every view closed")
    for url in ports:
        try:
            receive(url, 0.5, connect_s=2.0)
            check(False, f"{url} is closed")
        except OSError:
            check(True, f"{url} is closed")
    print("PASS" if not FAILS else f"FAIL: {len(FAILS)} check(s)")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
