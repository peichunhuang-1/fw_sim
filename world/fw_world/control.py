"""The channel between the VS Code extension and the world server: JSON lines over TCP.

Not ROS: the extension does not need ROS. The world's main loop calls poll() between physics
steps; it never blocks. A request is {"id": n, "cmd": "...", ...}; the reply is
{"id": n, "ok": true, ...} or {"id": n, "ok": false, "error": "..."}. The server also pushes
events {"event": "...", ...} to every client (log lines, the world's state).
"""

from __future__ import annotations

import contextlib
import json
import selectors
import socket
import traceback
from collections.abc import Callable
from typing import Any


class ControlServer:
    def __init__(self, host: str, port: int) -> None:
        self.sel = selectors.DefaultSelector()
        self.srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind((host, port))
        self.srv.listen(4)
        self.srv.setblocking(False)
        self.sel.register(self.srv, selectors.EVENT_READ, None)
        self.clients: dict[socket.socket, bytes] = {}  # socket -> receive buffer

    def poll(self, handle: Callable[[dict[str, Any]], Any]) -> None:
        """Accept clients and run `handle(request) -> reply dict` for every complete line."""
        for key, _ in self.sel.select(timeout=0):
            if key.data is None:
                conn, _ = self.srv.accept()
                conn.setblocking(False)
                self.sel.register(conn, selectors.EVENT_READ, "client")
                self.clients[conn] = b""
                continue
            conn = key.fileobj
            assert isinstance(conn, socket.socket)
            try:
                data = conn.recv(65536)
            except (BlockingIOError, InterruptedError):
                continue
            except OSError:
                data = b""
            if not data:
                self.drop(conn)
                continue
            buf = self.clients[conn] + data
            *lines, buf = buf.split(b"\n")
            self.clients[conn] = buf
            for line in lines:
                if line.strip():
                    self.send(conn, self.answer(line, handle))

    def answer(self, line: bytes, handle: Callable[[dict[str, Any]], Any]) -> dict[str, Any]:
        try:
            req = json.loads(line)
        except ValueError:
            return {"ok": False, "error": "not JSON"}
        if not isinstance(req, dict):
            return {"ok": False, "error": "request must be a JSON object"}
        rid = req.get("id")
        try:
            reply = handle(req) or {}
            return {"id": rid, "ok": True, **reply}
        except Exception as e:  # report to the extension, keep the world running
            if not isinstance(e, ValueError):  # ValueError: a refusal with its reason; anything else is a bug here
                traceback.print_exc()
            return {"id": rid, "ok": False, "error": str(e)}

    def send(self, conn: socket.socket, msg: dict[str, Any]) -> None:
        try:
            conn.sendall((json.dumps(msg) + "\n").encode())
        except OSError:
            self.drop(conn)

    def broadcast(self, msg: dict[str, Any]) -> None:
        for conn in list(self.clients):
            self.send(conn, msg)

    def drop(self, conn: socket.socket) -> None:
        if conn in self.clients:
            del self.clients[conn]
            with contextlib.suppress(KeyError, ValueError):
                self.sel.unregister(conn)
            conn.close()

    def close(self) -> None:
        for conn in list(self.clients):
            self.drop(conn)
        self.sel.close()
        self.srv.close()
