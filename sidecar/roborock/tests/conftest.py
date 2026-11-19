"""Test doubles. The python-roborock library is never imported and no network call is made."""

from __future__ import annotations

import json
import os
import threading
import urllib.request
from pathlib import Path

import pytest

from roborock_sidecar import redact
from roborock_sidecar.config import Config
from roborock_sidecar.server import build_server
from roborock_sidecar.service import Service
from roborock_sidecar.store import save_credentials
from roborock_sidecar.types import BackendError, NeedsLogin, RawConsumables, RawStatus

TOKEN = "fake-test-token-0123456789"
FAKE_EMAIL = "someone@example.invalid"
FAKE_DUID = "fakeDuid123456789abc"


class FakeBackend:
    def __init__(self) -> None:
        self.status_calls = 0
        self.consumable_calls = 0
        self.resets = 0
        self.raises: Exception | None = None
        self.status = RawStatus("charging", 8, 87, True, 0, 12.3456, 1800)
        self.consumables = RawConsumables({"main_brush": 540_000, "side_brush": 720_000, "filter": 0, "strainer": 75})

    async def fetch_status(self) -> RawStatus:
        self.status_calls += 1
        if self.raises:
            raise self.raises
        return self.status

    async def fetch_consumables(self) -> RawConsumables:
        self.consumable_calls += 1
        if self.raises:
            raise self.raises
        return self.consumables

    async def reset(self) -> None:
        self.resets += 1

    async def close(self) -> None:
        pass


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture(autouse=True)
def _clean_redaction():
    redact._extra.clear()
    yield
    redact._extra.clear()


@pytest.fixture
def cred(tmp_path: Path) -> Path:
    p = tmp_path / "state" / "credentials.json"
    save_credentials(p, FAKE_EMAIL, {"token": "fake-session-token-abcdefghijkl", "rruid": "rr123"})
    return p


@pytest.fixture
def backend() -> FakeBackend:
    return FakeBackend()


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def service(backend: FakeBackend, cred: Path, clock: Clock):
    s = Service(backend, cred, 60.0, clock=clock, fail_threshold=2, base_cooldown_s=300.0)
    yield s
    s.close()


@pytest.fixture
def live(service: Service, cred: Path):
    cfg = Config(token=TOKEN, host="127.0.0.1", port=0, state_dir=cred.parent, credentials_file=cred)
    srv = build_server(cfg, service)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    yield base
    srv.shutdown()
    srv.server_close()


def get(base: str, path: str, token: str | None = TOKEN, headers: dict[str, str] | None = None, method: str = "GET"):
    req = urllib.request.Request(base + path, method=method)
    if token is not None:
        req.add_header("Authorization", f"Bearer {token}")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read() or b"null"), dict(r.headers)
    except urllib.error.HTTPError as e:  # type: ignore[attr-defined]
        return e.code, json.loads(e.read() or b"null"), dict(e.headers)
