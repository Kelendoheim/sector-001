"""`roborock-sidecar` / `python -m roborock_sidecar`. Configuration is environment-only; there are no secret options."""

from __future__ import annotations

import signal
import sys
import threading

from .backend import LibraryBackend
from .config import ConfigError, load_config
from .redact import register_secret, setup_logging
from .server import build_server
from .service import Service


def main() -> int:
    log = setup_logging()
    if len(sys.argv) > 1:
        print("roborock-sidecar takes no arguments; configure it with ROBOROCK_* environment variables", file=sys.stderr)
        return 2
    try:
        cfg = load_config()
        register_secret(cfg.token)
        service = Service(LibraryBackend(cfg.credentials_file), cfg.credentials_file, cfg.cache_ttl_s)
        srv = build_server(cfg, service)
    except ConfigError as e:
        print(f"config error: {e}", file=sys.stderr)
        return 2
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log.info("listening on %s:%d (read-only, GET only)", cfg.host, cfg.port)
    stop.wait()
    srv.shutdown()
    service.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
