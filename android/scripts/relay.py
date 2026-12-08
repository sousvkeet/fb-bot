#!/usr/bin/env python3
"""Reverse tunnel relay for Auto-Forward — the other half of src/tunnel.js on the app side.

Listens on two ports:

  * --tunnel-port : the app dials here, says "HELLO <token>", and holds the connection open
  * --public-port : browsers connect here; each connection is paired with the open tunnel

so a device behind NAT (a phone, an emulator) can expose exactly one app — nothing else on it — to any
network that can reach this machine. Pure standard library; no packages to install.

Wire format (same frames in both directions):
  "HELLO <token>\\n"  app -> relay, first line on the tunnel connection; relay answers "READY\\n" or "ERR <why>\\n"
  "OPEN <id>\\n"      relay -> app: a browser connected; <id> names the stream
  "DATA <id> <len>\\n" + raw bytes, either direction
  "CLOSE <id>\\n"     either direction: the stream is done

One tunnel connection is kept at a time: a second app that says HELLO replaces the first (last one wins),
which is what you want when a device reconnects after a network change.
"""

import argparse
import socket
import sys
import threading
import uuid

BUF = 65536


def log(msg):
    print(msg, flush=True)


class Relay:
    def __init__(self, tunnel_port, public_port, token):
        self.token = token
        self.tunnel_port = tunnel_port
        self.public_port = public_port
        self.lock = threading.Lock()          # guards tunnel / clients
        self.tunnel = None                    # socket the app holds open
        self.tunnel_write_lock = threading.Lock()
        self.clients = {}                     # stream id -> browser socket

    # ---- tunnel side -------------------------------------------------------------

    def serve_tunnel(self, sock):
        """Own one app connection: authenticate it, then pump its frames into browser streams."""
        rfile = sock.makefile("rb")
        with self.lock:
            if self.tunnel is not None:
                old, self.tunnel = self.tunnel, None
                old.close()  # last one wins
            self.tunnel = sock
        line = self._readline(rfile)
        parts = line.decode("utf8", "replace").split(" ", 1)
        if len(parts) != 2 or parts[0] != "HELLO" or parts[1] != self.token:
            self._to_tunnel(b"ERR bad token\n")
            self._drop_tunnel(sock)
            return
        self._to_tunnel(b"READY\n")
        log(f"tunnel connected from {sock.getpeername()[0]}")
        try:
            while True:
                line = self._readline(rfile)
                if not line:
                    break
                text = line.decode("utf8", "replace")
                if text.startswith("DATA "):
                    _, sid, length = text.split(" ", 2)
                    payload = rfile.read(int(length))
                    if len(payload) != int(length):
                        break
                    with self.lock:
                        client = self.clients.get(sid)
                    if client is not None:
                        try:
                            client.sendall(payload)
                        except OSError:
                            pass
                elif text.startswith("CLOSE "):
                    with self.lock:
                        client = self.clients.pop(text[6:].strip(), None)
                    if client is not None:
                        client.close()
        except OSError:
            pass
        finally:
            rfile.close()
            self._drop_tunnel(sock)
            log("tunnel closed")

    def _readline(self, rfile):
        line = rfile.readline()
        return line[:-1] if line.endswith(b"\n") else line

    def _drop_tunnel(self, sock):
        with self.lock:
            if self.tunnel is sock:
                self.tunnel = None

    def _to_tunnel(self, payload):
        with self.lock:
            tunnel = self.tunnel
        if tunnel is None:
            return False
        with self.tunnel_write_lock:
            try:
                tunnel.sendall(payload)
                return True
            except OSError:
                return False

    # ---- browser side --------------------------------------------------------------

    def serve_public(self, sock):
        with self.lock:
            if self.tunnel is None:
                sock.close()  # nobody home: refuse rather than hang
                return
        sid = uuid.uuid4().hex
        self._to_tunnel(f"OPEN {sid}\n".encode())
        with self.lock:
            self.clients[sid] = sock
        log(f"browser {sock.getpeername()[0]} -> stream {sid[:8]}")
        try:
            while True:
                data = sock.recv(BUF)
                if not data:
                    break
                if not self._to_tunnel(f"DATA {sid} {len(data)}\n".encode() + data):
                    break
        except OSError:
            pass
        finally:
            with self.lock:
                self.clients.pop(sid, None)
            self._to_tunnel(f"CLOSE {sid}\n".encode())
            sock.close()

    # ---- listeners -----------------------------------------------------------------

    def listen(self, port):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("0.0.0.0", port))
        srv.listen(16)
        return srv

    def run(self):
        tunnels = self.listen(self.tunnel_port)
        publics = self.listen(self.public_port)
        log(f"relay listening: tunnel :{self.tunnel_port}, public :{self.public_port}")
        # One accept loop PER listener, in its own thread: a single loop that alternated between the two
        # listeners would block on the tunnel side while browsers queued on the public one.
        threading.Thread(target=self._accept_loop, args=(tunnels, self.serve_tunnel), daemon=True).start()
        self._accept_loop(publics, self.serve_public)

    def _accept_loop(self, srv, handler):
        while True:
            sock, _ = srv.accept()
            threading.Thread(target=handler, args=(sock,), daemon=True).start()


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--tunnel-port", type=int, default=2222)
    ap.add_argument("--public-port", type=int, default=8080)
    ap.add_argument("--token", required=True)
    args = ap.parse_args()
    Relay(args.tunnel_port, args.public_port, args.token).run()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)