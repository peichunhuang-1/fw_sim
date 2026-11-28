#!/usr/bin/env python3
"""One request on a world's control channel (world/fw_world/control.py), printed as JSON.

    python3 tests/world_ctl.py [--port 47812] status
    python3 tests/world_ctl.py add_instance robot_yaml=/robots/rover/robot.yaml ns=r1
    python3 tests/world_ctl.py inspect ns=r1

Values after key= are parsed as JSON when they can be (numbers, lists), else kept as text.
Default port 47812: the test world (tests/test_world.sh), not the user's (47811).
"""

import argparse
import json
import socket
import sys


def request(port, cmd, timeout=300, **fields):
    s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
    if s.getsockname() == s.getpeername():
        # a TCP self-connect: nothing listens yet, and the kernel gave this socket the port itself as its source
        # (47812 is in the ephemeral range). Held open, it would keep the booting world from binding its port.
        s.close()
        raise ConnectionRefusedError(f"nothing listens on {port} (the connection reached itself)")
    s.sendall((json.dumps({"id": 1, "cmd": cmd, **fields}) + "\n").encode())
    buf = b""
    while True:
        chunk = s.recv(65536)
        if not chunk:
            raise ConnectionError("the world closed the channel")
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            msg = json.loads(line)
            if msg.get("id") == 1:
                s.close()
                return msg


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=47812)
    p.add_argument("cmd")
    p.add_argument("fields", nargs="*", metavar="key=value")
    a = p.parse_args()
    fields = {}
    for f in a.fields:
        k, v = f.split("=", 1)
        try:
            fields[k] = json.loads(v)
        except ValueError:
            fields[k] = v
    r = request(a.port, a.cmd, **fields)
    print(json.dumps(r, indent=1))
    sys.exit(0 if r.get("ok") else 1)


if __name__ == "__main__":
    main()
