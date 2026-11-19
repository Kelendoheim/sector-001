"""Typed payloads and errors shared by the backend, service and server."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol


class NeedsLogin(Exception):
    """The stored session is missing or rejected. Never retried automatically."""


class BackendError(Exception):
    """Any other library/network failure. Detail is dropped on purpose (it can contain URLs, IPs, ids)."""


@dataclass(frozen=True)
class RawStatus:
    state: str          # lower_snake enum name from the library, e.g. "charging"
    state_code: int
    battery: int        # 0..100
    charging: bool
    error_code: int     # 0 = no error
    clean_area_m2: float
    clean_duration_s: int


@dataclass(frozen=True)
class RawConsumables:
    """Work-time counters as reported by the device (seconds, or counts for strainer/cleaning brush)."""
    work: dict[str, int] = field(default_factory=dict)


class Backend(Protocol):
    async def fetch_status(self) -> RawStatus: ...
    async def fetch_consumables(self) -> RawConsumables: ...
    async def reset(self) -> None: ...
    async def close(self) -> None: ...
