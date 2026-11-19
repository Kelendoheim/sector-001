import asyncio

from roborock_sidecar.store import save_credentials
from roborock_sidecar.types import BackendError, NeedsLogin

from .conftest import FAKE_EMAIL


def test_cache_window_at_least_60s(service, backend, clock):
    for _ in range(5):
        assert service.status()[0] == 200
    assert backend.status_calls == 1
    clock.t += 59.9
    service.status()
    assert backend.status_calls == 1
    clock.t += 0.2
    service.status()
    assert backend.status_calls == 2


def test_ttl_below_60_is_clamped(backend, cred, clock):
    from roborock_sidecar.service import Service
    s = Service(backend, cred, 1.0, clock=clock)
    try:
        s.status(); clock.t += 30; s.status()
        assert backend.status_calls == 1
    finally:
        s.close()


def test_status_and_consumables_cached_independently(service, backend, clock):
    service.status(); service.consumables(); service.status(); service.consumables()
    assert (backend.status_calls, backend.consumable_calls) == (1, 1)


def test_needs_login_reported_and_never_retried(service, backend, clock):
    backend.raises = NeedsLogin()
    code, body = service.status()
    assert (code, body) == (200, {"ok": False, "needs_login": True})
    for _ in range(10):
        clock.t += 120
        assert service.status()[1]["needs_login"] is True
        assert service.consumables()[1]["needs_login"] is True or backend.consumable_calls <= 1
    assert backend.status_calls == 1  # no automatic retry, however much time passes
    assert service.health()[1]["needs_login"] is True


def test_needs_login_clears_only_after_credentials_file_changes(service, backend, clock, cred):
    backend.raises = NeedsLogin()
    service.status()
    backend.raises = None
    clock.t += 3600
    assert service.status()[1]["needs_login"] is True and backend.status_calls == 1
    import os, time
    save_credentials(cred, FAKE_EMAIL, {"token": "new-fake-token-zzzzzzzzzzzzzzzz" })
    os.utime(cred, ns=(time.time_ns(), time.time_ns() + 5_000_000_000))
    code, body = service.status()
    assert code == 200 and body["ok"] is True and backend.status_calls == 2


def test_circuit_opens_serves_stale_and_backs_off(service, backend, clock):
    assert service.status()[0] == 200
    backend.raises = BackendError()
    clock.t += 61
    code, body = service.status()          # failure 1: stale served
    assert code == 200 and body["stale"] is True and body["age_s"] == 61
    n = backend.status_calls
    clock.t += 61
    service.status()                       # failure 2 -> circuit opens (threshold 2)
    assert backend.status_calls == n + 1
    clock.t += 200                         # still inside 300 s cool-down
    service.status()
    assert backend.status_calls == n + 1
    assert service.health()[1]["circuit_open"] is True
    clock.t += 200                         # cool-down over
    backend.raises = None
    assert service.status()[1]["stale"] is False
    assert service.health()[1]["circuit_open"] is False


def test_failure_below_threshold_still_limited_to_once_per_ttl(service, backend, clock):
    backend.raises = BackendError()
    service.status(); service.status(); service.status()
    assert backend.status_calls == 1
    assert backend.resets == 1  # session dropped so a fresh one is built next time


def test_library_hang_is_bounded(backend, cred, clock, monkeypatch):
    import roborock_sidecar.service as svc
    monkeypatch.setattr(svc, "CALL_TIMEOUT_S", 0.2)
    async def hang():
        await asyncio.sleep(5)
    backend.fetch_status = hang  # type: ignore[assignment]
    s = svc.Service(backend, cred, 60.0, clock=clock)
    try:
        assert s.status()[0] == 503
    finally:
        s.close()


def test_consumable_pct_math():
    from roborock_sidecar.service import consumable_pct
    assert consumable_pct("filter", 0) == 100
    assert consumable_pct("filter", 540_000) == 0
    assert consumable_pct("filter", 10_000_000) == 0
    assert consumable_pct("filter", -5) == 100
