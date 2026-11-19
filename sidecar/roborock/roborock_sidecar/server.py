"""Tiny stdlib HTTP server: loopback only, GET only, bearer token, strictly JSON."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .config import Config, require_loopback
from .service import Service

log = logging.getLogger("roborock_sidecar.http")
_ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]"}


def token_ok(presented: str, expected: str) -> bool:
    """Constant-time comparison. Both sides are hashed first so a length difference leaks nothing either."""
    a = hashlib.sha256(presented.encode()).digest()
    b = hashlib.sha256(expected.encode()).digest()
    return hmac.compare_digest(a, b)


def _host_only(value: str) -> str:
    if value.startswith("["):
        return value.split("]")[0] + "]"
    return value.rsplit(":", 1)[0] if ":" in value else value


def make_handler(service: Service, token: str) -> type[BaseHTTPRequestHandler]:
    routes = {"/health": service.health, "/status": service.status, "/consumables": service.consumables}

    class Handler(BaseHTTPRequestHandler):
        server_version = "roborock-sidecar"
        sys_version = ""
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:  # path only, never headers or query
            log.debug("%s %s", self.command, self.path.split("?", 1)[0])

        def _send(self, code: int, body: dict[str, Any], extra: dict[str, str] | None = None) -> None:
            data = json.dumps(body, separators=(",", ":")).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def do_GET(self) -> None:  # noqa: N802
            if _host_only(self.headers.get("Host") or "") not in _ALLOWED_HOSTS:  # DNS-rebinding guard
                return self._send(403, {"ok": False, "error": "forbidden"})
            auth = self.headers.get("Authorization") or ""
            scheme, _, presented = auth.partition(" ")
            if scheme.lower() != "bearer" or not token_ok(presented.strip(), token):
                return self._send(401, {"ok": False, "error": "unauthorized"}, {"WWW-Authenticate": "Bearer"})
            handler = routes.get(self.path.split("?", 1)[0])
            if handler is None:
                return self._send(404, {"ok": False, "error": "not_found"})
            code, body = handler()
            self._send(code, body)

        def _deny(self) -> None:
            self.close_connection = True
            self._send(405, {"ok": False, "error": "method_not_allowed"}, {"Allow": "GET"})

        do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_HEAD = _deny  # noqa: N815

    return Handler


class LoopbackServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, host: str, port: int, handler: type[BaseHTTPRequestHandler]) -> None:
        host = require_loopback(host)  # checked here too, so no caller can bypass the config layer
        self.address_family = socket.AF_INET6 if ":" in host else socket.AF_INET
        super().__init__((host, port), handler)


def build_server(cfg: Config, service: Service) -> LoopbackServer:
    return LoopbackServer(cfg.host, cfg.port, make_handler(service, cfg.token))
