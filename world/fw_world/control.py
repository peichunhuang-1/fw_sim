"""The channel between the VS Code extension and the world server: JSON lines over TCP (spec/control-protocol-v2.md).

It is not ROS, so the extension needs none. The world's loop calls poll() between physics steps, and nothing here blocks
it: what a client does not read yet waits in its buffer.
"""

from __future__ import annotations

import contextlib
import json
import selectors
import socket
import traceback
from collections.abc import Callable
from typing import Any

MOST_UNREAD = 16 << 20  # bytes a client may leave unread before it is dropped
READ_AT_ONCE = 1 << 20  # bytes of one client read in one poll: the world's loop has its turn between them


class _Client:
    def __init__(self, sock: socket.socket) -> None:
        self.sock = sock
        self.received = bytearray()  # the start of a line whose end has not come yet
        self.unsent = bytearray()


class ControlServer:
    """Open from `listen` to `close`; before and after, a broadcast reaches nobody."""

    def __init__(self) -> None:
        self._sel = selectors.DefaultSelector()
        self._srv: socket.socket | None = None
        self._clients: list[_Client] = []

    @property
    def alone(self) -> bool:
        """Nobody is connected."""
        return not self._clients

    def listen(self, host: str, port: int) -> int:
        """Open the port (0: any free one) and return it."""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind((host, port))
            srv.listen(4)
            srv.setblocking(False)
            self._sel.register(srv, selectors.EVENT_READ)
        except Exception:
            srv.close()
            raise
        self._srv = srv
        return srv.getsockname()[1]

    def poll(self, handle: Callable[[dict[str, Any]], Any]) -> None:
        """Accept clients, run `handle(request) -> reply` for every complete line, and send what a client can take."""
        for key, events in self._sel.select(timeout=0):
            c = key.data
            if c is None:
                assert self._srv is not None
                sock, _ = self._srv.accept()
                sock.setblocking(False)
                c = _Client(sock)
                self._clients.append(c)
                self._sel.register(sock, selectors.EVENT_READ, c)
                continue
            if events & selectors.EVENT_WRITE:
                self._flush(c)
            if events & selectors.EVENT_READ and c in self._clients:
                self._read(c, handle)

    def _read(self, c: _Client, handle: Callable[[dict[str, Any]], Any]) -> None:
        for _ in range(READ_AT_ONCE >> 16):
            if c not in self._clients:
                return
            try:
                data = c.sock.recv(65536)
            except (BlockingIOError, InterruptedError):
                return
            except OSError:
                self._drop(c)
                return
            if not data:
                self._drop(c)
                return
            if len(c.received) + len(data) > MOST_UNREAD:
                self._drop(c)
                return
            c.received += data
            if b"\n" not in data:  # what came ends no line: nothing to split again
                continue
            *lines, rest = c.received.split(b"\n")
            c.received = bytearray(rest)
            for line in lines:
                if line.strip():
                    self._send(c, self._answer(line, handle))

    @staticmethod
    def _answer(line: bytes | bytearray, handle: Callable[[dict[str, Any]], Any]) -> dict[str, Any]:
        try:
            req = json.loads(line)
        except ValueError:
            return {"ok": False, "error": "not JSON"}
        if not isinstance(req, dict):
            return {"ok": False, "error": "request must be a JSON object"}
        rid = req.get("id")
        try:
            return {"id": rid, "ok": True, **(handle(req) or {})}
        except Exception as e:  # told to the extension; the world runs on
            if not isinstance(e, ValueError):  # ValueError: a refusal with its reason; anything else is a bug here
                traceback.print_exc()
            return {"id": rid, "ok": False, "error": str(e)}

    def broadcast(self, msg: dict[str, Any]) -> None:
        for c in list(self._clients):
            self._send(c, msg)

    def _send(self, c: _Client, msg: dict[str, Any]) -> None:
        if c in self._clients:
            c.unsent += (json.dumps(msg) + "\n").encode()
            self._flush(c)

    def _flush(self, c: _Client) -> None:
        try:
            while c.unsent:
                del c.unsent[: c.sock.send(c.unsent)]
        except (BlockingIOError, InterruptedError):
            pass
        except OSError:
            self._drop(c)
            return
        if len(c.unsent) > MOST_UNREAD:
            self._drop(c)
            return
        self._sel.modify(c.sock, selectors.EVENT_READ | (selectors.EVENT_WRITE if c.unsent else 0), c)

    def _drop(self, c: _Client) -> None:
        if c in self._clients:
            self._clients.remove(c)
            with contextlib.suppress(KeyError, ValueError):
                self._sel.unregister(c.sock)
            c.sock.close()

    def close(self) -> None:
        for c in list(self._clients):
            self._drop(c)
        self._sel.close()
        if self._srv is not None:
            self._srv.close()
