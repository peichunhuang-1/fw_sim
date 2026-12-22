#!/usr/bin/env python3
"""A small RTSP client (standard library only): what the extension's viewer does (extension/src/rtsp.ts), for the
world's tests. RTP over the RTSP TCP connection (interleaved), H.264 (single NAL units, STAP-A, FU-A) put back
together into access units.

    python3 tests/rtsp_client.py rtsp://127.0.0.1:47830/fw_sim [--seconds 5]

prints what arrived as JSON: access units, their sizes, the NAL types of the first, the rate.
"""

import argparse
import contextlib
import json
import socket
import struct
import time


class RtspError(Exception):
    pass


def receive(url, seconds, connect_s=10.0, describe_s=10.0):
    """Plays url for `seconds`. Returns {"sdp", "aus": [(arrival s, bytes, NAL types, rtp ts)]}."""
    rest = url[len("rtsp://") :]
    hostport, _, path = rest.partition("/")
    host, _, port = hostport.partition(":")
    s = socket.create_connection((host, int(port or 554)), timeout=connect_s)
    if s.getsockname() == s.getpeername():
        s.close()
        raise RtspError(f"nothing listens on {port} (the connection reached itself)")
    s.settimeout(describe_s)  # the server answers DESCRIBE once it has a frame
    f = s.makefile("rb")
    cseq = [0]

    def request(method, target, headers=""):
        cseq[0] += 1
        s.sendall(f"{method} {target} RTSP/1.0\r\nCSeq: {cseq[0]}\r\nUser-Agent: fw_sim test\r\n{headers}\r\n".encode())
        status = f.readline().decode().strip()
        hdr = {}
        while True:
            line = f.readline().decode()
            if line in ("\r\n", "\n", ""):
                break
            k, _, v = line.partition(":")
            hdr[k.strip().lower()] = v.strip()
        body = f.read(int(hdr["content-length"])).decode() if "content-length" in hdr else ""
        if " 200 " not in status + " ":
            raise RtspError(f"{method} {target}: {status}")
        return hdr, body

    request("OPTIONS", url)
    hdr, sdp = request("DESCRIBE", url, "Accept: application/sdp\r\n")
    control = [ln.split(":", 1)[1].strip() for ln in sdp.splitlines() if ln.startswith("a=control:") and "*" not in ln]
    track = control[-1] if control else ""
    track_url = track if track.startswith("rtsp://") else f"{hdr.get('content-base', url + '/').rstrip('/')}/{track}"
    hdr, _ = request("SETUP", track_url, "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n")
    session = hdr.get("session", "").split(";")[0]
    request("PLAY", url, f"Session: {session}\r\nRange: npt=0.000-\r\n")
    s.settimeout(3.0)
    aus, cur, fu, last_seq = [], [], None, None
    end = time.monotonic() + seconds
    try:
        while time.monotonic() < end:
            head = f.read(4)
            if len(head) < 4:
                break
            if head[:1] != b"$":
                raise RtspError(f"not an interleaved frame: {head!r}")
            ch, n = head[1], struct.unpack(">H", head[2:4])[0]
            pkt = f.read(n)
            if ch != 0:
                continue  # RTCP
            cc, marker, seq = pkt[0] & 0x0F, pkt[1] >> 7, struct.unpack(">H", pkt[2:4])[0]
            ts = struct.unpack(">I", pkt[4:8])[0]
            pay = pkt[12 + 4 * cc :]
            if last_seq is not None and seq != (last_seq + 1) & 0xFFFF:
                cur, fu = [], None  # a packet lost: this access unit is not whole
            last_seq = seq
            t = pay[0] & 0x1F
            if t == 28:  # FU-A
                if pay[1] & 0x80:
                    fu = bytearray([(pay[0] & 0xE0) | (pay[1] & 0x1F)])
                if fu is not None:
                    fu += pay[2:]
                    if pay[1] & 0x40:
                        cur.append(bytes(fu))
                        fu = None
            elif t == 24:  # STAP-A
                i = 1
                while i + 2 <= len(pay):
                    m = struct.unpack(">H", pay[i : i + 2])[0]
                    cur.append(pay[i + 2 : i + 2 + m])
                    i += 2 + m
            else:
                cur.append(pay)
            if marker:
                if cur:
                    aus.append(
                        (
                            time.monotonic(),
                            b"".join(b"\x00\x00\x00\x01" + x for x in cur),
                            sorted({x[0] & 0x1F for x in cur}),
                            ts,
                        )
                    )
                cur = []
    except socket.timeout:
        pass
    finally:
        with contextlib.suppress(OSError):
            s.sendall(f"TEARDOWN {url} RTSP/1.0\r\nCSeq: {cseq[0] + 1}\r\nSession: {session}\r\n\r\n".encode())
        s.close()
    return {"sdp": sdp, "aus": aus}


def summary(r):
    aus = r["aus"]
    span = aus[-1][0] - aus[0][0] if len(aus) > 1 else 0.0
    sizes = sorted(len(a[1]) for a in aus)
    return {
        "aus": len(aus),
        "first_nal_types": aus[0][2] if aus else None,
        "keys": sum(1 for a in aus if 5 in a[2]),
        "fps": round((len(aus) - 1) / span, 1) if span else 0.0,
        "median_bytes": sizes[len(sizes) // 2] if sizes else 0,
        "fmtp": next((ln for ln in r["sdp"].splitlines() if ln.startswith("a=fmtp")), None),
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("url")
    p.add_argument("--seconds", type=float, default=5.0)
    a = p.parse_args()
    print(json.dumps(summary(receive(a.url, a.seconds)), indent=1))


if __name__ == "__main__":
    main()
