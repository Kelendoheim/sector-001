"""Caching, rate limiting, circuit breaker and the needs_login latch in front of the backend.

Guarantees: the library is called at most once per `cache_ttl_s` (>= 60 s) per kind (status / consumables); after
repeated failures a circuit opens with a growing cool-down (stale data is served meanwhile); a rejected session sets
`needs_login` and nothing is retried until the credentials file changes (i.e. the owner ran roborock-login)."""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, TypeVar

from .backend import CALL_TIMEOUT_S
from .store import signature
from .types import Backend, NeedsLogin, RawStatus

log = logging.getLogger("roborock_sidecar.service")
T = TypeVar("T")

# Library replace intervals (python-roborock 7.23.2 roborock/const.py): seconds, except strainer/cleaning_brush (counts).
REPLACE_AFTER: dict[str, int] = {
    "main_brush": 1_080_000, "side_brush": 720_000, "filter": 540_000, "sensor": 108_000,
    "strainer": 150, "cleaning_brush": 300,
}


def consumable_pct(name: str, work: int) -> int:
    total = REPLACE_AFTER[name]
    return max(0, min(100, round(100 * (1 - work / total))))


@dataclass
class _Entry:
    value: Any
    at: float


class Service:
    def __init__(
        self, backend: Backend, credentials_file: Path, cache_ttl_s: float = 60.0,
        clock: Callable[[], float] = time.monotonic, fail_threshold: int = 3,
        base_cooldown_s: float = 300.0, max_cooldown_s: float = 3600.0,
    ) -> None:
        self._backend = backend
        self._cred = credentials_file
        self._ttl = max(60.0, cache_ttl_s)
        self._clock = clock
        self._threshold = fail_threshold
        self._base, self._max = base_cooldown_s, max_cooldown_s
        self._cooldown = base_cooldown_s
        self._fails = 0
        self._open_until = 0.0
        self._cache: dict[str, _Entry] = {}
        self._latched_sig: tuple[int, int] | None | bool = False  # False = not latched
        self._lock = threading.Lock()
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="roborock-lib", daemon=True)
        self._thread.start()

    def _latched(self) -> bool:
        if self._latched_sig is False:
            return False
        if signature(self._cred) != self._latched_sig:  # credentials file replaced: allow one fresh attempt
            self._latched_sig = False
            self._fails = 0
            self._open_until = 0.0
            self._cooldown = self._base
            self._cache.clear()
            return False
        return True

    def _latch(self) -> None:
        self._latched_sig = signature(self._cred)

    def _run(self, coro: Awaitable[T]) -> T:
        async def bounded() -> T:
            return await asyncio.wait_for(coro, CALL_TIMEOUT_S)  # type: ignore[arg-type]
        return asyncio.run_coroutine_threadsafe(bounded(), self._loop).result(CALL_TIMEOUT_S + 5)

    def _get(self, kind: str, fn: Callable[[], Awaitable[T]]) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            if self._latched():
                return {"needs_login": True, "available": False}
            ent = self._cache.get(kind)
            if ent and now - ent.at < self._ttl:
                return {"needs_login": False, "available": True, "value": ent.value, "age_s": int(now - ent.at), "stale": False}
            if now < self._open_until:
                return self._stale(ent, now)
            try:
                value = self._run(fn())
            except NeedsLogin:
                self._latch()
                self._cache.clear()
                log.warning("session missing or rejected: needs_login set; no automatic retry")
                return {"needs_login": True, "available": False}
            except Exception:  # noqa: BLE001 - detail is dropped on purpose (may contain URLs, ids)
                self._fails += 1
                log.warning("library call failed (%d consecutive)", self._fails)
                try:
                    self._run(self._backend.reset())
                except Exception:  # noqa: BLE001
                    pass
                if self._fails >= self._threshold:
                    self._open_until = now + self._cooldown
                    log.warning("circuit open for %ds", int(self._cooldown))
                    self._cooldown = min(self._cooldown * 2, self._max)
                else:
                    self._open_until = now + self._ttl  # never hit the library more than once per TTL
                return self._stale(ent, now)
            self._fails, self._cooldown, self._open_until = 0, self._base, 0.0
            self._cache[kind] = _Entry(value, now)
            return {"needs_login": False, "available": True, "value": value, "age_s": 0, "stale": False}

    @staticmethod
    def _stale(ent: _Entry | None, now: float) -> dict[str, Any]:
        if ent is None:
            return {"needs_login": False, "available": False}
        return {"needs_login": False, "available": True, "value": ent.value, "age_s": int(now - ent.at), "stale": True}

    def status(self) -> tuple[int, dict[str, Any]]:
        r = self._get("status", self._backend.fetch_status)
        if r["needs_login"]:
            return 200, {"ok": False, "needs_login": True}
        if not r["available"]:
            return 503, {"ok": False, "needs_login": False, "error": "unavailable"}
        s: RawStatus = r["value"]
        return 200, {
            "ok": True, "needs_login": False, "stale": r["stale"], "age_s": r["age_s"],
            "state": s.state, "state_code": s.state_code, "battery": s.battery, "charging": s.charging,
            "error_code": s.error_code, "clean_area_m2": round(s.clean_area_m2, 1), "clean_duration_s": s.clean_duration_s,
        }

    def consumables(self) -> tuple[int, dict[str, Any]]:
        r = self._get("consumables", self._backend.fetch_consumables)
        if r["needs_login"]:
            return 200, {"ok": False, "needs_login": True}
        if not r["available"]:
            return 503, {"ok": False, "needs_login": False, "error": "unavailable"}
        work: dict[str, int] = r["value"].work
        items = {k: {"pct_remaining": consumable_pct(k, v)} for k, v in sorted(work.items()) if k in REPLACE_AFTER}
        return 200, {"ok": True, "needs_login": False, "stale": r["stale"], "age_s": r["age_s"], "consumables": items}

    def health(self) -> tuple[int, dict[str, Any]]:
        """Never touches the library or the network."""
        with self._lock:
            now = self._clock()
            return 200, {
                "ok": True, "needs_login": self._latched(),
                "circuit_open": now < self._open_until and self._fails >= self._threshold,
                "credentials_present": signature(self._cred) is not None,
            }

    def close(self) -> None:
        try:
            self._run(self._backend.close())
        except Exception:  # noqa: BLE001
            pass
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)
